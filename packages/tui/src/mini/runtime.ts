// Top-level orchestrator for `opencode mini`.
//
// Wires the boot sequence, lifecycle (renderer + footer), stream transport,
// and prompt queue together into a single session loop. The frontend paints
// before resolving its Session, then:
//   1. resolves TUI config, model info, and session history,
//   2. creates the split-footer lifecycle (renderer + RunFooter),
//   3. starts the stream transport (SDK event subscription), lazily for fresh
//      local sessions,
//   4. runs the prompt queue until the footer closes.
import { SessionMessage } from "@opencode/schema/session-message"
import type { LocationRef } from "@opencode/client/promise"
import type { Config } from "../config"
import { newSessionLocation } from "../config/new-session-location"
import { errorMessage } from "../util/error"
import { loadRunAgents, loadRunCommands, loadRunReferences, loadRunSkills } from "./catalog.shared"
import { promptCopy } from "./prompt.shared"
import {
  resolveMiniSettings,
  resolveModelInfo,
  resolveModelInfoStrict,
  resolveRunTuiConfig,
  resolveSessionInfo,
} from "./runtime.boot"
import { createRuntimeLifecycle } from "./runtime.lifecycle"
import { getExpansionOverride } from "./transcript"
import { cycleVariant, formatModelLabel, resolveVariant } from "./variant.shared"
import { verbosityPreset } from "./verbosity"
import type {
  LocalReplayRow,
  MiniHost,
  MiniSettings,
  RunInput,
  RunPrompt,
  RunProvider,
  RunTuiConfig,
  StreamCommit,
} from "./types"

type BootContext = Pick<RunInput, "sdk" | "agent" | "model" | "variant"> & {
  location: LocationRef
}

type CreateSessionInput = {
  location: LocationRef
  freshContext?: number
  agent: string | undefined
  model: RunInput["model"]
  variant: string | undefined
}

type CreateSession = (sdk: RunInput["sdk"], input: CreateSessionInput, signal?: AbortSignal) => Promise<ResolvedSession>
type Reconnect = (signal: AbortSignal) => Promise<RunInput["sdk"]>

type RunRuntimeInput = {
  host: MiniHost
  directory: string
  boot: () => Promise<BootContext>
  resolveSession: (sdk: RunInput["sdk"], signal: AbortSignal) => Promise<ResolvedSession>
  createSession?: CreateSession
  reconnect?: Reconnect
  files: RunInput["files"]
  initialInput?: string
  replay?: boolean
  replayOverride?: boolean
  replayLimit?: number
  demo?: RunInput["demo"]
  tuiConfig?: RunTuiConfig | Promise<RunTuiConfig>
  resolvedConfig?: Config.Resolved
  config?: Partial<Config.Interface> & Pick<Config.Interface, "update">
}

export type RunDeferredInput = {
  host: MiniHost
  sdk: RunInput["sdk"]
  reconnect?: Reconnect
  directory: string
  target: (sdk: RunInput["sdk"], signal: AbortSignal) => Promise<ResolvedSession>
  createSession?: CreateSession
  agent: RunInput["agent"]
  model: RunInput["model"]
  variant: RunInput["variant"]
  files: RunInput["files"]
  initialInput?: string
  replay?: boolean
  replayOverride?: boolean
  replayLimit?: number
  demo?: RunInput["demo"]
  tuiConfig?: RunTuiConfig | Promise<RunTuiConfig>
  resolvedConfig?: Config.Resolved
  config?: Partial<Config.Interface> & Pick<Config.Interface, "update">
}

type StreamTransportModule = Pick<
  Awaited<typeof import("./stream-v2.transport")>,
  "createSessionTransport" | "formatUnknownError"
>

export type RunRuntimeDeps = {
  createRuntimeLifecycle?: typeof createRuntimeLifecycle
  streamTransport?: Promise<StreamTransportModule>
}

type StreamState = {
  mod: StreamTransportModule
  handle: Awaited<ReturnType<StreamTransportModule["createSessionTransport"]>>
}

type RunDemo = ReturnType<(typeof import("./demo"))["createRunDemo"]>

type ResolvedSession = {
  sdk?: RunInput["sdk"]
  sessionID: string
  sessionTitle?: string
  location: RunInput["location"]
  model: RunInput["model"]
  variant: string | undefined
  agent?: string | undefined
  resume?: boolean
  fresh?: boolean
}

type RuntimeState = {
  sdk: RunInput["sdk"]
  shown: boolean
  model: RunInput["model"]
  defaultModel: RunInput["model"]
  providers: RunProvider[]
  variants: string[]
  activeVariant: string | undefined
  sessionID: string
  history: RunPrompt[]
  localRows: LocalReplayRow[]
  sessionTitle?: string
  agent: string | undefined
  location: LocationRef
  switching?: Promise<void>
  demo?: RunDemo
  selectSubagent?: (sessionID: string | undefined) => void
  session?: Promise<void>
  creating?: Promise<void>
  fresh?: boolean
  freshContext: number
  stream?: Promise<StreamState>
}

type ClientAttempt = {
  sdk: RunInput["sdk"]
  generation: number
  signal: AbortSignal
}

function variantsFor(providers: RunProvider[], model: RunInput["model"]) {
  if (!model) {
    return []
  }

  return Object.keys(providers.find((item) => item.id === model.providerID)?.models?.[model.modelID]?.variants ?? {})
}

function formRequestOptions(location: LocationRef | undefined) {
  if (!location) return
  return {
    headers: {
      "x-ocgnull-directory": encodeURIComponent(location.directory),
    },
  }
}

function formAlreadySettled(error: unknown) {
  return !!error && typeof error === "object" && "_tag" in error && error._tag === "FormAlreadySettledError"
}

const RESIZE_DELAY = 250
const LOCAL_REPLAY_ROW_LIMIT = 100

function abortable<A>(task: Promise<A>, signal: AbortSignal): Promise<A | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const abort = () => {
      signal.removeEventListener("abort", abort)
      resolve(undefined)
    }
    signal.addEventListener("abort", abort, { once: true })
    void task.then(
      (value) => {
        signal.removeEventListener("abort", abort)
        resolve(value)
      },
      () => {
        signal.removeEventListener("abort", abort)
        resolve(undefined)
      },
    )
  })
}

