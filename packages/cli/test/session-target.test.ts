import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import path from "node:path"
import { OpenCode, type LocationGetOutput, type ModelRef, type SessionInfo } from "@opencode/client/promise"
import { createReservedSessionTarget } from "../src/mini"
import { createWorktreeLocation, resolveMiniSessionTarget, resolveSessionTarget, SessionTargetMutationError } from "../src/session-target"

function location(directory: string): LocationGetOutput {
  return { directory, project: { id: "project", directory, canonical: directory } }
}

function session(id: string, directory: string, model?: ModelRef): SessionInfo {
  return {
    id,
    projectID: "project",
    title: id,
    location: { directory },
    model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
}

const prepare = async (input: { model: ModelRef | undefined; agent: string | undefined }) => ({
  model: input.model,
  agent: input.agent,
})

afterEach(() => mock.restore())

describe("session target resolver", () => {
  test("adopts an explicit Session location and model", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const selected = session("ses_resume", "/session", { providerID: "openai", id: "gpt-5" })
    spyOn(client.session, "get").mockResolvedValue(selected)
    spyOn(client.location, "get").mockResolvedValue(location("/session"))

    const target = await resolveSessionTarget({ client, session: selected.id, prepare })
    expect(target).toMatchObject({
      session: { id: "ses_resume" },
      location: { directory: "/session" },
      model: { providerID: "openai", id: "gpt-5" },
      resume: true,
    })
  })

  test("creates a missing explicit Session with its ID", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.session, "get").mockRejectedValue({ _tag: "SessionNotFoundError" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.session, "create").mockResolvedValue(session("ses_chosen", "/project"))

    const target = await resolveSessionTarget({ client, session: "ses_chosen", prepare })
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ id: "ses_chosen" }))
    expect(target).toMatchObject({ session: { id: "ses_chosen" }, resume: false })
  })

  test("does not create a missing explicit Session to fork", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.session, "get").mockRejectedValue({ _tag: "SessionNotFoundError" })
    const create = spyOn(client.session, "create")

    await expect(resolveSessionTarget({ client, session: "ses_chosen", fork: true, prepare })).rejects.toThrow(
      "Session not found",
    )
    expect(create).not.toHaveBeenCalled()
  })

  test("paginates to continue the exact directory", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const explicit = Array.from({ length: 50 }, (_, index) => session(`ses_${index}`, `/other/${index}`))
    const list = spyOn(client.session, "list")
      .mockResolvedValueOnce({ data: explicit, cursor: { next: "page_2" } })
      .mockResolvedValueOnce({ data: [session("ses_implicit", "/project")], cursor: {} })

    const target = await resolveSessionTarget({ client, location: { directory: "/project" }, continue: true, prepare })
    expect(list).toHaveBeenCalledTimes(2)
    // Archived sessions, such as `opencode run --archived` runs, are never continued implicitly.
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ archived: false }))
    expect(target.session.id).toBe("ses_implicit")
  })

  test("attaches the terminal environment to the resolved local Session", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const selected = session("ses_resume", "/session")
    spyOn(client.session, "get").mockResolvedValue(selected)
    spyOn(client.location, "get").mockResolvedValue(location("/session"))
    const environment = spyOn(client.session, "environment").mockResolvedValue()

    await resolveSessionTarget({
      client,
      session: selected.id,
      environment: { PATH: "/terminal/bin" },
      prepare,
    })

    expect(environment).toHaveBeenCalledWith({
      sessionID: selected.id,
      variables: { PATH: "/terminal/bin" },
    })
  })

  test("prepares a fresh Session at the server Location before creation", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const order: string[] = []
    spyOn(client.location, "get").mockResolvedValue(location("/server"))
    const create = spyOn(client.session, "create").mockImplementation(async (input) => {
      order.push("create")
      expect(input).toMatchObject({ agent: "prepared", location: { directory: "/server" } })
      return session("ses_fresh", "/server")
    })

    await resolveSessionTarget({
      client,
      agent: "requested",
      prepare: async (input) => {
        order.push("prepare")
        expect(input.location.directory).toBe("/server")
        return { model: input.model, agent: "prepared" }
      },
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(order).toEqual(["prepare", "create"])
  })

  test("uses the agent resolved by the server for a fresh Session", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    spyOn(client.session, "create").mockResolvedValue({ ...session("ses_fresh", "/project"), agent: "review" })

    const target = await resolveSessionTarget({ client, prepare })
    expect(target.agent).toBe("review")
  })

  test("does not retry an ambiguous Session creation", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    spyOn(client.session, "create").mockRejectedValue(new Error("connection closed after create"))
    await expect(resolveSessionTarget({ client, prepare })).rejects.toBeInstanceOf(SessionTargetMutationError)
  })

  test("creates a worktree from the caller's checkout", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.worktree, "create").mockResolvedValue({ directory: "/worktrees/pr-12" })

    const result = await createWorktreeLocation({ client, location: { directory: "/project" }, name: "pr-12" })
    expect(create).toHaveBeenCalledWith({ projectID: "project", from: "/project", name: "pr-12" })
    expect(result).toEqual({ root: "/worktrees/pr-12", directory: "/worktrees/pr-12" })
  })

  test("keeps the caller's subfolder in the new worktree", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const project = path.resolve("/project")
    const worktree = path.resolve("/worktrees/pr-12")
    spyOn(client.location, "get").mockImplementation(async (input) => ({
      directory: input?.location?.directory ?? path.join(project, "packages", "cli"),
      project: { id: "project", directory: project, canonical: project },
    }))
    spyOn(client.worktree, "create").mockResolvedValue({ directory: worktree })

    const result = await createWorktreeLocation({
      client,
      location: { directory: path.join(project, "packages", "cli") },
    })
    expect(result).toEqual({ root: worktree, directory: path.join(worktree, "packages", "cli") })
  })

  test("uses the worktree root when the subfolder is not in the worktree", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const project = path.resolve("/project")
    const worktree = path.resolve("/worktrees/pr-12")
    spyOn(client.location, "get").mockImplementation(async (input) => {
      if (input?.location?.directory === path.join(worktree, "scratch")) throw new Error("Location folder is missing")
      return {
        directory: input?.location?.directory ?? path.join(project, "scratch"),
        project: { id: "project", directory: project, canonical: project },
      }
    })
    spyOn(client.worktree, "create").mockResolvedValue({ directory: worktree })

    const result = await createWorktreeLocation({ client, location: { directory: path.join(project, "scratch") } })
    expect(result).toEqual({ root: worktree, directory: worktree })
  })


  test("resolves fresh Mini targets without creating a server session", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.session, "create")
    const target = await resolveMiniSessionTarget({ client, prepare })
    expect(create).not.toHaveBeenCalled()
    expect(target).toMatchObject({ fresh: true, resume: false, location: { directory: "/project" } })
    expect(target.session).toBeUndefined()
  })

  test("reserves a missing explicit Mini session ID without creating it", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.session, "get").mockRejectedValue({ _tag: "SessionNotFoundError" })
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.session, "create")
    const target = await resolveMiniSessionTarget({ client, session: "ses_chosen", prepare })
    expect(create).not.toHaveBeenCalled()
    expect(target).toMatchObject({ fresh: true, reservedID: "ses_chosen", resume: false })
  })

  test("retains the reserved Mini session ID across failed creation attempts", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const get = spyOn(client.session, "get")
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.session, "create")
      .mockRejectedValueOnce(new Error("startup failed"))
      .mockResolvedValueOnce(session("ses_chosen", "/project"))
    let reservedID: string | undefined = "ses_chosen"
    const creator = createReservedSessionTarget({
      getReservedID: () => reservedID,
      clearReservedID: () => {
        reservedID = undefined
      },
      prepare,
    })
    const next = {
      location: { directory: "/project" },
      agent: undefined,
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: "high",
    }

    await expect(creator(client, next)).rejects.toBeInstanceOf(SessionTargetMutationError)
    expect(reservedID).toBe("ses_chosen")

    const target = await creator(client, next)
    expect(reservedID).toBeUndefined()
    expect(target).toMatchObject({ sessionID: "ses_chosen", resume: false, model: next.model })
    expect(create).toHaveBeenCalledTimes(2)
    expect(get).not.toHaveBeenCalled()
    expect(create.mock.calls[0]?.[0]).toMatchObject({ id: "ses_chosen" })
    expect(create.mock.calls[1]?.[0]).toMatchObject({ id: "ses_chosen" })
  })

  test("reconciles a lost reserved create response before reusing it in another fresh context", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const existing = session("ses_chosen", "/project-a")
    const get = spyOn(client.session, "get").mockResolvedValue(existing)
    const create = spyOn(client.session, "create")
      .mockRejectedValueOnce(new Error("connection closed after create"))
      .mockImplementationOnce((request: any) => Promise.resolve(session(request.id ?? "ses_generated", request.location.directory)))
    spyOn(client.location, "get").mockImplementation((request: any) =>
      Promise.resolve(location(request?.location?.directory ?? "/project")),
    )
    let reservedID: string | undefined = "ses_chosen"
    const creator = createReservedSessionTarget({
      getReservedID: () => reservedID,
      clearReservedID: () => {
        reservedID = undefined
      },
      prepare,
    })
    const base = {
      agent: undefined,
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: undefined,
    }
    await expect(creator(client, { ...base, location: { directory: "/project-a" }, freshContext: 1 })).rejects.toBeInstanceOf(
      SessionTargetMutationError,
    )
    expect(reservedID).toBe("ses_chosen")
    const target = await creator(client, { ...base, location: { directory: "/project-b" }, freshContext: 2 })
    expect(get).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1]?.[0]).not.toMatchObject({ id: "ses_chosen" })
    expect(target).toMatchObject({ sessionID: "ses_generated", location: { directory: "/project-b" } })
    expect(reservedID).toBeUndefined()
  })

  test("retains the reserved Mini session ID when environment attachment fails after creation", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const get = spyOn(client.session, "get")
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const create = spyOn(client.session, "create").mockResolvedValue(session("ses_chosen", "/project"))
    const environment = spyOn(client.session, "environment")
      .mockRejectedValueOnce(new Error("attach failed"))
      .mockResolvedValueOnce()
    let reservedID: string | undefined = "ses_chosen"
    const creator = createReservedSessionTarget({
      getReservedID: () => reservedID,
      clearReservedID: () => {
        reservedID = undefined
      },
      environment: { PATH: "/bin" },
      prepare,
    })
    const next = {
      location: { directory: "/project" },
      agent: undefined,
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: undefined,
    }

    await expect(creator(client, next)).rejects.toBeInstanceOf(SessionTargetMutationError)
    expect(reservedID).toBe("ses_chosen")

    const target = await creator(client, next)
    expect(reservedID).toBeUndefined()
    expect(target).toMatchObject({ sessionID: "ses_chosen", resume: false })
    expect(get).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({ id: "ses_chosen" })
    expect(environment).toHaveBeenCalledTimes(2)
  })

  test("does not reuse a cached created Mini target after the fresh context location changes", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    spyOn(client.location, "get").mockImplementation((request: any) =>
      Promise.resolve(location(request?.location?.directory ?? "/project")),
    )
    const create = spyOn(client.session, "create").mockImplementation((request: any) =>
      Promise.resolve(session(request.id ?? "ses_generated", request.location.directory)),
    )
    spyOn(client.session, "environment")
      .mockRejectedValueOnce(new Error("attach failed"))
      .mockResolvedValueOnce(undefined)
    const creator = createReservedSessionTarget({
      getReservedID: () => undefined,
      clearReservedID: () => {},
      environment: { PATH: "/bin" },
      prepare,
    })
    const base = {
      agent: undefined,
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: undefined,
    }

    await expect(creator(client, { ...base, location: { directory: "/project-a" }, freshContext: 1 })).rejects.toBeInstanceOf(
      SessionTargetMutationError,
    )
    const target = await creator(client, { ...base, location: { directory: "/project-b" }, freshContext: 2 })
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1]?.[0]).toMatchObject({ location: { directory: "/project-b" } })
    expect(target.location.directory).toBe("/project-b")
    expect(target.sessionID).toBe("ses_generated")
  })

  test("reconciles a reserved ID that already exists at another location", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const existing = session("ses_chosen", "/project-a")
    spyOn(client.location, "get").mockImplementation((request: any) =>
      Promise.resolve(location(request?.location?.directory ?? "/project")),
    )
    spyOn(client.session, "create").mockResolvedValue(existing)
    let reservedID: string | undefined = "ses_chosen"
    const creator = createReservedSessionTarget({
      getReservedID: () => reservedID,
      clearReservedID: () => {
        reservedID = undefined
      },
      prepare,
    })
    const target = await creator(client, {
      location: { directory: "/project-b" },
      freshContext: 1,
      agent: undefined,
      model: { providerID: "openai", modelID: "gpt-5" },
      variant: undefined,
    })
    expect(target).toMatchObject({
      sessionID: "ses_chosen",
      location: { directory: "/project-a" },
      resume: true,
    })
    expect(reservedID).toBeUndefined()
  })

  test("resumes an existing Mini target and attaches its environment", async () => {
    const client = OpenCode.make({ baseUrl: "https://opencode.test" })
    const selected = session("ses_resume", "/project")
    spyOn(client.session, "get").mockResolvedValue(selected)
    spyOn(client.location, "get").mockResolvedValue(location("/project"))
    const environment = spyOn(client.session, "environment").mockResolvedValue()
    const target = await resolveMiniSessionTarget({
      client,
      session: selected.id,
      environment: { PATH: "/bin" },
      prepare,
    })
    expect(target).toMatchObject({ fresh: false, resume: true, session: { id: "ses_resume" } })
    expect(environment).toHaveBeenCalledWith({ sessionID: "ses_resume", variables: { PATH: "/bin" } })
  })
})
