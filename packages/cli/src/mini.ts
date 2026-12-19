import { Service, type Endpoint } from "@opencode/client/effect/service"
import { ClientError, OpenCode, type OpenCodeClient } from "@opencode/client/promise"
import type { MiniFrontendInput } from "@opencode/tui/mini"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { setTimeout } from "node:timers/promises"
import { readStdin } from "./util/io"
import { createMiniHost, INTERACTIVE_INPUT_ERROR, usingInteractiveStdin } from "./mini-host"
import {
  createSessionTarget,
  findSession,
  parseSessionTargetModel,
  resolveMiniSessionTarget,
  SessionTargetMutationError,
  type SessionTarget,
  type SessionTargetPreparation,
} from "./session-target"
import { Env } from "./env"

export type MiniCommandInput = {
  server: {
    endpoint: Endpoint
    local?: boolean
    reconnect?: (signal: AbortSignal) => Promise<Endpoint>
    restart?: () => Promise<void>
  }
  continue?: boolean
  session?: string
  fork?: boolean
  model?: string
  agent?: string
  prompt?: string
  replay?: boolean
  replayOverride?: boolean
  replayLimit?: number
  demo?: boolean
  auto?: boolean
  tuiConfig?: MiniFrontendInput["tuiConfig"]
  resolvedConfig?: MiniFrontendInput["resolvedConfig"]
  config?: MiniFrontendInput["config"]
  paths: {
    home: string
    state: string
    log: string
    config?: string
    data?: string
    cache?: string
    tmp?: string
  }
}

type Model = MiniFrontendInput["model"]

class MiniInputError extends Error {}

export async function runMini(input: MiniCommandInput) {
  try {
    validate(input)
    const requested = parseModel(input.model)
    await usingInteractiveStdin(async (terminal) => {
      const initialInput = mergeInput(process.stdin.isTTY ? undefined : await readStdin(), input.prompt)
      const frontendTask = import("@opencode/tui/mini")
      const directory = process.cwd()
      const connection = createMiniConnection(input.server)
      const sdk = connection.sdk
      const make = (endpoint: Endpoint) =>
        OpenCode.make({
          baseUrl: endpoint.url,
          headers: Service.headers(endpoint),
          fetch: noTimeoutFetch,
        })
      const environment = input.server.local ? Env.session() : undefined
      const model = requested ? { providerID: requested.providerID, modelID: requested.id } : undefined
      const prepare = prepareTarget(input.agent)
      let reservedID: string | undefined = input.session
      const resolveTarget = async (initial: OpenCodeClient, signal: AbortSignal) => {
        const resolved = await resolveMiniTarget({
          sdk: initial,
          reconnect: connection.reconnect,
          signal,
          resolve: (client) =>
            resolveMiniSessionTarget({
              client,
              location: { directory },
              continue: input.continue,
              session: input.session,
              fork: input.fork,
              model: requested,
              agent: input.agent,
              environment,
              prepare,
              signal,
            }).catch((error) => {
              if (error instanceof Error && error.message === "Session not found")
                throw new MiniInputError(error.message)
              throw error
            }),
        })
        const target = resolved.value
        if (target.session) reservedID = undefined
        return {
          sdk: resolved.sdk,
          sessionID: target.session?.id ?? "",
          sessionTitle: target.session?.title,
          location: target.location,
          model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
          variant: target.model?.variant,
          agent: target.agent,
          resume: target.resume,
          fresh: target.fresh,
        }
      }
      const create = createReservedSessionTarget({
        getReservedID: () => reservedID,
        clearReservedID: () => {
          reservedID = undefined
        },
        environment,
        prepare,
      })
      const frontend = await frontendTask
      const headers = Service.headers(input.server.endpoint)
      const server = {
        url: input.server.endpoint.url,
        headers,
        local: input.server.local,
        service:
          input.server.reconnect || input.server.restart
            ? {
                reconnect: async (signal: AbortSignal) => {
                  if (!input.server.reconnect) throw new Error("Server reconnection is unavailable")
                  const endpoint = await input.server.reconnect(signal)
                  return {
                    api: make(endpoint),
                    url: endpoint.url,
                    headers: Service.headers(endpoint),
                  }
                },
                restart: input.server.restart,
              }
            : undefined,
      }
      return frontend.runMiniFrontend({
        host: createMiniHost({
          terminal,
          directory,
          paths: input.paths,
          server,
          auto: input.auto,
        }),
        sdk,
        directory,
        target: resolveTarget,
        reconnect: connection.reconnect,
        createSession: create,
        agent: input.agent,
        model,
        variant: requested?.variant,
        files: [],
        initialInput,
        replay: input.replay ?? true,
        replayOverride: input.replayOverride,
        replayLimit: input.replayLimit,
        demo: input.demo,
        tuiConfig: input.tuiConfig,
        resolvedConfig: input.resolvedConfig,
        config: input.config,
      })
    })
  } catch (error) {
    if (error instanceof MiniInputError || (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR))
      fail(error.message)
    throw error
  }
}

type CreateSessionInput = {
  location: { directory: string; workspaceID?: string }
  freshContext?: number
  agent: string | undefined
  model: Model
  variant: string | undefined
}

