// Lifecycle management for the split-footer renderer.
//
// Creates the OpenTUI CliRenderer in split-footer mode, resolves the theme
// from user and terminal preferences and
// constructs the RunFooter. Returns a Lifecycle handle whose close() writes
// the exit splash and tears everything down in the right order:
// footer.close → footer.destroy → renderer shutdown.
//
// Also wires SIGINT so Ctrl-c clears a live prompt draft first, then falls
// back to the usual two-press exit sequence through RunFooter.requestExit().
import os from "node:os"
import path from "path"
import {
  CliRenderEvents,
  RendererControlState,
  buildKittyKeyboardFlags,
  type CliRenderer,
  type ScrollbackWriter,
} from "@opentui/core"
import { isFallbackTitle } from "@opencode/util/session-title-fallback"
import { observeAppearance } from "../util/terminal-canvas"
import { renderMonochrome, startupCanvas } from "../util/ansi-monochrome"
import { setTerminalTitle } from "../util/renderer"
import { entrySplash, exitSplash } from "./splash"
import { resolveRunTheme } from "./theme"
import type {
  FooterApi,
  FormCancel,
  FormReply,
  InlineConfigService,
  InlinePromptInput,
  InlineRoute,
  InlineSelection,
  InlineSetup,
  MiniSettingChange,
  MiniSettings,
  MiniHost,
  PermissionReply,
  QueuedPromptAction,
  RunAgent,
  RunInput,
  RunPrompt,
  RunReference,
  RunSkill,
  RunTuiConfig,
} from "./types"
import type { Config } from "../config"
import { resolveMiniSettings } from "./runtime.boot"
import { formatModelLabel } from "./variant.shared"
import { createProgramStatusController, type PendingSession } from "../context/program-status"

const FOOTER_HEIGHT = 4

type SplashState = {
  entry: boolean
  exit: boolean
}

type CycleResult = {
  modelLabel?: string
  status?: string
  variant?: string | undefined
  variants?: string[]
}

export type LifecycleInput = {
  host: MiniHost
  getDirectory: () => string
  findFiles: (query: string) => Promise<string[]>
  agents: RunAgent[]
  references: RunReference[]
  skills: RunSkill[]
  sessionID: string
  sessionTitle?: string
  getSessionID?: () => string | undefined
  first: boolean
  history: RunPrompt[]
  agent: string | undefined
  model: RunInput["model"]
  variant: string | undefined
  tuiConfig: RunTuiConfig | Promise<RunTuiConfig>
  sdk?: RunInput["sdk"]
  resolvedConfig?: Config.Resolved
  configService?: InlineConfigService
  onInlineNavigate?: (route: InlineRoute) => boolean | void | Promise<boolean | void>
  onInlineSelection?: (selection: InlineSelection) => void
  onInlineConfigChange?: (config: Config.Resolved) => void
  onInlineSessionTitle?: (title?: string) => void
  onInlineSessionLocation?: (location: import("@opencode/client/promise").LocationRef) => void
  onInlineConfigUpdater?: (fn: (update: (draft: any) => void) => Promise<Config.Info>) => void
  onInlineEditorContext?: (fn: () => { text: string; sent: () => void } | undefined) => void
  onInlinePromptHistory?: (api: { entries: () => RunPrompt[]; append: (prompt: RunPrompt) => void }) => void
  onInlineEditorContextLabel?: (label: string | undefined) => void
  onInlineReplay?: () => void
  onPromptInsert?: (prompt: InlinePromptInput) => void
  onPromptClear?: () => void
  onInlineSessionDraft?: (sessionID: string, prompt: RunPrompt) => void
  onMiniSettingChange?: (change: MiniSettingChange) => Promise<MiniSettings>
  onPermissionReply: (input: PermissionReply) => void | Promise<void>
  onFormReply: (input: FormReply) => void | Promise<void>
  onFormCancel: (input: FormCancel) => void | Promise<void>
  onCycleVariant?: () => CycleResult | void
  onAgentSelect?: (agent: string) => void
  onModelSelect?: (model: NonNullable<RunInput["model"]>) => CycleResult | void | Promise<CycleResult | void>
  onVariantSelect?: (variant: string | undefined) => CycleResult | void | Promise<CycleResult | void>
  onInterrupt?: () => void
  onQueuedPromptAction?: (action: QueuedPromptAction, inboxID: string) => Promise<void>
  onSubagentSelect?: (sessionID: string | undefined) => void
  onSubagentInterrupt?: (sessionID: string) => void
}

