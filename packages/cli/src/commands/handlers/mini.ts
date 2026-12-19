import { Context, Effect, FileSystem, Option } from "effect"
import { CliError } from "effect/cli"
import { Commands, Server, Standalone } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { Config } from "../../config"
import { resolve } from "@opencode/tui/config"
import { Global } from "@opencode/util/global"
import { errorMessage } from "../../util/error"

function readInteractiveConfig(read: Effect.Effect<Config.Info, Error>): Effect.Effect<Config.Info> {
  return read.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write("Warning: could not read CLI configuration: " + errorMessage(error) + "\n")
        return {}
      }),
    ),
  )
}

export default Runtime.handler(Commands.commands.mini, (input) =>
  Effect.gen(function* () {
    const requestedDirectory = Option.getOrUndefined(input.directory)
    if (requestedDirectory !== undefined) {
      const isDirectory = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.stat(requestedDirectory)),
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      )
      if (!isDirectory)
        return yield* new CliError.ShowHelp({
          commandPath: [Commands.name, "mini"],
          errors: [new CliError.ValidationError({ message: `No directory named "${requestedDirectory}"` })],
        })
      process.chdir(requestedDirectory)
    }
    if (input.fullscreen) {
      return yield* Effect.fail(
        new Error("--fullscreen is not available for `ocgnull mini`; run `ocgnull --fullscreen` for the fullscreen TUI"),
      )
    }
    const { runMini, validateMiniTerminal } = yield* Effect.promise(() => import("../../mini"))
    yield* Effect.promise(async () => validateMiniTerminal())
    const requestedServer = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
    const standalone = yield* Effect.serviceOption(Standalone).pipe(
      Effect.map((value) => Option.getOrElse(value, () => false)),
    )
    const server = yield* ServerConnection.resolve({
      server: Option.getOrUndefined(requestedServer),
      standalone,
      mismatch: "replace",
    })
    const config = yield* Config.Service
    const global = yield* Global.Service
    const resolved = resolve(yield* readInteractiveConfig(config.get()), {
      terminalSuspend: process.platform !== "win32",
    })
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const service = server.service
    yield* Effect.promise(() =>
      runMini({
        server: {
          endpoint: server.endpoint,
          local: Option.isNone(requestedServer),
          reconnect: service ? (signal) => runServicePromise(service.reconnect(), { signal }) : undefined,
          restart: service ? () => runServicePromise(service.restart()) : undefined,
        },
        continue: input.continue,
        session: Option.getOrUndefined(input.session),
        fork: input.fork,
        model: Option.getOrUndefined(input.model),
        agent: Option.getOrUndefined(input.agent),
        prompt: Option.getOrUndefined(input.prompt),
        replayOverride: Option.getOrUndefined(input.replay),
        replayLimit: Option.getOrUndefined(input.replayLimit),
        demo: input.demo,
        auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
        tuiConfig: resolved,
        resolvedConfig: resolved,
        config: {
          path: config.path,
          get: () => runServicePromise(config.get()) as never,
          update: (update) => runServicePromise(config.update(update)) as never,
        },
        paths: {
          home: global.home,
          state: global.state,
          log: global.log,
          config: global.config,
          data: global.data,
          cache: global.cache,
          tmp: global.tmp,
        },
      }),
    )
  }),
)
