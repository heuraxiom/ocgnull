import { NodeFileSystem } from "@effect/platform-node"
import { Npm } from "@opencode/util/npm"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { afterAll, expect, mock, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Config } from "../src/config"
import { Updater } from "../src/services/updater"
import { tmpdir } from "./fixture/tmpdir"

let miniInputs: any[] = []
let tuiInputs: any[] = []
let preflightCalls: string[] = []
let onStartMismatch = true
let miniError: Error | undefined

const originals = {
  mini: { ...(await import("../src/mini")) },
  tui: { ...(await import("@opencode/tui")) },
  preflight: { ...(await import("../src/services/update-preflight")) },
  serverConnection: { ...(await import("../src/services/server-connection")) },
}

mock.module("../src/mini", () => ({
  ...originals.mini,
  validateMiniTerminal() {},
  runMini(input: any) {
    if (miniError) return Promise.reject(miniError)
    miniInputs.push(input)
    return Promise.resolve()
  },
}))

mock.module("@opencode/tui", () => ({
  ...originals.tui,
  run: (input: any) =>
    Effect.promise(async () => {
      tuiInputs.push(input)
      await input.terminalHandoff?.()
    }),
}))

mock.module("../src/services/update-preflight", () => ({
  ...originals.preflight,
  UpdatePreflight: {
    make: () => ({
      begin: () => {
        preflightCalls.push("begin")
        return true
      },
      loading: () => {
        preflightCalls.push("loading")
      },
      finish: async () => {
        preflightCalls.push("finish")
        return undefined
      },
      fail: async () => {
        preflightCalls.push("fail")
      },
      close: async () => {
        preflightCalls.push("close")
      },
    }),
  },
}))

mock.module("../src/services/server-connection", () => ({
  ...originals.serverConnection,
  ServerConnection: {
    resolve: (args: any) =>
      Effect.sync(() => {
        if (onStartMismatch) args?.onStart?.("version-mismatch", "1.0.0")
        return { endpoint: { url: "http://127.0.0.1:4096" }, standalone: true }
      }),
  },
}))

afterAll(() => {
  mock.restore()
  mock.module("../src/mini", () => ({ ...originals.mini }))
  mock.module("@opencode/tui", () => ({ ...originals.tui }))
  mock.module("../src/services/update-preflight", () => ({ ...originals.preflight }))
  mock.module("../src/services/server-connection", () => ({ ...originals.serverConnection }))
})

function input(fullscreen: boolean) {
  return {
    directory: Option.none(),
    server: Option.none(),
    standalone: false,
    auto: false,
    yolo: false,
    dangerouslySkipPermissions: false,
    continue: false,
    session: Option.none(),
    prompt: Option.none(),
    fullscreen,
    fork: false,
    replay: Option.none(),
    replayLimit: Option.none(),
    model: Option.none(),
    agent: Option.none(),
  }
}

async function runDefault(fullscreen: boolean, options: { malformedConfig?: boolean } = {}) {
  await using root = await tmpdir()
  const config = path.join(root.path, "config")
  const state = path.join(root.path, "state")
  await mkdir(config, { recursive: true })
  if (options.malformedConfig) await Bun.write(path.join(config, "cli.json"), "{ not valid json")
  const handler = (await import("../src/commands/handlers/default")).default
  await Effect.runPromise(
    handler(input(fullscreen) as any).pipe(
      Effect.provide(Config.layer),
      Effect.provide(Global.layerWith({ config, state })),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(Updater.layer),
      Effect.provide(Npm.unsupportedLayer),
      Effect.scoped,
    ),
  )
}

test("bare command routes to the inline Mini TUI without starting the preflight", async () => {
  miniInputs = []
  tuiInputs = []
  preflightCalls = []
  onStartMismatch = true
  miniError = undefined
  await runDefault(false)
  expect(miniInputs).toHaveLength(1)
  expect(tuiInputs).toHaveLength(0)
  expect(miniInputs[0]?.server?.endpoint?.url).toBe("http://127.0.0.1:4096")
  expect(preflightCalls).not.toContain("begin")
  expect(preflightCalls).not.toContain("loading")
  expect(preflightCalls).toContain("close")
})

test("--fullscreen routes to the full TUI and runs the preflight", async () => {
  miniInputs = []
  tuiInputs = []
  preflightCalls = []
  onStartMismatch = true
  miniError = undefined
  await runDefault(true)
  expect(miniInputs).toHaveLength(0)
  expect(tuiInputs).toHaveLength(1)
  expect(tuiInputs[0]?.server?.endpoint?.url).toBe("http://127.0.0.1:4096")
  expect(preflightCalls).toContain("begin")
  expect(preflightCalls).toContain("loading")
  expect(preflightCalls).toContain("finish")
  expect(preflightCalls).toContain("close")
})

test("--fullscreen without a version mismatch still loads the full TUI preflight", async () => {
  miniInputs = []
  tuiInputs = []
  preflightCalls = []
  onStartMismatch = false
  miniError = undefined
  await runDefault(true)
  expect(tuiInputs).toHaveLength(1)
  expect(preflightCalls).not.toContain("begin")
  expect(preflightCalls).toContain("loading")
  expect(preflightCalls).toContain("finish")
})

test.each([false, true])("malformed cli.json does not block interactive startup (fullscreen=%s)", async (fullscreen) => {
  miniInputs = []
  tuiInputs = []
  preflightCalls = []
  onStartMismatch = false
  miniError = undefined
  await runDefault(fullscreen, { malformedConfig: true })
  if (fullscreen) {
    expect(tuiInputs).toHaveLength(1)
    expect(tuiInputs[0]?.config?.path).toBeDefined()
  } else {
    expect(miniInputs).toHaveLength(1)
    expect(miniInputs[0]?.resolvedConfig).toBeDefined()
  }
})