/** @internal Exported for reserved-session retry tests. */
export function createReservedSessionTarget(input: {
  getReservedID: () => string | undefined
  clearReservedID: () => void
  environment?: Readonly<Record<string, string>>
  prepare: SessionTargetPreparation
}) {
  const contextKey = (next: CreateSessionInput) =>
    JSON.stringify([next.freshContext ?? null, next.location.directory, next.location.workspaceID ?? ""])
  let cached: { target: SessionTarget; context: string; reserved: boolean } | undefined
  let attempted: { id: string; context: string } | undefined
  const output = (target: SessionTarget) => ({
    sessionID: target.session.id,
    sessionTitle: target.session.title,
    location: target.location,
    model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
    variant: target.model?.variant,
    agent: target.agent,
    resume: target.resume,
  })
  return async (client: OpenCodeClient, next: CreateSessionInput, signal?: AbortSignal) => {
    const context = contextKey(next)
    if (cached && cached.context === context) {
      try {
        if (input.environment !== undefined)
          await client.session.environment(
            { sessionID: cached.target.session.id, variables: input.environment },
            ...(signal ? [{ signal }] : []),
          )
      } catch (error) {
        throw new SessionTargetMutationError(error)
      }
      const target: SessionTarget = {
        ...cached.target,
        agent: next.agent ?? cached.target.agent,
        model: next.model
          ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
          : cached.target.model,
      }
      cached = undefined
      attempted = undefined
      input.clearReservedID()
      return output(target)
    }
    if (cached) {
      // A created session belongs to the fresh context that requested it. Leaving that context
      // abandons the target; a reserved ID was already consumed by the created session.
      if (cached.reserved) input.clearReservedID()
      cached = undefined
    }
    let reservedID = input.getReservedID()
    // A lost create response can leave the server holding a reserved ID. Before using it in a
    // different fresh context, verify whether that create committed and release the reservation.
    if (reservedID && attempted?.id === reservedID && attempted.context !== context) {
      let existing
      try {
        existing = await findSession(client, reservedID, signal)
      } catch (error) {
        throw new SessionTargetMutationError(error)
      }
      if (existing) {
        input.clearReservedID()
        reservedID = undefined
      }
    }
    attempted = reservedID ? { id: reservedID, context } : undefined
    const id = reservedID
    const target = await createSessionTarget({
      client,
      location: next.location,
      agent: next.agent,
      environment: input.environment,
      ...(id ? { session: id } : {}),
      model: next.model
        ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
        : undefined,
      prepare: async (preparedInput) => {
        const prepared = await input.prepare(preparedInput)
        return { ...prepared, agent: preparedInput.agent ?? prepared.agent }
      },
      signal,
      onCreated: (created) => {
        cached = { target: created, context, reserved: id !== undefined }
      },
    })
    attempted = undefined
    cached = undefined
    input.clearReservedID()
    return output(target)
  }
}

/** @internal Exported for CLI boundary tests. */
export function createMiniConnection(input: MiniCommandInput["server"]) {
  const make = (endpoint: Endpoint) =>
    OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
      // Session waits can remain idle until background work finishes.
      fetch: noTimeoutFetch,
    })
  const reconnect = input.reconnect
  return {
    sdk: make(input.endpoint),
    reconnect: reconnect
      ? async (signal: AbortSignal) => {
          const endpoint = await reconnect(signal)
          return make(endpoint)
        }
      : undefined,
  }
}

/** @internal Exported for reconnect lifecycle tests. */
export async function resolveMiniTarget<A>(input: {
  sdk: OpenCodeClient
  reconnect?: (signal: AbortSignal) => Promise<OpenCodeClient>
  signal: AbortSignal
  resolve: (sdk: OpenCodeClient) => Promise<A>
}) {
  let sdk = input.sdk
  while (true) {
    try {
      return { sdk, value: await input.resolve(sdk) }
    } catch (error) {
      if (!input.reconnect || !(error instanceof ClientError) || error.reason !== "Transport") throw error
      while (true) {
        try {
          sdk = await input.reconnect(input.signal)
          break
        } catch (resolveError) {
          if (input.signal.aborted) throw resolveError
          await setTimeout(250, undefined, { signal: input.signal })
        }
      }
    }
  }
}

export function validateMiniTerminal() {
  if (!process.stdout.isTTY) fail("ocgnull mini requires a TTY stdout")
}

/** @internal Exported for testing. */
export function mergeInput(piped: string | undefined, prompt: string | undefined) {
  if (!prompt) return piped || undefined
  if (!piped) return prompt
  return piped + "\n" + prompt
}

function validate(input: MiniCommandInput) {
  validateMiniTerminal()
  if (input.replayLimit !== undefined && (!Number.isInteger(input.replayLimit) || input.replayLimit <= 0)) {
    fail("--replay-limit must be a positive integer")
  }
  if (input.fork && !input.continue && !input.session) fail("--fork requires --continue or --session")
}

function parseModel(value?: string) {
  try {
    return parseSessionTargetModel(value)
  } catch {
    throw new MiniInputError("--model must use the format provider/model[#variant]")
  }
}

function prepareTarget(requestedAgent?: string): SessionTargetPreparation {
  return async (input) => ({ model: input.model, agent: requestedAgent ?? input.agent })
}

function fail(message: string): never {
  process.stderr.write(`\x1b[91m\x1b[1mError: \x1b[0m${message}\n`)
  process.exit(1)
}