// Core runtime loop. Boot resolves the SDK context, then we set up the
// lifecycle (renderer + footer), wire the stream transport for SDK events,
// and feed prompts through the queue until the user exits.
//
// Files only attach on the first prompt turn -- after that, includeFiles
// flips to false so subsequent turns don't re-send attachments.
async function runInteractiveRuntime(input: RunRuntimeInput, deps: RunRuntimeDeps = {}): Promise<void> {
  const start = input.host.startup.now()
  const log = input.host.diagnostics.trace
  const config = input.config
  const configState: { current: MiniSettings; full?: Config.Resolved } = {
    current: resolveMiniSettings(),
    full: input.resolvedConfig,
  }
  const tuiConfigTask = resolveRunTuiConfig(input.tuiConfig, input.host.platform).then((tuiConfig) => {
    configState.current = resolveMiniSettings(configState.full ?? tuiConfig)
    return tuiConfig
  })
  const configService = config
    ? {
        path: config.path,
        get: config.get ?? (async () => (await tuiConfigTask) as unknown as Config.Info),
        update: config.update,
      }
    : undefined
  const inlineHooks: {
    navigate?: (route: import("./types").InlineRoute) => boolean | void | Promise<boolean | void>
    selection?: (selection: import("./types").InlineSelection) => void
    config?: (config: Config.Resolved) => void
    title?: (title?: string) => void
    insert?: (prompt: import("./types").InlinePromptInput) => void
    clear?: () => void
    location?: (location: import("@opencode/client/promise").LocationRef) => void
    updateConfig?: (update: (draft: any) => void) => Promise<Config.Info>
    takeEditorContext?: () => { text: string; sent: () => void } | undefined
    sessionDraft?: (sessionID: string, prompt: RunPrompt) => void
  } = {}
  const sessionDrafts = new Map<string, { prompt: RunPrompt; cursor?: number }>()
  const keepSessionDraft = (sessionID: string, prompt: RunPrompt) => {
    if (sessionDrafts.has(sessionID)) return true
    sessionDrafts.set(sessionID, { prompt: promptCopy(prompt), cursor: Infinity })
    return false
  }
  const admissionOrigins = new Map<string, { sessionID: string; freshContext: number; fresh: boolean }>()
  const ctx = await input.boot()
  const runtimeController = new AbortController()
  const session = {
    first: true,
    history: [] as RunPrompt[],
    model: undefined as RunInput["model"],
    variant: undefined as string | undefined,
  }
  const savedVariant = await input.host.preferences.resolveVariant(ctx.model)
  const state: RuntimeState = {
    sdk: ctx.sdk,
    shown: !session.first,
    model: ctx.model ?? session.model,
    defaultModel: undefined,
    providers: [],
    variants: [],
    activeVariant: resolveVariant(ctx.variant, session.variant, savedVariant, []),
    sessionID: "",
    history: [...session.history],
    localRows: [],
    agent: ctx.agent,
    location: ctx.location,
    freshContext: 0,
  }
  const settleForm = async (sessionID: string, formID: string) => {
    if (!state.stream) return
    const stream = await state.stream
    stream.handle.settleForm?.(sessionID, formID)
  }
  const shell = await (deps.createRuntimeLifecycle ?? createRuntimeLifecycle)({
    host: input.host,
    getDirectory: () => state.location.directory,
    findFiles: (query) =>
      state.sdk.file
        .find({
          query,
          type: "file",
          location: { directory: state.location.directory },
        })
        .then((result) => result.data.map((file) => file.path))
        .catch(() => []),
    agents: [],
    references: [],
    skills: [],
    sessionID: state.sessionID,
    sessionTitle: state.sessionTitle,
    getSessionID: () => state.sessionID,
    first: session.first,
    history: state.history,
    agent: state.agent,
    model: state.model,
    variant: state.activeVariant,
    tuiConfig: tuiConfigTask,
    sdk: state.sdk,
    resolvedConfig: input.resolvedConfig,
    configService,
    onInlineNavigate: (route) => inlineHooks.navigate?.(route),
    onInlineSelection: (selection) => inlineHooks.selection?.(selection),
    onInlineConfigChange: (next) => inlineHooks.config?.(next),
    onInlineSessionTitle: (title) => inlineHooks.title?.(title),
    onInlineSessionLocation: (location) => inlineHooks.location?.(location),
    onInlineConfigUpdater: (fn) => {
      inlineHooks.updateConfig = fn
    },
    onInlineEditorContext: (fn) => {
      inlineHooks.takeEditorContext = fn
    },
    onInlinePromptHistory: (api) => footer.setPromptHistory?.(api),
    onInlineEditorContextLabel: (label) => footer.setEditorContextLabel?.(label),
    onInlineReplay: () => requestReplay(true),
    onPromptInsert: (prompt) => inlineHooks.insert?.(prompt),
    onPromptClear: () => inlineHooks.clear?.(),
    onInlineSessionDraft: (sessionID, prompt) => inlineHooks.sessionDraft?.(sessionID, prompt),
    onMiniSettingChange: config
      ? async (change) => {
          const applyUpdate = inlineHooks.updateConfig ?? ((update: (draft: any) => void) => config.update(update))
          const info = await applyUpdate((draft) => {
            if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
            if (change.key === "verbosity") {
              Object.assign(draft.mini, verbosityPreset(change.value))
              return
            }
            draft.mini[change.key] = change.value
          })
          configState.current = resolveMiniSettings(info)
          return configState.current
        }
      : undefined,
    onPermissionReply: async (next) => {
      if (state.demo?.permission(next)) {
        return
      }

      log?.write("send.permission.reply", next)
      await state.sdk.permission.reply(next)
    },
    onFormReply: async (next) => {
      if (state.demo?.formReply(next)) return
      try {
        await state.sdk.session.form.reply(next, formRequestOptions(next.sessionID === "global" ? next.location : undefined))
      } catch (error) {
        if (!formAlreadySettled(error)) throw error
      }
      await settleForm(next.sessionID, next.formID)
    },
    onFormCancel: async (next) => {
      if (state.demo?.formCancel(next)) return
      try {
        await state.sdk.session.form.cancel(next, formRequestOptions(next.sessionID === "global" ? next.location : undefined))
      } catch (error) {
        if (!formAlreadySettled(error)) throw error
      }
      await settleForm(next.sessionID, next.formID)
    },
    onCycleVariant: () => {
      const model = state.model ?? state.defaultModel
      if (!model || state.variants.length === 0) {
        return {
          status: "no variants available",
        }
      }

      if (!state.model) state.model = model
      state.activeVariant = cycleVariant(state.activeVariant, state.variants)
      void input.host.preferences.saveVariant(model, state.activeVariant)
      syncInline()
      return {
        status: state.activeVariant ? `variant ${state.activeVariant}` : "variant default",
        modelLabel: formatModelLabel(model, state.activeVariant, state.providers),
        variant: state.activeVariant,
      }
    },
    onAgentSelect: (agent) => {
      state.agent = agent
      syncInline()
    },
    onModelSelect: async (model) => {
      if (state.model?.providerID === model.providerID && state.model.modelID === model.modelID) {
        return
      }

      state.model = model
      state.activeVariant = undefined
      state.variants = variantsFor(state.providers, model)
      const switching = input.host.preferences.resolveVariant(model).then((saved) => {
        const current = state.model
        if (!current || current.providerID !== model.providerID || current.modelID !== model.modelID) {
          return
        }

        state.activeVariant = resolveVariant(undefined, undefined, saved, state.variants)
      })
      state.switching = switching
      await switching
      if (state.switching === switching) {
        state.switching = undefined
      }

      const current = state.model
      if (!current || current.providerID !== model.providerID || current.modelID !== model.modelID) {
        return
      }

      syncInline()
      return {
        modelLabel: formatModelLabel(model, state.activeVariant, state.providers),
        status: `model ${model.modelID}`,
        variant: state.activeVariant,
        variants: state.variants,
      }
    },
    onVariantSelect: async (variant) => {
      const model = state.model ?? state.defaultModel
      if (!model || state.variants.length === 0) {
        return {
          status: "no variants available",
        }
      }

      if (variant && !state.variants.includes(variant)) {
        return {
          status: `variant ${variant} unavailable`,
        }
      }

      if (!state.model) state.model = model
      state.activeVariant = variant
      void input.host.preferences.saveVariant(model, state.activeVariant)
      syncInline()
      return {
        status: state.activeVariant ? `variant ${state.activeVariant}` : "variant default",
        modelLabel: formatModelLabel(model, state.activeVariant, state.providers),
        variant: state.activeVariant,
        variants: state.variants,
      }
    },
    onInterrupt: () => {
      if (state.demo?.interrupt()) return true
      if (!state.sessionID) {
        return false
      }

      // No in-flight guard: interruption acknowledges immediately server-side and repeating
      // it is an idempotent no-op, so repeated presses are never swallowed.
      void (
        state.stream
          ? state.stream.then((item) => item.handle.interruptActiveTurn())
          : state.sdk.session.interrupt({ sessionID: state.sessionID, resume: true })
      ).catch(() => {})
      return true
    },
    onQueuedPromptAction: async (action, inboxID) => {
      if (!state.sessionID) return
      log?.write(`send.pending.${action}`, { sessionID: state.sessionID, inboxID })
      if (action === "cancel") {
        await state.sdk.session.inbox.cancel({ sessionID: state.sessionID, inboxID })
        return
      }
      await state.sdk.session.inbox.update({ sessionID: state.sessionID, inboxID, delivery: action })
    },
    onSubagentInterrupt: (sessionID) => {
      log?.write("send.subagent.interrupt", { sessionID })
      void state.sdk.session.interrupt({ sessionID }).catch(() => {})
    },
    onSubagentSelect: (sessionID) => {
      state.selectSubagent?.(sessionID)
      log?.write("subagent.select", {
        sessionID,
      })
    },
  })
  await tuiConfigTask
  const thinking = () => configState.current.thinking === "show"
  const footer = shell.footer
  const syncInline = () => {
    footer.setInlineRoute?.(
      state.sessionID
        ? { type: "session", sessionID: state.sessionID }
        : { type: "home", location: state.location },
    )
    footer.setInlineSelection?.({
      agent: state.agent,
      model: state.model ?? state.defaultModel,
      variant: state.activeVariant,
    })
  }
  inlineHooks.selection = (selection) => {
    let changed = false
    if (selection.agent && selection.agent !== state.agent) {
      state.agent = selection.agent
      footer.event({ type: "agent", agent: state.agent })
      changed = true
    }
    if (selection.model && selection.model !== state.model) {
      if (state.model?.providerID !== selection.model.providerID || state.model.modelID !== selection.model.modelID) {
        state.model = selection.model
        state.variants = variantsFor(state.providers, selection.model)
        state.activeVariant = resolveVariant(selection.variant, undefined, undefined, state.variants)
        footer.event({
          type: "model",
          model: formatModelLabel(selection.model, state.activeVariant, state.providers),
          selection: selection.model,
        })
        footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
        changed = true
      }
    }
    if ("variant" in selection && selection.variant !== state.activeVariant) {
      state.activeVariant = selection.variant
      const model = state.model ?? state.defaultModel
      if (model) void input.host.preferences.saveVariant(model, selection.variant)
      footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
      if (model)
        footer.event({
          type: "model",
          model: formatModelLabel(model, state.activeVariant, state.providers),
          selection: model,
        })
      changed = true
    }
    if (changed) syncInline()
  }
  inlineHooks.config = (next) => {
    void handleConfigChange(next)
  }
  inlineHooks.title = (title) => {
    if (!title || title === state.sessionTitle) return
    state.sessionTitle = title
    shell.setTitle(title)
  }
  inlineHooks.location = (location) => {
    if (location.directory === state.location.directory && location.workspaceID === state.location.workspaceID) return
    state.location = location
    syncInline()
    void requestCatalogRefresh()
  }
  inlineHooks.insert = (prompt) => {
    footer.appendPrompt?.(prompt)
  }
  inlineHooks.clear = () => {
    footer.appendPrompt?.({ text: "" })
  }
  inlineHooks.sessionDraft = (sessionID, prompt) => {
    sessionDrafts.set(sessionID, { prompt: promptCopy(prompt), cursor: Infinity })
  }
  const firstPaint = footer.idle().catch(() => {})
  const offRuntimeClose = footer.onClose(() => {
    state.demo?.interrupt()
    runtimeController.abort()
  })
  let clientGeneration = 0
  let clientController = new AbortController()
  let modelAttempt: AbortController | undefined
  let modelLoad: Promise<void> | undefined
  let modelLoadQueued = false
  let modelLoadStarted = false

  const updateClient = (sdk: RunInput["sdk"]) => {
    if (state.sdk === sdk) return
    state.sdk = sdk
    clientGeneration++
    clientController.abort()
    clientController = new AbortController()
    modelAttempt?.abort()
    if (modelLoadStarted && !state.model) void requestModelLoad()
  }

  const clientAttempt = (signal?: AbortSignal): ClientAttempt => ({
    sdk: state.sdk,
    generation: clientGeneration,
    signal: AbortSignal.any(
      signal
        ? [runtimeController.signal, clientController.signal, signal]
        : [runtimeController.signal, clientController.signal],
    ),
  })

  const currentClient = (attempt: ClientAttempt) =>
    !footer.isClosed && !attempt.signal.aborted && attempt.generation === clientGeneration && attempt.sdk === state.sdk

  const ensureSession = () => {
    if (state.sessionID) {
      return Promise.resolve()
    }

    if (state.session) {
      return state.session
    }

    const task = input
      .resolveSession(state.sdk, runtimeController.signal)
      .then(async (next) => {
        if (next.sdk) updateClient(next.sdk)
        if (footer.isClosed || runtimeController.signal.aborted) return
        state.sessionID = next.sessionID
        state.sessionTitle = next.sessionTitle ?? state.sessionTitle
        state.agent = next.agent
        state.location = next.location
        shell.setTitle(state.sessionTitle)
        state.model = next.model
        state.activeVariant = next.variant
        footer.event({ type: "agent", agent: state.agent })
        if (!next.resume) {
          state.fresh = !next.sessionID
          syncInline()
          return
        }
        const resumed = await resolveSessionInfo(state.sdk, next.sessionID, next.model, runtimeController.signal)
        if (footer.isClosed || runtimeController.signal.aborted) return
        session.first = resumed.first
        session.history = resumed.history
        session.model = resumed.model
        session.variant = resumed.variant
        state.shown = !resumed.first
        state.history = [...resumed.history]
        state.model = next.model ?? resumed.model
        const resumedSavedVariant = state.model ? await input.host.preferences.resolveVariant(state.model) : undefined
        state.activeVariant = resolveVariant(next.variant, resumed.variant, resumedSavedVariant, [])
        session.variant = state.activeVariant
        footer.event({ type: "history", history: resumed.history })
        footer.event({ type: "first", first: resumed.first })
        syncInline()
        if (footer.isClosed || runtimeController.signal.aborted) return
        await shell.resetForReplay()
      })
      .catch((error) => {
        if (footer.isClosed || runtimeController.signal.aborted) return
        throw error
      })
    state.session = task
    void task.catch(() => {
      if (state.session === task) state.session = undefined
    })
    return task
  }

  const materializeFreshSession = async () => {
    if (state.sessionID) return
    if (!input.createSession) throw new Error("New sessions are unavailable")
    if (state.creating) return state.creating
    const task = (async () => {
      if (!state.fresh) await ensureSession()
      if (footer.isClosed || runtimeController.signal.aborted || state.sessionID) return
      const created = await input.createSession!(state.sdk, {
        location: state.location,
        freshContext: state.freshContext,
        agent: state.agent,
        model: state.model ?? state.defaultModel,
        variant: state.activeVariant,
      }, runtimeController.signal)
      if (footer.isClosed || runtimeController.signal.aborted) return
      if (!created.sessionID) throw new Error("Failed to create session")
      state.fresh = false
      state.sessionID = created.sessionID
      state.sessionTitle = created.sessionTitle
      state.agent = created.agent ?? state.agent
      state.location = created.location ?? state.location
      shell.setTitle(state.sessionTitle)
      state.model = created.model ?? state.model
      state.variants = variantsFor(state.providers, state.model)
      state.activeVariant = created.variant ?? state.activeVariant
      log?.write("session.new", { sessionID: state.sessionID })
      footer.event({ type: "agent", agent: state.agent })
      if (state.model)
        footer.event({
          type: "model",
          model: formatModelLabel(state.model, state.activeVariant, state.providers),
          selection: state.model,
        })
      footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
      footer.event({ type: "history", history: [] })
      footer.event({ type: "first", first: true })
      footer.event({
        type: "stream.subagent",
        state: { tabs: [], details: {}, permissions: [], forms: [] },
      })
      footer.event({ type: "stream.view", view: { type: "prompt" } })
      footer.event({ type: "queued.prompts", prompts: [] })
      footer.event({
        type: "stream.patch",
        patch: { phase: "idle", usage: undefined, tps: undefined, first: true, status: "", notice: "" },
      })
      syncInline()
    })()
    state.creating = task
    void task.catch(() => {})
    try {
      await task
    } finally {
      if (state.creating === task) state.creating = undefined
    }
  }

  const currentModelLoad = (generation: number, sdk: RunInput["sdk"]) =>
    !footer.isClosed && !runtimeController.signal.aborted && generation === clientGeneration && sdk === state.sdk

  const loadCurrentModel = async () => {
    const generation = clientGeneration
    const sdk = state.sdk
    const selected = state.model
    const controller = new AbortController()
    const signal = AbortSignal.any([runtimeController.signal, controller.signal])
    modelAttempt = controller
    try {
      const info = await abortable(resolveModelInfo(sdk, state.location, signal), signal)
      if (
        !info ||
        !currentModelLoad(generation, sdk) ||
        (selected && (state.model?.providerID !== selected.providerID || state.model.modelID !== selected.modelID))
      )
        return
      applyModelInfo(
        info,
        selected ? session.variant : state.activeVariant,
        { sdk, generation, signal },
        !!selected,
        savedVariant,
      )
    } finally {
      if (modelAttempt === controller) modelAttempt = undefined
    }
  }

  function requestModelLoad(): Promise<void> {
    modelLoadQueued = true
    if (modelLoad || footer.isClosed) return modelLoad ?? Promise.resolve()
    const task = (async () => {
      while (modelLoadQueued && !footer.isClosed) {
        modelLoadQueued = false
        await loadCurrentModel()
      }
    })()
    modelLoad = task
    const cleanup = () => {
      if (modelLoad === task) modelLoad = undefined
      if (modelLoadQueued && !footer.isClosed) void requestModelLoad()
    }
    void task.then(cleanup, cleanup)
    return task
  }

  const modelTask = firstPaint.then(async () => {
    if (footer.isClosed) return
    await ensureSession()
    if (footer.isClosed) return
    modelLoadStarted = true
    return requestModelLoad()
  })
  const rememberLocal = (commit: StreamCommit) => {
    const last = state.localRows.at(-1)
    if (
      last &&
      (commit.kind === "assistant" || commit.kind === "reasoning") &&
      last.commit.kind === commit.kind &&
      last.commit.source === commit.source &&
      last.commit.messageID === commit.messageID &&
      last.commit.partID === commit.partID &&
      last.commit.tool === commit.tool
    ) {
      state.localRows = [...state.localRows.slice(0, -1), { commit }]
      return
    }
    state.localRows = [...state.localRows, { commit }].slice(-LOCAL_REPLAY_ROW_LIMIT)
  }

  const applyCatalog = (
    catalog: {
      agents: Awaited<ReturnType<typeof loadRunAgents>>
      references: Awaited<ReturnType<typeof loadRunReferences>>
      skills: Awaited<ReturnType<typeof loadRunSkills>>
      commands: Awaited<ReturnType<typeof loadRunCommands>>
    },
    attempt: ClientAttempt,
  ) => {
    if (!currentClient(attempt)) return
    footer.event({
      type: "catalog",
      agents: catalog.agents,
      references: catalog.references,
      skills: catalog.skills,
      commands: catalog.commands,
    })
  }

  const fetchCatalog = async (attempt: ClientAttempt) => {
    const [agents, references, skills, commands] = await Promise.all([
      loadRunAgents(attempt.sdk, state.location, attempt.signal),
      loadRunReferences(attempt.sdk, state.location, attempt.signal),
      loadRunSkills(attempt.sdk, state.location, attempt.signal).catch(() => []),
      loadRunCommands(attempt.sdk, state.location, attempt.signal),
    ])
    return { agents, references, skills, commands }
  }

  const loadCatalog = async (attempt: ClientAttempt) => {
    const catalog = await abortable(
      Promise.all([
        loadRunAgents(attempt.sdk, state.location, attempt.signal).catch(() => []),
        loadRunReferences(attempt.sdk, state.location, attempt.signal).catch(() => []),
        loadRunSkills(attempt.sdk, state.location, attempt.signal).catch(() => []),
        loadRunCommands(attempt.sdk, state.location, attempt.signal).catch(() => []),
      ]).then(([agents, references, skills, commands]) => ({ agents, references, skills, commands })),
      attempt.signal,
    )
    if (catalog) applyCatalog(catalog, attempt)
  }

  function applyModelInfo(
    info: Awaited<ReturnType<typeof resolveModelInfo>>,
    current: string | undefined,
    attempt: ClientAttempt,
    boot = false,
    saved = savedVariant,
  ) {
    if (!currentClient(attempt)) return
    state.providers = info.providers
    const model = state.model ?? state.defaultModel
    state.variants = variantsFor(state.providers, model)
    state.activeVariant = boot
      ? resolveVariant(ctx.variant, current, saved, state.variants)
      : current && !state.variants.includes(current)
        ? undefined
        : current
    if (footer.isClosed) return
    footer.event({ type: "models", providers: info.providers })
    footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
    if (model)
      footer.event({
        type: "model",
        model: formatModelLabel(model, state.activeVariant, state.providers),
        selection: model,
      })
    syncInline()
  }

  let catalogRefresh:
    | {
        attempt: ClientAttempt
        source: AbortSignal | undefined
        queued: boolean
        task: Promise<void>
      }
    | undefined
  let defaultModelLoad: Promise<void> | undefined
  let defaultModelQueued = false
  const loadDefaultModel = (attempt: ClientAttempt) => {
    if (state.model || !currentClient(attempt)) return
    if (defaultModelLoad) {
      defaultModelQueued = true
      return
    }
    defaultModelQueued = false
    defaultModelLoad = attempt.sdk.model
      .default(
        {
          location: {
            directory: state.location.directory,
          },
        },
        { signal: attempt.signal },
      )
      .then(async (result) => {
        if (!result.data || state.model || !currentClient(attempt)) return
        const model = { providerID: result.data.providerID, modelID: result.data.id }
        const changed =
          state.defaultModel?.providerID !== model.providerID || state.defaultModel.modelID !== model.modelID
        const saved = changed ? await input.host.preferences.resolveVariant(model) : undefined
        if (state.model || !currentClient(attempt)) return
        state.defaultModel = model
        state.variants = variantsFor(state.providers, model)
        if (changed) state.activeVariant = resolveVariant(ctx.variant, state.activeVariant, saved, state.variants)
        if (state.activeVariant) state.model = model
        footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
        footer.event({
          type: "model",
          model: formatModelLabel(model, state.activeVariant, state.providers),
          selection: model,
        })
      })
      .catch(() => {})
      .finally(() => {
        defaultModelLoad = undefined
        if (defaultModelQueued) loadDefaultModel(clientAttempt())
      })
  }
  const requestCatalogRefresh = (signal?: AbortSignal): Promise<void> => {
    const attempt = clientAttempt(signal)
    if (!currentClient(attempt)) return Promise.resolve()
    const running = catalogRefresh
    if (
      running &&
      !running.attempt.signal.aborted &&
      running.attempt.generation === attempt.generation &&
      running.attempt.sdk === attempt.sdk
    ) {
      running.queued = true
      return running.task
    }

    const refresh = {
      attempt,
      source: signal,
      queued: true,
      task: Promise.resolve(),
    }
    const task = (async () => {
      await Promise.all([abortable(modelTask, attempt.signal), abortable(initialCatalog, attempt.signal)])
      while (refresh.queued && currentClient(attempt)) {
        refresh.queued = false
        const [catalog, info] = await Promise.all([
          abortable(fetchCatalog(attempt), attempt.signal),
          abortable(resolveModelInfoStrict(attempt.sdk, state.location, attempt.signal), attempt.signal),
        ])
        if (!currentClient(attempt)) return
        if (catalog) applyCatalog(catalog, attempt)
        if (info) applyModelInfo(info, state.activeVariant, attempt)
        loadDefaultModel(attempt)
      }
    })()
    refresh.task = task
    catalogRefresh = refresh
    const cleanup = () => {
      if (catalogRefresh !== refresh) return
      catalogRefresh = undefined
      if (refresh.queued && currentClient(attempt)) void requestCatalogRefresh(refresh.source)
    }
    void task.then(cleanup, cleanup)
    return task
  }

  const initialCatalog = firstPaint
    .then(() => (footer.isClosed ? undefined : ensureSession()))
    .then(() => (footer.isClosed ? undefined : loadCatalog(clientAttempt())))
    .catch(() => {})
  void initialCatalog

  if (input.host.startup.showTiming) {
    void firstPaint.then(() => {
      if (footer.isClosed) return
      footer.append({
        kind: "system",
        text: `startup ${Math.max(0, Math.round(input.host.startup.now() - start))}ms`,
        phase: "final",
        source: "system",
      })
    })
  }

  const createDemo = async () => {
    const { createRunDemo } = await import("./demo")
    return createRunDemo({
      footer,
      sessionID: state.sessionID,
      thinking: thinking(),
    })
  }

  if (input.demo) {
    await firstPaint
    if (!footer.isClosed) {
      await ensureSession()
      state.demo = await createDemo()
    }
  }

  let streamTask = deps.streamTransport
  const loadStreamTransport = () => {
    if (streamTask) return streamTask
    streamTask = import("./stream-v2.transport")
    return streamTask
  }
  const ensureStream = (options?: {
    failInitialHydration?: boolean
    replay?: boolean
    existingSessionID?: string
  }) => {
    const expected = options?.existingSessionID
    if (expected !== undefined && state.sessionID !== expected) {
      return Promise.reject(new Error("Session changed during replay"))
    }
    if (state.stream) {
      return state.stream
    }

    // Share eager prewarm and first-turn boot through one in-flight promise,
    // but clear it if transport creation fails so a later prompt can retry.
    const next = (async () => {
      if (expected !== undefined) {
        if (state.sessionID !== expected) throw new Error("Session changed during replay")
      } else {
        await ensureSession()
        if (footer.isClosed) {
          throw new Error("runtime closed")
        }
        if (!state.sessionID) await materializeFreshSession()
        if (footer.isClosed) {
          throw new Error("runtime closed")
        }
        if (!state.sessionID) throw new Error("Session creation was cancelled")
      }
      const sessionID = expected ?? state.sessionID
      if (!sessionID) throw new Error("Session creation was cancelled")
      if (expected !== undefined && state.sessionID !== expected) throw new Error("Session changed during replay")

      const mod = await loadStreamTransport()
      if (footer.isClosed) {
        throw new Error("runtime closed")
      }
      if (expected !== undefined && state.sessionID !== expected) throw new Error("Session changed during replay")

      const handle = await mod.createSessionTransport({
        sdk: state.sdk,
        reconnect: input.reconnect,
        onClient: updateClient,
        readTextFile: input.host.files.readText,
        location: state.location,
        sessionID,
        thinking,
        tools: () => configState.current.tools !== "hide",
        toolsCollapsed: () => configState.current.tools === "collapsed",
        grouping: () => configState.current.grouping,
        isExpanded: (key) => getExpansionOverride(state.sessionID, key),
        replay: options?.replay ?? replayEnabled(),
        replayLimit: replayLimit(),
        failInitialHydration: options?.failInitialHydration === true,
        footer,
        onCommit: rememberLocal,
        onSessionTitle: (title) => {
          state.sessionTitle = title
          shell.setTitle(title)
        },
        getSessionTitle: () => state.sessionTitle,
        onProgramStatus: (sessions) => shell.setProgramStatus?.(sessions),
        trace: log,
        onCatalogRefresh: requestCatalogRefresh,
        contextLimit: (model) =>
          state.providers.find((provider) => provider.id === model.providerID)?.models[model.modelID]?.limit?.context,
        autoAccept: () => Boolean(input.host.auto || configState.full?.session?.permissions === "autoaccept"),
        onAutoAcceptError: (error) =>
          footer.inline?.notify({
            title: "Permission auto-reply failed",
            message: errorMessage(error),
            variant: "error",
          }),
      })
      if (footer.isClosed) {
        await handle.close()
        throw new Error("runtime closed")
      }
      if (expected !== undefined && state.sessionID !== expected) {
        await handle.close()
        throw new Error("Session changed during replay")
      }

      state.selectSubagent = (sessionID) => handle.selectSubagent(sessionID)
      return { mod, handle }
    })()
    state.stream = next
    void next.catch(() => {
      if (state.stream === next) {
        state.stream = undefined
      }
    })
    return next
  }

  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  const offResize = shell.onResize(() => {
    if (resizeTimer) {
      clearTimeout(resizeTimer)
    }

    resizeTimer = setTimeout(() => {
      resizeTimer = undefined
      if (footer.isClosed) {
        return
      }

      shell.refreshTheme()
      if (!replayEnabled() || !state.stream) {
        return
      }

      void state.stream
        .then((item) =>
          item.handle.replayOnResize({
            localRows: () => state.localRows,
            reset: () => shell.resetForReplay(),
          }),
        )
        .catch(() => {})
    }, RESIZE_DELAY)
  })

  const renderPromptError = async (prompt: RunPrompt, error: unknown, signal?: AbortSignal) => {
    if (signal?.aborted || footer.isClosed) return
    const text =
      (await state.stream?.then((item) => item.mod).catch(() => undefined))?.formatUnknownError(error) ??
      errorMessage(error)
    const commit = {
      kind: "error",
      text,
      phase: "start",
      source: "system",
      messageID: prompt.messageID,
    } as const
    rememberLocal(commit)
    footer.append(commit)
  }

  let includeFiles = true

  function replayEnabled() {
    return input.replayOverride ?? configState.full?.mini?.replay ?? input.replay ?? true
  }

  function replayLimit() {
    if (input.replayLimit !== undefined) return input.replayLimit
    if (configState.full?.mini?.scrollback === "full") return Number.POSITIVE_INFINITY
    return configState.full?.mini?.replay_limit
  }

  function configTranscriptKey(config: Config.Resolved | undefined) {
    if (!config) return ""
    return JSON.stringify({
      theme: [config.theme?.name, config.theme?.mode, config.mini?.mono],
      mini: [
        config.mini?.thinking,
        config.mini?.tools,
        config.mini?.shell_output,
        config.mini?.turn_summary,
        config.mini?.scrollback,
        config.mini?.grouping,
        config.mini?.markdown,
        config.mini?.tps,
        config.mini?.replay_limit,
        config.mini?.replay,
      ],
      session: [config.session?.markdown, config.session?.tps],
    })
  }

  let replayTask: Promise<void> | undefined
  let replayQueued = false
  let replayQueuedForce = false
  let activeTurn: Promise<void> | undefined
  let activeSettle: Promise<void> | undefined
  let admittedStream: Awaited<ReturnType<typeof ensureStream>> | undefined

  async function waitForActiveWork() {
    while (activeTurn || activeSettle) {
      await Promise.allSettled([activeTurn, activeSettle].filter((item): item is Promise<void> => !!item))
    }
  }

  async function replayHistory(force = false) {
    const sessionID = state.sessionID
    if (!sessionID || footer.isClosed) return
    if (!force && !replayEnabled()) return
    const active = () => state.sessionID === sessionID
    if (state.switching) await state.switching.catch(() => {})
    if (footer.isClosed || !active()) return
    await waitForActiveWork()
    if (footer.isClosed || !active()) return
    if (state.switching) await state.switching.catch(() => {})
    if (footer.isClosed || !active()) return
    await footer.idle().catch(() => {})
    if (footer.isClosed || !active()) return
    const currentStream = state.stream
    if (currentStream) await currentStream.then((item) => item.handle.close()).catch(() => {})
    if (footer.isClosed || !active()) return
    if (state.stream === currentStream) state.stream = undefined
    state.localRows = []
    await shell.resetForReplay()
    if (footer.isClosed || !active()) return
    await ensureStream({ replay: true, existingSessionID: sessionID })
  }

  function requestReplay(force = false) {
    if (footer.isClosed) return
    replayQueued = true
    if (force) replayQueuedForce = true
    if (replayTask) return
    const task = (async () => {
      while (replayQueued && !footer.isClosed) {
        replayQueued = false
        const runForce = replayQueuedForce
        replayQueuedForce = false
        await replayHistory(runForce)
      }
    })()
    replayTask = task
    void task
      .catch(() => {})
      .finally(() => {
        if (replayTask === task) replayTask = undefined
        if (replayQueued && !footer.isClosed) requestReplay(replayQueuedForce)
      })
  }

  async function handleConfigChange(next: Config.Resolved) {
    const previous = configState.full
    configState.full = next
    configState.current = resolveMiniSettings(next)
    if (previous && previous.mini?.thinking !== next.mini?.thinking) {
      const stream = state.stream
      if (stream) {
        void stream
          .then((item) => item.handle.refreshSubagents?.())
          .catch(() => {})
      }
    }
    shell.setTerminalTitleEnabled?.(next.terminal?.title ?? true)
    await Promise.resolve(footer.setConfig?.(next)).catch(() => {})
    if (!previous) return
    if (previous.session?.permissions !== next.session?.permissions && state.stream) {
      await state.stream
        .then((item) => item.handle.refreshBlockers?.())
        .catch(() => {})
    }
    if (footer.isClosed || !state.sessionID) return
    if (!replayEnabled()) return
    if (configTranscriptKey(previous) === configTranscriptKey(next)) return
    requestReplay()
  }

  const saveCurrentDraft = () => {
    const id = state.sessionID
    if (!id || id === "dummy") return
    const draft = footer.getPrompt?.()
    if (draft && (draft.text.trim() || draft.parts.length > 0))
      sessionDrafts.set(id, { prompt: draft, cursor: footer.getPromptCursor?.() })
    else sessionDrafts.delete(id)
  }

  const startFreshSession = async (location?: LocationRef) => {
    if (!input.createSession) throw new Error("New sessions are unavailable")
    saveCurrentDraft()
    await state.switching?.catch(() => {})
    const switching = (async () => {
      const mode = configState.full?.session.new_location ?? (await tuiConfigTask).session.new_location
      const target = location ?? newSessionLocation(mode, input.directory, state.location)
      state.freshContext += 1
      await footer.idle().catch(() => {})
      await state.stream?.then((item) => item.handle.close()).catch(() => {})
      state.stream = undefined
      state.session = Promise.resolve()
      state.fresh = true
      state.selectSubagent = undefined
      state.shown = false
      state.sessionID = ""
      state.sessionTitle = undefined
      const movedLocation =
        target.directory !== state.location.directory || target.workspaceID !== state.location.workspaceID
      state.location = target
      shell.setTitle(undefined)
      state.history = []
      state.localRows = []
      includeFiles = true
      state.demo = input.demo ? await createDemo() : undefined
      log?.write("session.new.pending", { directory: target.directory })
      footer.event({
        type: "stream.subagent",
        state: { tabs: [], details: {}, permissions: [], forms: [] },
      })
      footer.event({ type: "stream.view", view: { type: "prompt" } })
      footer.event({ type: "queued.prompts", prompts: [] })
      footer.event({
        type: "stream.patch",
        patch: { phase: "idle", usage: undefined, tps: undefined, first: true, status: "", notice: "" },
      })
      syncInline()
      if (movedLocation) void requestCatalogRefresh()
      footer.replacePrompt?.({ text: "", parts: [] })
      await shell.resetForReplay()
      await state.demo?.start()
    })()
    state.switching = switching
    try {
      await switching
    } catch (error) {
      footer.event({
        type: "stream.patch",
        patch: { phase: "idle", status: "failed to start new session" },
      })
      const commit = {
        kind: "error",
        text: errorMessage(error),
        phase: "start",
        source: "system",
        messageID: SessionMessage.ID.create(),
      } as const
      rememberLocal(commit)
      footer.append(commit)
    } finally {
      if (state.switching === switching) state.switching = undefined
    }
  }

  const switchSession = async (sessionID: string, prompt?: RunPrompt): Promise<boolean> => {
    if (!sessionID || sessionID === state.sessionID) return true
    await state.switching?.catch(() => {})
    const previous = {
      sessionID: state.sessionID,
      sessionTitle: state.sessionTitle,
      session: state.session,
      fresh: state.fresh,
      agent: state.agent,
      location: state.location,
      model: state.model,
      variants: state.variants,
      activeVariant: state.activeVariant,
      shown: state.shown,
      history: state.history,
      localRows: state.localRows,
      first: session.first,
      sessionHistory: session.history,
      sessionModel: session.model,
      sessionVariant: session.variant,
    }
    let streamClosed = false
    let outcome = true
    let previousDraft: RunPrompt | undefined
    let previousCursor: number | undefined
    const switching = (async () => {
      // Keep the previous draft only after the target session resolves, so a failed switch keeps the prompt intact.
      const info = await state.sdk.session
        .get({ sessionID }, { signal: runtimeController.signal })
        .catch((error: unknown) => {
          const message = errorMessage(error)
          if (footer.inline) footer.inline.notify({ title: "Could not switch session", message, variant: "error" })
          else footer.event({ type: "stream.patch", patch: { status: `failed to switch session: ${message}` } })
          syncInline()
          return undefined
        })
      if (!info || footer.isClosed) {
        outcome = false
        return
      }
      saveCurrentDraft()
      previousDraft = footer.getPrompt?.()
      previousCursor = footer.getPromptCursor?.()
      await footer.idle().catch(() => {})
      await state.stream?.then((item) => item.handle.close()).catch(() => {})
      streamClosed = true
      state.stream = undefined
      state.session = undefined
      state.fresh = false
      state.selectSubagent = undefined
      state.sessionID = info.id
      state.sessionTitle = info.title
      state.agent = info.agent ?? state.agent
      state.location = info.location as LocationRef
      shell.setTitle(info.title)
      state.model = info.model ? { providerID: info.model.providerID, modelID: info.model.id } : state.model
      state.variants = variantsFor(state.providers, state.model)
      const resumed = await resolveSessionInfo(state.sdk, info.id, state.model, runtimeController.signal)
      session.first = resumed.first
      session.history = resumed.history
      session.model = resumed.model
      session.variant = resumed.variant
      state.shown = !resumed.first
      state.history = [...resumed.history]
      state.model = state.model ?? resumed.model ?? state.defaultModel
      state.variants = variantsFor(state.providers, state.model)
      const saved = state.model ? await input.host.preferences.resolveVariant(state.model) : undefined
      state.activeVariant = resolveVariant(info.model?.variant, resumed.variant, saved, state.variants)
      state.localRows = []
      includeFiles = true
      footer.event({ type: "agent", agent: state.agent })
      footer.event({ type: "history", history: state.history })
      footer.event({ type: "first", first: resumed.first })
      footer.event({ type: "queued.prompts", prompts: [] })
      footer.event({
        type: "stream.subagent",
        state: { tabs: [], details: {}, permissions: [], forms: [] },
      })
      footer.event({ type: "stream.view", view: { type: "prompt" } })
      footer.event({
        type: "stream.patch",
        patch: { phase: "idle", usage: undefined, tps: undefined, first: resumed.first, status: "", notice: "" },
      })
      if (state.model)
        footer.event({
          type: "model",
          model: formatModelLabel(state.model, state.activeVariant, state.providers),
          selection: state.model,
        })
      footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
      syncInline()
      const restoredDraft = prompt ? { prompt } : sessionDrafts.get(state.sessionID)
      footer.replacePrompt?.(restoredDraft?.prompt ?? { text: "", parts: [] }, restoredDraft?.cursor)
      await shell.resetForReplay()
      await ensureStream({ failInitialHydration: true })
      void requestCatalogRefresh()
      log?.write("session.switch", { sessionID: state.sessionID })
    })()
    state.switching = switching
    try {
      await switching
    } catch (error) {
      outcome = false
      const message = errorMessage(error)
      if (footer.inline) footer.inline.notify({ title: "Could not switch session", message, variant: "error" })
      else footer.event({ type: "stream.patch", patch: { status: `failed to switch session: ${message}` } })
      if (streamClosed) {
        state.sessionID = previous.sessionID
        state.sessionTitle = previous.sessionTitle
        state.session = previous.session
        state.fresh = previous.fresh
        state.agent = previous.agent
        state.location = previous.location
        state.model = previous.model
        state.variants = previous.variants
        state.activeVariant = previous.activeVariant
        state.shown = previous.shown
        state.history = previous.history
        state.localRows = previous.localRows
        session.first = previous.first
        session.history = previous.sessionHistory
        session.model = previous.sessionModel
        session.variant = previous.sessionVariant
        state.stream = undefined
        shell.setTitle(state.sessionTitle)
        footer.event({ type: "stream.view", view: { type: "prompt" } })
        footer.event({ type: "agent", agent: state.agent })
        footer.event({ type: "history", history: state.history })
        footer.event({ type: "first", first: previous.first })
        if (state.model)
          footer.event({
            type: "model",
            model: formatModelLabel(state.model, state.activeVariant, state.providers),
            selection: state.model,
          })
        footer.event({ type: "variants", variants: state.variants, current: state.activeVariant })
        footer.replacePrompt?.(
          previousDraft ? promptCopy(previousDraft) : { text: "", parts: [] },
          previousCursor,
        )
        if (!footer.isClosed) {
          try {
            await footer.idle().catch(() => {})
            await shell.resetForReplay()
            if (previous.sessionID) await ensureStream({ failInitialHydration: true })
          } catch (restoreError) {
            const restoreMessage = errorMessage(restoreError)
            if (footer.inline)
              footer.inline.notify({ title: "Could not restore session", message: restoreMessage, variant: "error" })
            else
              footer.event({
                type: "stream.patch",
                patch: { status: "failed to restore session: " + restoreMessage },
              })
          }
        }
      }
      syncInline()
    } finally {
      if (state.switching === switching) state.switching = undefined
    }
    return outcome
  }

  inlineHooks.navigate = async (route) => {
    if (route.type === "session") return switchSession(route.sessionID, route.prompt)
    await startFreshSession(route.location)
    return true
  }

  const sendEditorContext = async (prompt: RunPrompt) => {
    if (prompt.mode === "shell") return
    const context = inlineHooks.takeEditorContext?.()
    if (!context) return
    await state.sdk.session.synthetic({ sessionID: state.sessionID, text: context.text, resume: false })
    context.sent()
  }

  const runQueue = async () => {
    await firstPaint
    if (footer.isClosed) return
    await ensureSession()
    if (footer.isClosed) return
    if (state.demo) {
      await state.demo.start()
    }

    const mod = await import("./runtime.queue")
    const createSession = input.createSession
    await mod.runPromptQueue({
      footer,
      initialInput: input.initialInput,
      trace: log,
      onSend: (prompt, emittedUser) => {
        if (prompt.messageID) {
          admissionOrigins.set(prompt.messageID, {
            sessionID: state.sessionID,
            freshContext: state.freshContext,
            fresh: !state.sessionID,
          })
        }
        state.shown = true
        state.history.push({ ...prompt, delivery: undefined })
        // Pending inputs can still be cancelled; only replay rows already printed.
        if (emittedUser) {
          rememberLocal({
            kind: "user",
            text: prompt.text,
            phase: "start",
            source: "system",
            messageID: prompt.messageID,
          })
        }
      },
      admit: async (prompt, delivery, signal) => {
        const origin = prompt.messageID ? admissionOrigins.get(prompt.messageID) : undefined
        if (prompt.messageID) admissionOrigins.delete(prompt.messageID)
        const expected = origin ?? { sessionID: state.sessionID, freshContext: state.freshContext, fresh: false }
        const preserve = () => {
          const source = expected.sessionID
          const keptExisting = source ? keepSessionDraft(source, prompt) : false
          if (footer.inline)
            footer.inline.notify({
              title: "Queued prompt not sent",
              message: keptExisting
                ? "The session changed before the prompt was admitted; your current draft was preserved."
                : "The session changed before the prompt was admitted; it was kept as a draft.",
              variant: "warning",
            })
          else footer.event({ type: "stream.patch", patch: { status: "queued prompt not sent: session changed" } })
        }
        const activeOrigin = () =>
          expected.fresh
            ? state.freshContext === expected.freshContext && (state.sessionID === "" || state.fresh === false)
            : state.sessionID === expected.sessionID
        await state.switching?.catch(() => {})
        if (!activeOrigin()) return preserve()
        await modelTask
        if (!activeOrigin()) return preserve()
        const next = await ensureStream()
        const targetID = state.sessionID
        const stillOrigin = () =>
          expected.fresh ? state.sessionID === targetID && state.freshContext === expected.freshContext : state.sessionID === expected.sessionID
        if (!stillOrigin()) return preserve()
        try {
          await next.handle.admitPromptTurn(
            {
              agent: state.agent,
              model: state.model,
              variant: state.activeVariant,
              prompt,
              files: input.files,
              includeFiles: false,
              signal,
            },
            delivery,
          )
          admittedStream = next
        } catch (error) {
          if (!stillOrigin()) return preserve()
          throw error
        }
      },
      onAdmissionError: renderPromptError,
      onCompact: async () => {
        await modelTask
        if (!state.sessionID) {
          footer.event({ type: "stream.patch", patch: { phase: "idle", status: "no session to compact" } })
          return
        }
        await state.sdk.session.compact({ sessionID: state.sessionID }, formRequestOptions(state.location))
      },
      settle: async () => {
        const target = admittedStream
        admittedStream = undefined
        if (!target) return
        const settled = Promise.withResolvers<void>()
        activeSettle = settled.promise
        try {
          await target.handle.waitForIdle()
        } finally {
          settled.resolve()
          if (activeSettle === settled.promise) activeSettle = undefined
        }
      },
      onNewSession: createSession ? () => startFreshSession() : undefined,
      run: async (prompt, signal, admitted) => {
        if (state.demo && (await state.demo.prompt(prompt, signal))) {
          return
        }

        const turn = Promise.withResolvers<void>()
        activeTurn = turn.promise
        const origin = prompt.messageID ? admissionOrigins.get(prompt.messageID) : undefined
        if (prompt.messageID) admissionOrigins.delete(prompt.messageID)
        const expected = origin ?? { sessionID: state.sessionID, freshContext: state.freshContext, fresh: !state.sessionID }
        const preserve = () => {
          const keptExisting = expected.sessionID ? keepSessionDraft(expected.sessionID, prompt) : false
          if (footer.inline)
            footer.inline.notify({
              title: "Prompt not sent",
              message: keptExisting
                ? "The session changed before the prompt was submitted; your current draft was preserved."
                : "The session changed before the prompt was submitted; it was kept as a draft.",
              variant: "warning",
            })
          else footer.event({ type: "stream.patch", patch: { status: "prompt not sent: session changed" } })
        }
        const originActive = () =>
          expected.fresh ? state.freshContext === expected.freshContext : state.sessionID === expected.sessionID
        await state.switching?.catch(() => {})
        if (!originActive() || (expected.fresh && state.sessionID && state.fresh !== true)) {
          turn.resolve()
          if (activeTurn === turn.promise) activeTurn = undefined
          return preserve()
        }

        try {
          await modelTask
          if (!originActive()) return preserve()
          const next = await ensureStream()
          const targetID = state.sessionID
          if (expected.fresh ? state.freshContext !== expected.freshContext : state.sessionID !== expected.sessionID) return preserve()
          await sendEditorContext(prompt)
          if (targetID !== state.sessionID) return preserve()
          await next.handle.runPromptTurn(
            {
              agent: state.agent,
              model: state.model,
              variant: state.activeVariant,
              prompt,
              files: input.files,
              includeFiles,
              signal,
            },
            admitted,
          )
          if (prompt.messageID) {
            state.localRows = state.localRows.filter(
              (row) => row.commit.kind !== "user" || row.commit.messageID !== prompt.messageID,
            )
          }
          // Shell and skill turns never send CLI file attachments; keep them
          // pending for the next prompt-shaped turn.
          if (prompt.mode !== "shell" && prompt.command?.source !== "skill") includeFiles = false
        } catch (error) {
          await renderPromptError(prompt, error, signal)
        } finally {
          turn.resolve()
          if (activeTurn === turn.promise) activeTurn = undefined
        }
      },
    })
  }

  try {
    if (input.demo) {
      await firstPaint
      if (footer.isClosed) return
      await ensureStream()
    } else {
      void modelTask.catch(() => {})
      void firstPaint
        .then(async () => {
          if (footer.isClosed) return
          await ensureSession()
          if (footer.isClosed || !state.sessionID) return
          return ensureStream()
        })
        .catch(() => {})
    }

    try {
      await runQueue()
    } finally {
      if (resizeTimer) {
        clearTimeout(resizeTimer)
      }
      offResize()
      await state.stream?.then((item) => item.handle.close()).catch(() => {})
    }
  } finally {
    runtimeController.abort()
    offRuntimeClose()

    await shell.close({
      showExit: state.shown && !!state.sessionID,
      sessionTitle: state.sessionTitle,
      sessionID: state.sessionID,
      history: state.history,
    })
  }
}

// Deferred mode paints before session resolution. The caller may back the
// generated client with a transport that is still acquiring a daemon.
export async function runInteractiveDeferredMode(input: RunDeferredInput, deps?: RunRuntimeDeps): Promise<void> {
  const sdk = input.sdk

  return runInteractiveRuntime(
    {
      host: input.host,
      directory: input.directory,
      files: input.files,
      initialInput: input.initialInput,
      replay: input.replay,
      replayOverride: input.replayOverride,
      replayLimit: input.replayLimit,
      demo: input.demo,
      tuiConfig: input.tuiConfig,
      resolvedConfig: input.resolvedConfig,
      config: input.config,
      reconnect: input.reconnect,
      resolveSession: input.target,
      createSession: input.createSession,
      boot: async () => {
        return {
          sdk,
          location: { directory: input.directory },
          agent: input.agent,
          model: input.model,
          variant: input.variant,
        }
      },
    },
    deps,
  )
}