export type Lifecycle = {
  footer: FooterApi
  onResize(fn: () => void): () => void
  refreshTheme(): void
  setTitle(title?: string): void
  setTerminalTitleEnabled?(enabled: boolean): void
  setProgramStatus?(sessions: PendingSession[]): void
  clearProgramStatus?(): void
  resetForReplay(): Promise<void>
  close(input: { showExit: boolean; sessionTitle?: string; sessionID?: string; history?: RunPrompt[] }): Promise<void>
}

// Gracefully tears down the renderer. Order matters: switch external output
// back to passthrough before leaving split-footer mode, so pending stdout
// doesn't get captured into the now-dead scrollback pipeline. closed rejects
// when the terminal is gone or the final flush times out; nothing is left to
// restore.
async function shutdown(renderer: CliRenderer): Promise<void> {
  if (renderer.isDestroyed) {
    return renderer.closed.catch(() => {})
  }

  if (renderer.externalOutputMode === "capture-stdout") {
    renderer.externalOutputMode = "passthrough"
  }

  if (renderer.screenMode === "split-footer") {
    renderer.screenMode = "main-screen"
  }

  if (!renderer.isDestroyed) {
    renderer.destroy()
  }
  await renderer.closed.catch(() => {})
}

function splashTitle(title: string | undefined, history: RunPrompt[]) {
  if (title && !isFallbackTitle(title)) return title
  return history.find((item) => item.text.trim().length > 0)?.text ?? title
}

function directoryLabel(directory: string, home: string) {
  const resolved = path.resolve(directory)
  const display =
    resolved === home ? "~" : resolved.startsWith(`${home}${path.sep}`) ? resolved.replace(home, "~") : resolved
  return display.replaceAll("\\", "/")
}

function queueSplash(
  renderer: Pick<CliRenderer, "writeToScrollback" | "requestRender">,
  state: SplashState,
  phase: keyof SplashState,
  write: ScrollbackWriter | undefined,
): boolean {
  if (state[phase]) {
    return false
  }

  if (!write) {
    return false
  }

  state[phase] = true
  renderer.writeToScrollback(write)
  renderer.requestRender()
  return true
}

// Boots the split-footer renderer and constructs the RunFooter.
//
// The renderer starts in split-footer mode with captured stdout so that
// scrollback commits and footer repaints happen in the same frame. After
// startup, RunFooter takes over the footer region.
export async function createRuntimeLifecycle(input: LifecycleInput): Promise<Lifecycle> {
  const footerTask = import("./footer")
  const tuiConfig = await input.tuiConfig
  const miniSettings = resolveMiniSettings(tuiConfig)
  const mono = miniSettings.mono
  const startup = startupCanvas(mono ? undefined : tuiConfig.theme)
  const renderer = await startup.open({
    stdin: input.host.terminal.stdin,
    targetFps: 30,
    maxFps: 60,
    useMouse: false,
    autoFocus: false,
    openConsoleOnError: false,
    exitOnCtrlC: false,
    useKittyKeyboard: mono
      ? { disambiguate: false, alternateKeys: false, events: false, allKeysAsEscapes: false, reportText: false }
      : { events: input.host.platform === "win32" },
    screenMode: "split-footer",
    footerHeight: FOOTER_HEIGHT,
    externalOutputMode: "capture-stdout",
    consoleMode: "disabled",
    clearOnShutdown: false,
  })
  let refresh: (() => void) | undefined
  const appearance = observeAppearance(renderer, () => refresh?.())
  renderer.once(CliRenderEvents.DESTROY, appearance.dispose)
  const currentMode = () => appearance.current() ?? renderer.themeMode ?? "dark"
  startup.follow(currentMode)
  await renderer.waitForThemeMode(300)
  const programStatus = createProgramStatusController({
    renderer: {
      setProgramStatus: (status) => !renderer.isDestroyed && renderer.setProgramStatus(status),
    },
  })
  let editorContextPending = false
  let titleEnabled = input.resolvedConfig?.terminal?.title ?? true
  let currentTitle: string | undefined = input.sessionTitle
  let titleOwned = false
  const renderTitle = () => {
    if (!titleEnabled) {
      if (titleOwned && renderer.controlState !== RendererControlState.EXPLICIT_SUSPENDED) {
        setTerminalTitle(renderer, "")
        titleOwned = false
      }
      return
    }
    titleOwned = true
    if (!currentTitle || isFallbackTitle(currentTitle)) {
      const basename = input.host.platform === "win32" ? path.win32.basename : path.posix.basename
      setTerminalTitle(renderer, basename(input.getDirectory()) || "Session")
      return
    }
    const chars = Array.from(currentTitle)
    setTerminalTitle(renderer, chars.length > 40 ? chars.slice(0, 37).join("") + "…" : currentTitle)
  }
  const setTitle = (title?: string) => {
    currentTitle = title
    renderTitle()
  }
  const setTerminalTitleEnabled = (enabled: boolean) => {
    if (titleEnabled === enabled) return
    titleEnabled = enabled
    renderTitle()
  }
  setTitle(input.sessionTitle)
  const theme = await resolveRunTheme(renderer, tuiConfig.theme, mono, currentMode)
  renderer.setBackgroundColor(theme.background)
  const state: SplashState = {
    entry: false,
    exit: false,
  }
  const { RunFooter } = await footerTask
  let closed = false
  let sigintRegistered = false
  let detachSigintListener: (() => void) | undefined
  let footer: InstanceType<typeof RunFooter> | undefined
  const inline =
    input.host.server && input.sdk
      ? ({
          sdk: input.sdk,
          server: input.host.server,
          directory: input.getDirectory(),
          app: input.host.app ?? {
            name: process.env.OCGNULL_CLIENT || "ocgnull",
            version: input.host.version,
            channel: process.env.OCGNULL_TUI_CHANNEL || "local",
          },
          paths: {
            cwd: input.getDirectory(),
            home: input.host.paths.home,
            state: input.host.paths.state ?? path.join(input.host.paths.home, ".local", "state", "ocgnull"),
            config: input.host.paths.config ?? path.join(input.host.paths.home, ".config", "ocgnull"),
            worktree:
              input.host.paths.data !== undefined
                ? path.join(input.host.paths.data, "worktree")
                : path.join(input.host.paths.home, ".local", "share", "ocgnull", "worktree"),
            tmp: input.host.paths.tmp ?? os.tmpdir(),
          },
          environment: input.host.environment,
          config: input.resolvedConfig ?? (tuiConfig as unknown as Config.Resolved),
          configService: input.configService,
          auto: input.host.auto,
          onNavigate: (route: InlineRoute) => input.onInlineNavigate?.(route),
          onSelection: (selection: InlineSelection) => input.onInlineSelection?.(selection),
          onExitRequest: () => footer?.requestExit() ?? false,
          onPromptSubmit: () => footer?.submitPrompt?.(),
          onReplay: () => input.onInlineReplay?.(),
          onConfigChange: (next: Config.Resolved) => input.onInlineConfigChange?.(next),
          onSessionTitle: (title?: string) => input.onInlineSessionTitle?.(title),
          onSessionLocation: (location) => input.onInlineSessionLocation?.(location),
          registerConfigUpdater: (fn: (update: (draft: any) => void) => Promise<Config.Info>) =>
            input.onInlineConfigUpdater?.(fn),
          registerEditorContext: (fn) => input.onInlineEditorContext?.(fn),
          onPromptHistory: (api) => input.onInlinePromptHistory?.(api),
          onEditorContextLabel: (label) => input.onInlineEditorContextLabel?.(label),
          onPromptInsert: (prompt: InlinePromptInput) =>
            input.onPromptInsert?.(prompt),
          onPromptClear: () => input.onPromptClear?.(),
          onSessionDraft: (sessionID, prompt) => input.onInlineSessionDraft?.(sessionID, prompt),
          onEditorContextPending: (pending) => {
            editorContextPending = pending
          },
          onOverlayChange: (open: boolean) => footer?.setOverlay(open),
          onGoalStatus: (goal?: string) => footer?.setGoal(goal),
        } satisfies InlineSetup)
      : undefined

  footer = new RunFooter(renderer, {
    directory: input.getDirectory,
    findFiles: input.findFiles,
    agents: input.agents,
    references: input.references,
    skills: input.skills,
    agent: input.agent,
    modelLabel: input.model ? formatModelLabel(input.model, input.variant) : "Default model",
    model: input.model,
    variant: input.variant,
    first: input.first,
    history: input.history,
    theme,
    // The transcript always starts one row below the terminal's prior output,
    // even when the entry splash itself is hidden.
    wrote: true,
    appearance: currentMode,
    tuiConfig,
    miniSettings: {
      current: miniSettings,
      update: input.onMiniSettingChange,
    },
    onMonoChange: (mono) => {
      if (mono) {
        renderer.disableKittyKeyboard()
        return
      }
      renderer.enableKittyKeyboard(buildKittyKeyboardFlags({ events: input.host.platform === "win32" }))
    },
    onPermissionReply: input.onPermissionReply,
    onFormReply: input.onFormReply,
    onFormCancel: input.onFormCancel,
    onCycleVariant: input.onCycleVariant,
    onAgentSelect: input.onAgentSelect,
    onModelSelect: input.onModelSelect,
    onVariantSelect: input.onVariantSelect,
    onInterrupt: input.onInterrupt,
    onQueuedPromptAction: input.onQueuedPromptAction,
    editorContextPending: () => editorContextPending,
    onEditorOpen: async ({ value }) => {
      if (closed || renderer.isDestroyed) {
        return
      }

      await renderer.idle().catch(() => {})
      detachSigint()
      const detachIgnore = input.host.signals.sigint.subscribe(() => {})
      try {
        return await input.host.editor.open({
          value,
          cwd: input.getDirectory(),
          renderer,
          stdin: input.host.terminal.stdin,
        })
      } finally {
        detachIgnore()
        attachSigint()
        if (!closed && !renderer.isDestroyed) renderTitle()
      }
    },
    subscribeThemeSignal: input.host.signals.sigusr2.subscribe,
    onSubagentSelect: input.onSubagentSelect,
    onSubagentInterrupt: input.onSubagentInterrupt,
    inline,
  })

  refresh = () => {
    if (footer.currentTheme().monochrome) void footer.refreshTheme()
  }
  startup.release(renderer)
  renderer.addPostProcessFn((buffer) => {
    const active = footer.currentTheme()
    if (active.monochrome && active.appearance) renderMonochrome(buffer, active.appearance, renderer)
  })
  if (theme.monochrome && theme.appearance !== currentMode()) refresh()

  const sigint = () => {
    footer.requestExit()
  }

  const attachSigint = () => {
    if (closed || sigintRegistered) {
      return
    }

    detachSigintListener = input.host.signals.sigint.subscribe(sigint)
    sigintRegistered = true
  }

  const detachSigint = () => {
    if (!sigintRegistered) {
      return
    }

    detachSigintListener?.()
    detachSigintListener = undefined
    sigintRegistered = false
  }

  attachSigint()

  const close = async (next: {
    showExit: boolean
    sessionTitle?: string
    sessionID?: string
    history?: RunPrompt[]
  }) => {
    if (closed) {
      return
    }

    closed = true
    detachSigint()
    let wroteExit = false

    try {
      footer.finishStartup()
      await footer.idle().catch(() => {})

      if (!renderer.isDestroyed && next.showExit && footer.currentMiniSettings().splash === "show") {
        const sessionID = next.sessionID || input.getSessionID?.() || input.sessionID
        wroteExit = queueSplash(
          renderer,
          state,
          "exit",
          exitSplash({
            title: splashTitle(next.sessionTitle ?? input.sessionTitle, next.history ?? input.history),
            session_id: sessionID,
            theme: footer.currentTheme().splash,
            mono: footer.currentMiniSettings().mono,
          }),
        )
        await renderer.idle().catch(() => {})
      }
    } finally {
      footer.close()
      await footer.idle().catch(() => {})
      footer.destroy()
      programStatus.clear()
      if (titleOwned) setTerminalTitle(renderer, "")
      await shutdown(renderer)
      if (!wroteExit) {
        input.host.stdout.write("\n")
      }
    }
  }

  programStatus.update([])
  return {
    footer,
    refreshTheme() {
      footer.refreshTheme()
    },
    setTitle,
    setTerminalTitleEnabled,
    setProgramStatus(sessions) {
      programStatus.update(sessions)
    },
    clearProgramStatus() {
      programStatus.clear()
    },
    onResize(fn) {
      let width = renderer.terminalWidth
      let height = renderer.terminalHeight
      const resize = () => {
        if (width === renderer.terminalWidth && height === renderer.terminalHeight) {
          return
        }

        width = renderer.terminalWidth
        height = renderer.terminalHeight
        fn()
      }
      renderer.on(CliRenderEvents.RESIZE, resize)
      return () => renderer.off(CliRenderEvents.RESIZE, resize)
    },
    async resetForReplay() {
      if (closed || renderer.isDestroyed || footer.isClosed) {
        throw new Error("runtime closed")
      }

      await footer.idle()
      if (closed || renderer.isDestroyed || footer.isClosed) {
        throw new Error("runtime closed")
      }

      footer.resetForReplay(true)
      renderer.resetSplitFooterForReplay({ clearSavedLines: false })
      if (footer.currentMiniSettings().splash === "show") renderer.writeToScrollback(
        entrySplash({
          version: input.host.version,
          theme: footer.currentTheme().splash,
          detail: directoryLabel(input.getDirectory(), input.host.paths.home),
          mono: footer.currentMiniSettings().mono,
        }),
      )
      renderer.requestRender()
      await renderer.idle().catch(() => {})
    },
    close,
  }
}
