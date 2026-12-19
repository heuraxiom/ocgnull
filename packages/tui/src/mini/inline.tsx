/** @jsxImportSource @opentui/solid */
// Inline host for the split-footer TUI.
//
// The direct mode transcript owns terminal scrollback and the prompt footer. This module mounts the
// shared TUI data/client/theme providers inside that footer so the existing dialogs and panels render
// at native footer height: no alternate screen, no scrollback mutation, and no duplicate copies of
// session, auth, model, usage, MCP, settings, or worktree UIs.
//
// Existing footer unit tests render RunFooterView without inline services; in that case RunFooter
// keeps its original minimal provider tree and none of this code mounts.
import { useContext, ErrorBoundary, createEffect, createMemo, createSignal, on, onCleanup, onMount, untrack, type Accessor, type JSX } from "solid-js"
import { TextAttributes, type CliRenderer, type ScrollBoxRenderable } from "@opentui/core"
import { useRenderer, useKeyboard } from "@opentui/solid"
import path from "node:path"
import { parseSessionID } from "@opencode/util/session-mention"
import { ConfigProvider, useConfig, type Config } from "../config"
import { ArgsProvider } from "../context/args"
import { AttentionProvider, useAttention } from "../context/attention"
import { ClipboardProvider, useClipboard, type ClipboardService } from "../context/clipboard"
import { ClientProvider, useClient } from "../context/client"
import { DataProvider, useData, locationKey } from "../context/data"
import { EditorContextProvider, editorContextFileLabel, editorSelectionKey, formatEditorContext, useEditorContext } from "../context/editor"
import { ExitProvider } from "../context/exit"
import { Keymap } from "../context/keymap"
import { LocationProvider, useLocation } from "../context/location"
import { LogProvider } from "../context/log"
import { PermissionProvider } from "../context/permission"
import { PromptRefProvider } from "../context/prompt"
import { RouteProvider, useRoute, type Route } from "../context/route"
import {
  TuiAppProvider,
  TuiLifecycleProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiPaths,
} from "../context/runtime"
import { SessionTabsContext, useSessionTabs } from "../context/session-tabs"
import { SessionTerminalsProvider } from "../context/session-terminals"
import { StorageProvider } from "../context/storage"
import { ThemeProvider, createThemeSource, useTheme, useThemes } from "../context/theme"
import { LocalProvider, useLocal } from "../context/local"
import { FrecencyProvider } from "../prompt/frecency"
import { PromptHistoryContext, PromptHistoryProvider } from "../prompt/history"
import { PromptStashProvider } from "../prompt/stash"
import { Toast, ToastProvider, useToast } from "../ui/toast"
import { DialogProvider, useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogHelp } from "../ui/dialog-help"
import { DialogSessionList } from "../component/dialog-session-list"
import { DialogModel, openAfterSignIn } from "../component/dialog-model"
import { DialogAgent } from "../component/dialog-agent"
import { DialogVariant } from "../component/dialog-variant"
import { DialogIntegration } from "../component/dialog-integration"
import { DialogUsage } from "../component/usage"
import { DialogMcp } from "../component/dialog-mcp"
import { DialogThemeList } from "../component/dialog-theme-list"
import { DialogSkill } from "../component/dialog-skill"
import { DialogSessionRename } from "../component/dialog-session-rename"
import { DialogStatus } from "../component/dialog-status"
import { DialogDebug } from "../component/dialog-debug"
import { DialogPair } from "../component/dialog-pair"
import { DialogHighlights } from "../component/dialog-highlights"
import { DialogExperiments } from "../component/dialog-experiments"
import { DialogStash } from "../component/dialog-stash"
import { DialogFork } from "../routes/session/dialog-fork"
import { DialogMessage } from "../routes/session/dialog-message"
import { usePromptMove } from "../component/prompt/move"
import { createTuiClipboard } from "../clipboard"
import { errorMessage } from "../util/error"
import { InlineExport, formatSessionTranscript } from "./inline-export"
import { InlineDiffSurface } from "./inline-diff"
import {
  InlineGoalSurface,
  InlineOpenSurface,
  InlinePluginsSurface,
  InlineScriptsSurface,
  InlineShellsSurface,
  InlineSidebarSurface,
  InlineStatsSurface,
  InlineSubagentsSurface,
  InlineTerminalListSurface,
  InlineTerminalSurface,
  type InlineNavigation,
} from "./inline-surfaces"
import { InlineFindSurface, InlineHistorySurface, InlineTimelineSurface } from "./inline-history"
import { InlineSettingsSurface } from "./inline-settings"
import { usePromptRestore } from "../prompt/restore"
import { usePromptStash } from "../prompt/stash"
import { resolveMiniSettings } from "./runtime.boot"
import { promptCopy, promptSame } from "./prompt.shared"
import { verbosityChange, verbosityPreset } from "./verbosity"
import { INLINE_COMMANDS, lookupInlineCommand, lookupInlineCommandByID } from "./commands"
import type { PromptInfo } from "../prompt/history"
import { newSessionLocation } from "../config/new-session-location"
import { ClientMcp } from "../context/client-mcp"
import { createGoal } from "../feature-plugins/prompt/goal"
import type { Plugin } from "@opencode/plugin/tui"
import type {
  InlineConfigService,
  InlineController,
  InlineRoute,
  InlineSelection,
  InlineSetup,
  InlineToast,
  RunPrompt,
  RunPromptPart,
} from "./types"

export type InlineProviderProps = {
  setup: InlineSetup
  renderer: CliRenderer
  clipboard?: ClipboardService
  blocking?: Accessor<boolean>
  children: JSX.Element
  onController?: (controller: InlineController | undefined) => void
  targetRoute?: Accessor<InlineRoute | undefined>
  targetSelection?: Accessor<InlineSelection | undefined>
  getPrompt?: () => RunPrompt | undefined
  replacePrompt?: (prompt: RunPrompt, cursor?: number) => void
}

function cloneConfigValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value)
    const next: unknown[] = []
    seen.set(value, next)
    for (const item of value) next.push(cloneConfigValue(item, seen))
    return next
  }
  if (!value || typeof value !== "object") return value
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  if (seen.has(value)) return seen.get(value)
  const next: Record<string, unknown> = {}
  seen.set(value, next)
  for (const [key, item] of Object.entries(value)) next[key] = cloneConfigValue(item, seen)
  return next
}

function routeKey(route: InlineRoute): string {
  if (route.type === "session") return `session:${route.sessionID}`
  return `home:${route.location?.directory ?? ""}:${route.location?.workspaceID ?? ""}`
}

function routeFromContext(route: Route): InlineRoute | undefined {
  if (route.type === "session")
    return {
      type: "session",
      sessionID: route.sessionID,
      ...(route.prompt ? { prompt: promptInfoToRunPrompt(route.prompt) } : {}),
    }
  if (route.type === "home")
    return {
      type: "home",
      location: route.location,
      ...(route.prompt ? { prompt: promptInfoToRunPrompt(route.prompt) } : {}),
    }
  return undefined
}

function selectionKey(selection: InlineSelection | undefined): string {
  return JSON.stringify([
    selection?.agent ?? "",
    selection?.model?.providerID ?? "",
    selection?.model?.modelID ?? "",
    selection?.variant ?? "",
  ])
}

function promptInfoToRunPrompt(info: PromptInfo): import("./types").RunPrompt {
  return {
    text: info.text,
    ...(info.pasted?.length ? { pasted: structuredClone(info.pasted) } : {}),
    parts: [
      ...(info.files ?? []).map((file) => ({
        type: "file" as const,
        url: file.uri,
        filename: file.name,
        description: file.description,
        ...(file.mention
          ? {
              source: {
                type: "file",
                path: file.name ?? file.uri,
                text: {
                  start: file.mention.start,
                  end: file.mention.end,
                  value: file.mention.text,
                },
              },
            }
          : {}),
      })),
      ...(info.agents ?? []).map((agent) => ({
        type: "agent" as const,
        name: agent.name,
        ...(agent.mention
          ? {
              source: {
                start: agent.mention.start,
                end: agent.mention.end,
                value: agent.mention.text,
              },
            }
          : {}),
      })),
      ...(info.skills ?? []).map((skill) => ({
        type: "skill" as const,
        id: String(skill.id),
        ...(skill.mention
          ? {
              source: {
                start: skill.mention.start,
                end: skill.mention.end,
                value: skill.mention.text,
              },
            }
          : {}),
      })),
    ],
    ...(info.mode === "shell" ? { mode: "shell" as const } : {}),
  }
}

function runPromptToPromptInfo(prompt: RunPrompt): PromptInfo {
  const files: NonNullable<PromptInfo["files"]> = []
  const agents: NonNullable<PromptInfo["agents"]> = []
  const skills: NonNullable<PromptInfo["skills"]> = []
  for (const part of prompt.parts as RunPromptPart[]) {
    if (part.type === "file") {
      if (/^data:(?:image|video)\//i.test(part.url)) continue
      files.push({
        uri: part.url,
        ...(part.filename ? { name: part.filename } : {}),
        ...(part.description ? { description: part.description } : {}),
        ...(part.source?.text
          ? { mention: { start: part.source.text.start, end: part.source.text.end, text: part.source.text.value } }
          : {}),
      })
    } else if (part.type === "agent") {
      agents.push({
        name: part.name,
        ...(part.source
          ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } }
          : {}),
      })
    } else if (part.type === "skill") {
      skills.push({
        id: part.id as NonNullable<PromptInfo["skills"]>[number]["id"],
        ...(part.source
          ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } }
          : {}),
      })
    }
  }
  return {
    text: prompt.text,
    files,
    agents,
    skills,
    pasted: structuredClone(prompt.pasted ?? []),
    ...(prompt.mode ? { mode: prompt.mode } : {}),
  }
}

function inlineTabsStub() {
  return {
    enabled: () => false,
    tabs: () => [],
    current: () => undefined,
    recentlyClosed: () => [],
    status: () => ({
      unread: undefined,
      promptPulse: 0,
      attention: false as const,
      busy: false,
      renaming: false,
    }),
    select: () => {},
    open: () => {},
    close: () => {},
    reopen: () => {},
    newTab: () => false,
    add: () => {},
    move: () => {},
    cycle: () => {},
    cycleUnread: () => {},
    selectIndex: () => {},
    scrollAnchor: () => undefined,
    setScrollAnchor: () => {},
    groupExpanded: () => undefined,
    setGroupExpanded: () => {},
  } as unknown as ReturnType<typeof useSessionTabs>
}

function InlineError(props: { error: unknown }) {
  return (
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <text fg="#ff5555" wrapMode="word">
        Inline interface error: {errorMessage(props.error)}
      </text>
    </box>
  )
}

function InlineWorkspaceMove(props: { sessionID?: string }) {
  const move = usePromptMove({
    projectID: () => undefined,
    sessionID: () => props.sessionID,
  })
  createEffect(() => {
    void move.open()
  })
  return null
}

function InlineBtwAnswer(props: { sessionID: string; question: string }) {
  const client = useClient()
  const toast = useToast()
  const theme = useTheme()
  const themes = useThemes()
  const clipboard = useClipboard()
  const [answer, setAnswer] = createSignal<string>()
  const [pending, setPending] = createSignal(true)
  const [failed, setFailed] = createSignal("")
  let scroll: ScrollBoxRenderable | undefined
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  const copy = () => {
    const value = answer()?.trim()
    if (!value) return
    void clipboard
      .write(value)
      .then(() => toast.show({ message: "Answer copied to clipboard", variant: "success" }))
      .catch((error: unknown) => toast.show({ message: errorMessage(error), variant: "error" }))
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 2,
    commands: [{ bind: "c", title: "Copy answer", group: "/btw", run: copy }],
  }))
  useKeyboard((event) => {
    if (!scroll) return
    if (event.name === "up" || event.name === "k") return scroll.scrollBy(-1)
    if (event.name === "down" || event.name === "j") return scroll.scrollBy(1)
    if (event.name === "pageup") return scroll.scrollBy(-10)
    if (event.name === "pagedown") return scroll.scrollBy(10)
    if (event.name === "home") return scroll.scrollTo(0)
    if (event.name === "end") return scroll.scrollTo(scroll.scrollHeight)
  })

  onMount(() => {
    const id = props.sessionID
    if (!id || id === "dummy") {
      toast.show({ message: "Open a session first", variant: "warning" })
      setFailed("Open a session first")
      setPending(false)
      return
    }
    const instructions =
      "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions."
    void client.api.session
      .generate({ sessionID: id, prompt: [instructions, props.question].join("\n\n") })
      .then((result) => {
        if (!disposed) setAnswer(result.text.trim())
      })
      .catch((error: unknown) => {
        if (disposed) return
        toast.error(error)
        setFailed(errorMessage(error))
        setAnswer("")
      })
      .finally(() => {
        if (!disposed) setPending(false)
      })
  })

  return (
    <box flexDirection="column" width="100%" height="100%" paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" gap={2} flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          /btw
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {props.question.replace(/\s+/g, " ")}
        </text>
      </box>
      {pending() ? (
        <text fg={theme.text.muted}>Thinking…</text>
      ) : failed() ? (
        <text fg={theme.text.feedback.error.base} wrapMode="word">{failed()}</text>
      ) : (
        <scrollbox
          ref={(element) => (scroll = element)}
          focused
          flexGrow={1}
          horizontalScrollbarOptions={{ visible: false }}
          verticalScrollbarOptions={{ visible: true }}
        >
          <markdown
            content={answer()}
            syntaxStyle={themes.currentSyntax()}
            conceal={true}
            fg={theme.markdown.text}
            bg={theme.background.base}
            tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.background.base }}
          />
        </scrollbox>
      )}
      <text fg={theme.text.muted} wrapMode="none">{failed() ? "esc close" : "j/k scroll · c copy · esc close"}</text>
    </box>
  )
}

export function RunInlineRoot(props: InlineProviderProps) {
  const renderer = props.renderer
  const setup = props.setup
  const ownedClipboard = props.clipboard ? undefined : createTuiClipboard(renderer)
  const clipboard = props.clipboard ?? ownedClipboard!
  onCleanup(() => {
    if (ownedClipboard) void ownedClipboard.dispose().catch(() => {})
  })
  const tabs = inlineTabsStub()
  const themeSource = createMemo(() => createThemeSource(setup.paths.config))
  const configService = createMemo<InlineConfigService | undefined>(() => setup.configService)
  const [suspended, setSuspended] = createSignal(false)

  return (
    <LogProvider log={() => {}}>
      <ExitProvider exit={() => {}}>
        <TuiAppProvider value={setup.app}>
          <TuiPathsProvider value={setup.paths}>
            <TuiLifecycleProvider
              value={{
                add() {
                  return () => {}
                },
              }}
            >
              <TuiTerminalEnvironmentProvider
                value={{
                  platform: process.platform,
                  variables: setup.environment?.variables,
                  localServer: setup.server.local ?? setup.environment?.localServer,
                }}
              >
                <TuiStartupProvider value={{ skipInitialLoading: true }}>
                  <StorageProvider>
                    <ArgsProvider auto={setup.auto}>
                      <ConfigProvider
                        config={setup.config}
                        service={configService()}
                        options={{
                          terminalSuspend: process.platform !== "win32",
                          environment: setup.environment?.variables,
                        }}
                      >
                        <ClipboardProvider value={clipboard}>
                          <ToastProvider>
                            <RouteProvider>
                              <ClientProvider
                                api={setup.sdk}
                                url={setup.server.url}
                                headers={setup.server.headers}
                                service={
                                  setup.server.service
                                    ? {
                                        reconnect: setup.server.service.reconnect,
                                        restart: setup.server.service.restart!,
                                      }
                                    : undefined
                                }
                              >
                                <PermissionProvider>
                                  <DataProvider directory={setup.directory}>
                                    <LocationProvider>
                                      <SessionTabsContext.Provider value={tabs}>
                                        <SessionTerminalsProvider>
                                          <ThemeProvider
                                            mode={renderer.themeMode ?? "dark"}
                                            source={themeSource()}
                                            inline
                                          >
                                            <ErrorBoundary
                                              fallback={(error: unknown) => <InlineError error={error} />}
                                            >
                                              <LocalProvider>
                                                <PromptStashProvider>
                                                  <FrecencyProvider>
                                                    <PromptHistoryProvider>
                                                      <PromptRefProvider>
                                                        <EditorContextProvider>
                                                          <AttentionProvider>
                                                            <DialogProvider suspended={suspended}>
                                                              <InlineBridge
                                                                setup={setup}
                                                                targetRoute={props.targetRoute}
                                                                targetSelection={props.targetSelection}
                                                                onController={props.onController}
                                                                getPrompt={props.getPrompt}
                                                                replacePrompt={props.replacePrompt}
                                                                blocking={props.blocking}
                                                                suspended={suspended}
                                                                setSuspended={setSuspended}
                                                              />
                                                              <ClientMcp />
                                                              {props.children}
                                                              <Toast />
                                                            </DialogProvider>
                                                          </AttentionProvider>
                                                        </EditorContextProvider>
                                                      </PromptRefProvider>
                                                    </PromptHistoryProvider>
                                                  </FrecencyProvider>
                                                </PromptStashProvider>
                                              </LocalProvider>
                                            </ErrorBoundary>
                                          </ThemeProvider>
                                        </SessionTerminalsProvider>
                                      </SessionTabsContext.Provider>
                                    </LocationProvider>
                                  </DataProvider>
                                </PermissionProvider>
                              </ClientProvider>
                            </RouteProvider>
                          </ToastProvider>
                        </ClipboardProvider>
                      </ConfigProvider>
                    </ArgsProvider>
                  </StorageProvider>
                </TuiStartupProvider>
              </TuiTerminalEnvironmentProvider>
            </TuiLifecycleProvider>
          </TuiPathsProvider>
        </TuiAppProvider>
      </ExitProvider>
    </LogProvider>
  )
}

function registerInlineNotifications(input: {
  data: ReturnType<typeof useData>
  attention: ReturnType<typeof useAttention>
  toast: ReturnType<typeof useToast>
  route: ReturnType<typeof useRoute>
}) {
  const { data, attention, toast, route } = input
  const activeID = () =>
    route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
  const inActive = (sessionID: string) => {
    const id = activeID()
    if (!id) return false
    return data.session.root(sessionID) === data.session.root(id)
  }
  const notify = (
    sessionID: string | undefined,
    message: string,
    sound: "default" | "question" | "permission" | "error" | "done" | "subagent_done",
    title?: string,
  ) => {
    if (!sessionID || !inActive(sessionID)) return
    const session = data.session.get(sessionID)
    const isSubagent = session?.parentID !== undefined
    void attention.notify({
      title: title ?? session?.title,
      message,
      notification: isSubagent ? false : { when: "blurred" },
      sound: { name: sound, when: "always" },
    })
  }
  const hasRunningChild = (sessionID: string) =>
    data.session
      .family(sessionID)
      .some(
        (child) =>
          child !== sessionID &&
          data.session.get(child)?.parentID === sessionID &&
          data.session.status(child) === "running",
      )
  const errored = new Set<string>()
  const terminal = new Set<string>()
  const forms = new Set<string>()
  const permissions = new Set<string>()
  const started = (sessionID: string) => {
    errored.delete(sessionID)
    terminal.delete(sessionID)
  }
  const ended = (sessionID: string) => {
    if (terminal.has(sessionID)) return
    terminal.add(sessionID)
    if (errored.has(sessionID)) {
      errored.delete(sessionID)
      return
    }
    const session = data.session.get(sessionID)
    notify(sessionID, "Session done", session?.parentID ? "subagent_done" : "done")
  }
  const dispose = [
    data.on("form.created", (event) => {
      if (forms.has(event.data.form.id)) return
      forms.add(event.data.form.id)
      notify(event.data.form.sessionID, "Input needs response", "question", event.data.form.title)
    }),
    data.on("form.replied", (event) => forms.delete(event.data.id)),
    data.on("form.cancelled", (event) => forms.delete(event.data.id)),
    data.on("permission.asked", (event) => {
      if (permissions.has(event.data.id)) return
      permissions.add(event.data.id)
      notify(event.data.sessionID, "Permission needs input", "permission")
    }),
    data.on("permission.replied", (event) => permissions.delete(event.data.requestID)),
    data.on("session.execution.started", (event) => started(event.data.sessionID)),
    data.on("session.execution.succeeded", (event) => {
      const session = data.session.get(event.data.sessionID)
      if (!session?.parentID && hasRunningChild(event.data.sessionID)) return
      ended(event.data.sessionID)
    }),
    data.on("session.execution.interrupted", (event) => ended(event.data.sessionID)),
    data.on("session.execution.failed", (event) => {
      const sessionID = event.data.sessionID
      if (terminal.has(sessionID)) return
      if (errored.has(sessionID)) {
        ended(sessionID)
        return
      }
      errored.add(sessionID)
      if (!["provider.free-limit", "provider.go-limit", "provider.go-access"].includes(event.data.error.type)) {
        notify(sessionID, event.data.error.message, "error")
        if (inActive(sessionID)) {
          toast.show({
            title: "Session failed",
            message: event.data.error.message,
            variant: "error",
          })
        }
      }
      ended(sessionID)
    }),
  ]
  return () => dispose.reverse().forEach((cleanup) => cleanup())
}

function InlineBridge(props: {
  setup: InlineSetup
  targetRoute?: Accessor<InlineRoute | undefined>
  targetSelection?: Accessor<InlineSelection | undefined>
  onController?: (controller: InlineController | undefined) => void
  getPrompt?: () => RunPrompt | undefined
  replacePrompt?: (prompt: RunPrompt, cursor?: number) => void
  blocking?: Accessor<boolean>
  suspended?: Accessor<boolean>
  setSuspended?: (suspended: boolean) => void
}) {
  const setup = props.setup
  const dialog = useDialog()
  const route = useRoute()
  const data = useData()
  const local = useLocal()
  const location = useLocation()
  const client = useClient()
  const configState = useConfig()
  const toast = useToast()
  const attention = useAttention()
  const clipboard = useClipboard()
  const themes = useThemes()
  const editor = useEditorContext()
  const promptHistoryContext = useContext(PromptHistoryContext)
  const restorePrompt = usePromptRestore()
  const promptStash = usePromptStash()
  const keymap = Keymap.use()
  const paths = useTuiPaths()
  const renderer = useRenderer()
  onCleanup(registerInlineNotifications({ data, attention, toast, route }))

  const activeDirectory = () => {
    const id = route.data.type === "session" && route.data.sessionID !== "dummy" ? route.data.sessionID : undefined
    return (
      (id ? data.session.get(id)?.location.directory : undefined) ??
      location.ref?.directory ??
      data.location.default().directory
    )
  }
  const matchesDirectory = (directory: string | undefined) =>
    directory !== undefined && directory === activeDirectory()

  let executeControlCommand: (name: string) => Promise<boolean> = async () => false
  onCleanup(
    client.event.on("tui.command.execute", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      if (dialog.stack.length > 0 || props.blocking?.() === true) return
      const name = evt.data.command
      void executeControlCommand(name).then((handled) => {
        if (handled) return
        try {
          keymap.dispatch(name)
        } catch (error) {
          toast.show({ title: "Command unavailable", message: errorMessage(error), variant: "warning" })
        }
      })
    }),
  )
  onCleanup(
    client.event.on("tui.toast.show", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      toast.show({
        title: evt.data.title,
        message: evt.data.message,
        variant: evt.data.variant,
        duration: evt.data.duration,
      })
    }),
  )
  onCleanup(
    client.event.on("tui.session.select", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      void route.navigate({ type: "session", sessionID: evt.data.sessionID })
    }),
  )
  onCleanup(
    client.event.on("tui.prompt.append", (evt) => {
      if (!matchesDirectory(evt.location?.directory)) return
      if (dialog.stack.length > 0 || props.blocking?.() === true) return
      setup.onPromptInsert?.({ text: evt.data.text, append: true })
    }),
  )
  onCleanup(
    client.event.on("session.deleted", (evt) => {
      if (route.data.type !== "session" || route.data.sessionID !== evt.data.sessionID) return
      const title = data.session.get(evt.data.sessionID)?.title
      void route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: title ? `Session "${title}" was deleted` : "The current session was deleted",
      })
    }),
  )

  const goalContext = { client: client.api, data } as unknown as Plugin.Context
  const goal = createGoal(goalContext, () => {
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    return id && id !== "dummy" ? id : undefined
  })
  createEffect(() => {
    const current = goal()
    setup.onGoalStatus?.(
      current
        ? current.status === "paused"
          ? "goal paused"
          : current.status === "complete"
            ? "goal met"
            : "goal"
        : undefined,
    )
  })

  const initialRoute = routeFromContext(route.data) ?? { type: "home" as const, location: undefined }
  let reportedRouteKey = routeKey(initialRoute)
  let committedRoute: InlineRoute = initialRoute
  const [committedVersion, setCommittedVersion] = createSignal(0)
  let navigationToken = 0
  const commitRoute = (next: InlineRoute) => {
    committedRoute = next
    setCommittedVersion((value) => value + 1)
  }
  const committedSessionID = () => (committedRoute.type === "session" ? committedRoute.sessionID : undefined)

  createEffect(
    on(
      () => props.targetRoute?.(),
      (target) => {
        if (!target) return
        const current = routeFromContext(untrack(() => route.data)) ?? { type: "home" as const }
        if (routeKey(current) === routeKey(target)) return
        route.navigate(
          target.type === "session"
            ? { type: "session", sessionID: target.sessionID }
            : { type: "home", location: target.location },
        )
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    const next = routeFromContext(route.data)
    if (!next) return
    const key = routeKey(next)
    const target = untrack(() => props.targetRoute?.())
    if (target && key === routeKey(target)) {
      reportedRouteKey = key
      commitRoute(next)
      return
    }
    if (key === reportedRouteKey) return
    const token = ++navigationToken
    const restore = () => {
      if (token !== navigationToken) return
      const current = routeFromContext(untrack(() => route.data))
      if (!current || routeKey(current) !== key) return
      route.navigate(
        committedRoute.type === "session"
          ? { type: "session", sessionID: committedRoute.sessionID }
          : { type: "home", location: committedRoute.location },
      )
    }
    void Promise.resolve(setup.onNavigate(next)).then((accepted) => {
      if (token !== navigationToken) return
      if (accepted === false) {
        restore()
        return
      }
      reportedRouteKey = key
      commitRoute(next)
    }, restore)
  })

  // Selection sync. Local owns the model/agent/variant preference store; runtime owns the stream's
  // selected model. Bridge whichever side changed, ignoring echoes from our own update.
  let applyingSelection = false
  let lastSelectionKey = selectionKey(props.targetSelection?.())
  createEffect(() => {
    const localModel = local.model.current()
    const variant = local.model.variant.selected()
    const agent = local.agent.current()?.id
    const current: InlineSelection = {
      agent,
      model: localModel ? { providerID: localModel.providerID, modelID: localModel.modelID } : undefined,
      variant,
    }
    if (applyingSelection) return
    const key = selectionKey(current)
    if (key === lastSelectionKey) return
    lastSelectionKey = key
    setup.onSelection(current)
  })
  createEffect(() => {
    const target = props.targetSelection?.()
    if (!target) return
    const key = selectionKey(target)
    if (key === lastSelectionKey) return
    const model = local.model.current()
    const current: InlineSelection = {
      agent: local.agent.current()?.id,
      model: model ? { providerID: model.providerID, modelID: model.modelID } : undefined,
      variant: local.model.variant.selected(),
    }
    if (selectionKey(current) === key) {
      lastSelectionKey = key
      return
    }
    applyingSelection = true
    try {
      const agents = local.agent.list()
      if (target.agent && agents.some((item) => item.id === target.agent) && current.agent !== target.agent) {
        local.agent.set(target.agent)
      }
      if (target.model && local.model.available(target.model)) {
        const selected = local.model.current()
        if (
          !selected ||
          selected.providerID !== target.model.providerID ||
          selected.modelID !== target.model.modelID
        ) {
          local.model.set(target.model)
        }
      }
      if (target.variant !== undefined && local.model.variant.list().includes(target.variant)) {
        local.model.variant.set(target.variant)
      }
      lastSelectionKey = key
    } finally {
      queueMicrotask(() => {
        applyingSelection = false
      })
    }
  })

  // Load the location and active session into the TUI data store so dialogs and history share one cache.
  createEffect(() => {
    const status = client.connection.status()
    const id = route.data.type === "session" ? route.data.sessionID : undefined
    if (status !== "connected") return
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    void (async () => {
      await Promise.allSettled([data.project.sync(), data.location.sync()])
      if (cancelled || !id || id === "dummy") return
      await data.session.sync(id, { children: true }).catch(() => undefined)
      if (cancelled) return
      const family = data.session.family(id)
      await Promise.allSettled([
        data.session.message.sync(id),
        data.session.pending.sync(id),
        data.session.permission.sync(id),
        data.session.form.sync(id),
        data.job.sync(data.session.root(id)),
        ...family.flatMap((member) => [
          data.session.permission.sync(member),
          data.session.form.sync(member),
        ]),
      ])
    })()
  })

  // Follow the committed session's location and title as info arrives or updates.
  let lastTitle: string | undefined
  createEffect(() => {
    committedVersion()
    const id = committedSessionID()
    if (!id || id === "dummy") return
    const info = data.session.get(id)
    if (!info) return
    const locationInfo = info.location as { directory: string; workspaceID?: string }
    const ref = untrack(() => location.ref)
    if (ref?.directory !== locationInfo.directory || ref?.workspaceID !== locationInfo.workspaceID) {
      location.set(locationInfo)
    }
    if (info.title !== lastTitle) {
      lastTitle = info.title
      setup.onSessionTitle?.(info.title)
    }
  })

  createEffect(
    on(
      () => configState.revision(),
      () => {
        setup.onConfigChange?.(cloneConfigValue(untrack(() => configState.data)) as Config.Resolved)
      },
      { defer: true },
    ),
  )
  let lastConfigError: string | undefined
  createEffect(
    on(
      () => configState.error(),
      (error) => {
        if (!error) {
          lastConfigError = undefined
          return
        }
        if (error === lastConfigError) return
        lastConfigError = error
        toast.show({ title: "Configuration error", message: error, variant: "error" })
      },
      { defer: true },
    ),
  )
  createEffect(() => {
    setup.registerConfigUpdater?.((update) => configState.update(update))
  })
  createEffect(() => {
    setup.registerEditorContext?.(() => {
      if (configState.data.prompt?.editor === false) return
      const selection = editor.selection()
      if (!selection || editor.labelState() !== "pending") return
      const key = editorSelectionKey(selection)
      return { text: formatEditorContext(selection), sent: () => editor.markSelectionSent(key) }
    })
  })
  createEffect(() => {
    setup.onPromptHistory?.({
      entries: () => promptHistoryContext?.entries.map(promptInfoToRunPrompt) ?? [],
      append: (prompt) => {
        if (!promptHistoryContext) return
        void promptHistoryContext.append(runPromptToPromptInfo(prompt))
      },
    })
  })
  createEffect(() => {
    const enabled = configState.data.prompt?.editor !== false
    const selection = enabled ? editor.selection() : undefined
    const pending = selection ? editor.labelState() === "pending" : false
    setup.onEditorContextLabel?.(
      selection ? (pending ? "◆ " : "") + editorContextFileLabel(selection) : undefined,
    )
    setup.onEditorContextPending?.(pending)
  })
  const updateConfig = async (update: (draft: any) => void) => {
    try {
      await configState.update(update)
    } catch (error) {
      toast.show({ title: "Failed to save settings", message: errorMessage(error), variant: "error" })
    }
  }
  const restoredForRedo = new Map<string, { prompt: RunPrompt; revertMessageID?: string }>()
  const recordRestoredDraft = (sessionID: string, restored: RunPrompt, revertMessageID?: string) => {
    restoredForRedo.set(sessionID, { prompt: promptCopy(restored), revertMessageID })
  }
  let suspendedFocus: { focus?: () => void; blur?: () => void; isDestroyed?: boolean } | null = null
  createEffect(() => {
    const blocked = props.blocking?.() === true
    if (blocked && dialog.stack.length > 0 && !props.suspended?.()) {
      suspendedFocus =
        (renderer.currentFocusedRenderable as unknown as {
          focus?: () => void
          blur?: () => void
          isDestroyed?: boolean
        } | null) ?? null
      suspendedFocus?.blur?.()
      props.setSuspended?.(true)
      return
    }
    if (!blocked && props.suspended?.()) {
      props.setSuspended?.(false)
      if (suspendedFocus && !suspendedFocus.isDestroyed) suspendedFocus.focus?.()
      suspendedFocus = null
    }
  })

  createEffect(() => {
    setup.onOverlayChange?.(dialog.stack.length > 0)
  })

  let nav: InlineNavigation
  let activeSurface: string | undefined
  let directoryRequest = 0
  const canExit = () => {
    const prompt = props.getPrompt?.()
    return !prompt || (prompt.text.length === 0 && prompt.parts.length === 0)
  }
  const openSurface = (name: string, surfaceProps?: Record<string, unknown>): boolean => {
    const targetSession = committedSessionID()
    switch (name) {
      case "sessions":
      case "resume":
      case "continue":
        dialog.replace(() => <DialogSessionList />)
        return true
      case "open":
      case "projects":
      case "project":
        dialog.replace(() => <InlineOpenSurface />, undefined, { size: "large" })
        return true
      case "models":
      case "model":
        dialog.replace(() => <DialogModel />)
        return true
      case "agents":
      case "agent":
        dialog.replace(() => <DialogAgent />)
        return true
      case "variants":
      case "variant":
        if (local.model.variant.list().length === 0) {
          toast.show({
            title: "No variants available",
            message: "The current model does not support any variants.",
            variant: "info",
          })
          return true
        }
        dialog.replace(() => <DialogVariant />)
        return true
      case "connect":
      case "integration":
        dialog.replace(() => (
          <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
        ))
        return true
      case "usage":
        dialog.replace(() => <DialogUsage />)
        return true
      case "mcps":
        dialog.replace(() => <DialogMcp />)
        return true
      case "settings":
      case "config":
        dialog.replace(
          () => (
            <InlineSettingsSurface
              initialSetting={typeof surfaceProps?.setting === "string" ? surfaceProps.setting : undefined}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "themes":
        dialog.replace(() => <DialogThemeList />)
        return true
      case "skills":
        dialog.replace(() => (
          <DialogSkill
            location={location.ref}
            onSelect={(skill) => {
              setup.onPromptInsert?.({ skill })
            }}
          />
        ))
        return true
      case "rename":
        if (!targetSession) return false
        dialog.replace(() => (
          <DialogSessionRename
            sessionID={targetSession}
            currentTitle={data.session.get(targetSession)?.title}
          />
        ))
        return true
      case "fork":
        if (!targetSession) return false
        dialog.replace(() => <DialogFork sessionID={targetSession} />)
        return true
      case "timeline":
        if (!targetSession) return false
        dialog.replace(() => (
          <InlineTimelineSurface
            sessionID={targetSession}
            onClose={() => dialog.clear()}
            onSelect={(messageID) => {
              dialog.replace(
                () => (
                  <InlineHistorySurface
                    sessionID={targetSession}
                    nav={nav}
                    initialTarget={messageID}
                    onReplay={setup.onReplay}
                    onClose={() => dialog.clear()}
                  />
                ),
                undefined,
                { size: "full" },
              )
            }}
          />
        ))
        return true
      case "stash":
        dialog.replace(() => (
          <DialogStash
            onSelect={(entry) => {
              const restored = promptInfoToRunPrompt(entry.prompt)
              if (props.replacePrompt) props.replacePrompt(restored)
              else setup.onPromptInsert?.({ prompt: restored })
              dialog.clear()
            }}
          />
        ))
        return true
      case "status":
        dialog.replace(() => <DialogStatus />)
        return true
      case "pair":
      case "web":
        dialog.replace(() => <DialogPair />)
        return true
      case "debug":
        dialog.replace(() => <DialogDebug />)
        return true
      case "highlights":
        if (!setup.app.highlights?.length) return false
        dialog.replace(() => <DialogHighlights version={setup.app.version} items={setup.app.highlights ?? []} />)
        return true
      case "experiments":
        dialog.replace(() => <DialogExperiments />)
        return true
      case "help":
        dialog.replace(() => <DialogHelp />)
        return true
      case "worktrees":
      case "workspaces":
        dialog.replace(() => <InlineWorkspaceMove sessionID={targetSession} />, undefined, { size: "large" })
        return true
      case "btw": {
        if (!targetSession || targetSession === "dummy") {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        const question = typeof surfaceProps?.question === "string" ? surfaceProps.question.trim() : ""
        if (question) {
          dialog.replace(() => <InlineBtwAnswer sessionID={targetSession} question={question} />, undefined, { size: "large" })
          return true
        }
        dialog.replace(() => (
          <DialogPrompt
            title="/btw"
            placeholder="Ask anything"
            onConfirm={(value) => {
              const next = value.trim()
              if (!next) return dialog.clear()
              dialog.replace(
                () => <InlineBtwAnswer sessionID={targetSession} question={next} />,
                undefined,
                { size: "large" },
              )
            }}
            onCancel={() => dialog.clear()}
          />
        ))
        return true
      }
      case "export":
        if (!targetSession) return false
        dialog.replace(() => <InlineExport sessionID={targetSession} setup={setup} />)
        return true
      case "message":
        if (!targetSession || typeof surfaceProps?.messageID !== "string") return false
        dialog.replace(() => (
          <DialogMessage
            messageID={surfaceProps.messageID as string}
            sessionID={targetSession}
            onJump={(messageID) => {
              dialog.replace(
                () => (
                  <InlineHistorySurface
                    sessionID={targetSession}
                    nav={nav}
                    initialTarget={messageID}
                    onReplay={setup.onReplay}
                    onClose={() => dialog.clear()}
                  />
                ),
                undefined,
                { size: "full" },
              )
            }}
            onRevert={async ({ messageID, prompt }) => {
              const staged = await client.api.session.revert.stage({ sessionID: targetSession, messageID })
              const stillActive = route.data.type === "session" && route.data.sessionID === targetSession
              if (prompt) {
                const restored = promptInfoToRunPrompt(prompt)
                if (stillActive) {
                  if (props.replacePrompt) props.replacePrompt(restored)
                  else setup.onPromptInsert?.({ prompt: restored })
                } else {
                  setup.onSessionDraft?.(targetSession, restored)
                }
                recordRestoredDraft(targetSession, restored, staged?.messageID)
              }
              if (stillActive) setup.onReplay?.()
            }}
          />
        ))
        return true
      case "diff":
      case "diff.open":
        dialog.replace(
          () => (
            <InlineDiffSurface
              sessionID={targetSession}
              location={
                route.data.type === "session"
                  ? undefined
                  : route.data.type === "home"
                    ? (route.data.location ?? location.ref ?? data.location.default())
                    : (location.ref ?? data.location.default())
              }
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "full" },
        )
        return true
      case "history": {
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineHistorySurface
              sessionID={targetSession}
              nav={nav}
              initialTarget={typeof surfaceProps?.target === "string" ? surfaceProps.target : undefined}
              initialQuery={typeof surfaceProps?.query === "string" ? surfaceProps.query : undefined}
              initialOccurrence={
                typeof surfaceProps?.occurrence === "number" ? surfaceProps.occurrence : undefined
              }
              onReplay={setup.onReplay}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "full" },
        )
        return true
      }
      case "find": {
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineFindSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      }
      case "stats":
        dialog.replace(() => <InlineStatsSurface onClose={() => dialog.clear()} />, undefined, { size: "full" })
        return true
      case "plugins":
        dialog.replace(
          () => <InlinePluginsSurface location={location.ref} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "goal":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => <InlineGoalSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "medium" },
        )
        dialog.setFit(true)
        return true
      case "sidebar":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineSidebarSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "terminal":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineTerminalSurface
              sessionID={targetSession}
              initialPtyID={typeof surfaceProps?.ptyID === "string" ? surfaceProps.ptyID : undefined}
              createNew={surfaceProps?.create === true}
              onSelectList={() => {
                dialog.replace(
                  () => (
                    <InlineTerminalListSurface
                      sessionID={targetSession}
                      nav={nav}
                      onClose={() => dialog.clear()}
                    />
                  ),
                  undefined,
                  { size: "large" },
                )
                dialog.setFit(true)
                activeSurface = "terminal.list"
              }}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "full" },
        )
        return true
      case "terminal.list":
        if (!targetSession) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        dialog.replace(
          () => (
            <InlineTerminalListSurface
              sessionID={targetSession}
              nav={nav}
              onClose={() => dialog.clear()}
            />
          ),
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "shells":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineShellsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "scripts":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineScriptsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      case "subagents":
        if (!targetSession) return false
        dialog.replace(
          () => <InlineSubagentsSurface sessionID={targetSession} onClose={() => dialog.clear()} />,
          undefined,
          { size: "large" },
        )
        dialog.setFit(true)
        return true
      default:
        return false
    }
  }

  const canonicalSurface = (name: string) => {
    const id = lookupInlineCommand(name)?.id ?? lookupInlineCommandByID(name)?.id ?? name
    if (id === "session.sidebar.toggle") return "sidebar"
    if (id === "session.terminal" || id === "terminal.toggle" || id === "terminal.close") return "terminal"
    if (id === "terminal.select" || id === "terminal.list") return "terminal.list"
    return id
  }
  const open = (name: string, surfaceProps?: Record<string, unknown>): boolean => {
    const result = openSurface(name, surfaceProps)
    if (result) activeSurface = canonicalSurface(name)
    return result
  }
  createEffect(() => {
    if (dialog.stack.length === 0) activeSurface = undefined
  })

  const command = async (name: string, args: string): Promise<boolean> => {
    const requested = name.trim().toLowerCase()
    const trimmed = lookupInlineCommand(requested)?.id ?? lookupInlineCommandByID(requested)?.id ?? requested
    const argument = args.trim()
    const activeSessionID = () => {
      const id = committedSessionID()
      return id && id !== "dummy" ? id : undefined
    }
    const activeLocation = () => {
      const id = activeSessionID()
      return id ? data.session.get(id)?.location : location.ref
    }
    const insertPrompt = (info: PromptInfo) => {
      setup.onPromptInsert?.({ prompt: promptInfoToRunPrompt(info) })
    }
    const notifyError = (error: unknown, title?: string) => {
      toast.show({ title, message: errorMessage(error), variant: "error" })
    }
    switch (trimmed) {
      case "exit":
      case "quit":
      case "q":
      case "app.exit":
        if (!canExit()) return true
        setup.onExitRequest?.()
        return true
      case "prompt.submit":
        setup.onPromptSubmit?.()
        return true
      case "prompt.editor_context.clear":
        if (editor.selection()) {
          editor.clearSelection()
          toast.show({ message: "Editor context cleared", variant: "info" })
        } else {
          toast.show({ message: "No editor context selection", variant: "info" })
        }
        return true
      case "session.parent": {
        const id = activeSessionID()
        if (!id) return true
        const parentID = data.session.get(id)?.parentID
        if (!parentID) {
          toast.show({ message: "No parent session", variant: "info" })
          return true
        }
        route.navigate({ type: "session", sessionID: parentID })
        return true
      }
      case "sessions":
      case "resume":
      case "continue":
      case "session.list":
        return open("sessions")
      case "new":
      case "clear":
      case "session.new":
      case "session.clear": {
        const current = activeLocation()
        const target = newSessionLocation(
          configState.data.session.new_location,
          data.location.default().directory,
          current,
          location.error?.location,
        )
        dialog.clear()
        if (route.data.type === "home") {
          await setup.onNavigate({ type: "home", location: target })
        } else {
          route.navigate({ type: "home", location: target })
        }
        return true
      }
      case "open":
      case "projects":
      case "project":
      case "open.menu":
        return open("open")
      case "model":
      case "models":
      case "model.list":
        return open("models")
      case "model.cycle_recent":
        local.model.cycle(1)
        return true
      case "model.cycle_recent_reverse":
        local.model.cycle(-1)
        return true
      case "model.cycle_favorite":
        local.model.cycleFavorite(1)
        return true
      case "model.cycle_favorite_reverse":
        local.model.cycleFavorite(-1)
        return true
      case "agent":
      case "agents":
      case "agent.list":
        return open("agents")
      case "agent.cycle":
        local.agent.move(1)
        return true
      case "agent.cycle.reverse":
        local.agent.move(-1)
        return true
      case "variant":
      case "variants":
      case "thinking":
      case "effort":
      case "variant.list":
        return open("variants")
      case "variant.cycle":
        local.model.variant.cycle()
        return true
      case "connect":
      case "login":
      case "auth":
      case "provider.connect":
        return open("connect")
      case "usage":
      case "usage.show":
        return open("usage")
      case "mcps":
      case "mcp.list":
        return open("mcps")
      case "settings":
      case "opencode.settings":
        return open("settings")
      case "themes":
      case "theme.switch":
        return open("themes")
      case "theme.switch_mode": {
        const next = themes.mode() === "dark" ? "light" : "dark"
        if (themes.supports(next)) themes.setMode(next)
        return true
      }
      case "theme.mode.lock":
        if (themes.locked()) themes.unlock()
        else themes.lock()
        return true
      case "skills":
      case "prompt.skills":
        return open("skills")
      case "rename":
      case "session.rename": {
        const id = activeSessionID()
        if (!id) return true
        if (argument) {
          try {
            await client.api.session.update({ sessionID: id, title: argument })
            toast.show({ message: "Session renamed", variant: "success" })
          } catch (error) {
            notifyError(error, "Failed to rename session")
          }
          return true
        }
        return open("rename")
      }
      case "fork":
      case "session.fork":
        return open("fork")
      case "timeline":
      case "session.timeline":
        return open("timeline")
      case "export":
      case "session.export":
        return open("export")
      case "stash":
      case "prompt.stash.list":
        return open("stash")
      case "prompt.stash": {
        const prompt = props.getPrompt?.()
        if (!prompt || (!prompt.text.trim() && prompt.parts.length === 0)) {
          toast.show({ message: "Nothing to stash", variant: "info" })
          return true
        }
        if (
          prompt.parts.some(
            (part) => part.type === "file" && /^data:(?:image|video)\//i.test(part.url),
          )
        ) {
          toast.show({
            message: "Inline images and videos cannot be stashed; remove the attachment first",
            variant: "warning",
          })
          return true
        }
        const stored = runPromptToPromptInfo(prompt)
        const restorable =
          stored.text.trim().length > 0 ||
          (stored.files?.length ?? 0) > 0 ||
          (stored.agents?.length ?? 0) > 0 ||
          (stored.skills?.length ?? 0) > 0 ||
          (stored.pasted?.length ?? 0) > 0
        if (!restorable) {
          toast.show({ message: "This draft has nothing that can be stashed", variant: "warning" })
          return true
        }
        const sessionAtStash = activeSessionID()
        try {
          await promptStash.push({ prompt: stored })
          const current = props.getPrompt?.()
          if (activeSessionID() !== sessionAtStash || !current || !promptSame(current, prompt)) return true
          if (props.replacePrompt) props.replacePrompt({ text: "", parts: [] })
          else setup.onPromptClear?.()
        } catch (error) {
          notifyError(error, "Failed to stash prompt")
        }
        return true
      }
      case "prompt.stash.pop": {
        const entry = promptStash.pop()
        if (!entry) {
          toast.show({ message: "No stashed prompts", variant: "info" })
          return true
        }
        const restored = promptInfoToRunPrompt(entry.prompt)
        if (props.replacePrompt) props.replacePrompt(restored)
        else setup.onPromptInsert?.({ prompt: restored })
        return true
      }
      case "status":
      case "opencode.status":
        return open("status")
      case "pair":
      case "web":
      case "server.pair":
        return open("pair")
      case "debug":
      case "opencode.debug":
        return open("debug")
      case "highlights":
      case "opencode.highlights":
        return open("highlights")
      case "experiments":
        return open("experiments")
      case "help":
      case "help.show":
        return open("help")
      case "worktrees":
      case "session.move":
        return open("worktrees")
      case "cd":
      case "session.cd": {
        if (!argument) return open("worktrees")
        const id = activeSessionID()
        const previous = id ? data.session.get(id)?.location : undefined
        const token = ++directoryRequest
        const base =
          activeLocation()?.directory ?? location.ref?.directory ?? data.location.default().directory
        const expanded =
          argument === "~" ? paths.home : argument.startsWith("~/") ? path.join(paths.home, argument.slice(2)) : argument
        const directory = path.resolve(base, expanded)
        const stillOrigin = () => {
          if (directoryRequest !== token || activeSessionID() !== id) return false
          if (!id && route.data.type !== "home") return false
          return true
        }
        try {
          if (id) {
            await client.api.session.move({ sessionID: id, directory })
            let refreshError: unknown
            try {
              await data.session.sync(id)
            } catch (cause) {
              refreshError = cause
            }
            if (!stillOrigin()) return true
            const moved = data.session.get(id)?.location
            const confirmed =
              moved &&
              (refreshError === undefined || !previous || locationKey(moved) !== locationKey(previous))
                ? moved
                : undefined
            if (!confirmed) {
              toast.show({
                title: "Directory change incomplete",
                message: refreshError
                  ? "The session move succeeded, but the new location could not be loaded: " + errorMessage(refreshError)
                  : "The session move succeeded, but the new location could not be loaded.",
                variant: "error",
              })
              return true
            }
            location.set(confirmed)
            setup.onSessionLocation?.(confirmed)
            toast.show({ message: "Changed directory to " + (confirmed.directory ?? directory), variant: "success" })
          } else {
            const next = await client.api.location.get({ location: { directory } })
            if (!stillOrigin()) return true
            const target = { directory: next.directory }
            location.set(target)
            route.navigate({ type: "home", location: target })
          }
        } catch (error) {
          if (stillOrigin()) notifyError(error, "Failed to change directory")
        }
        return true
      }
      case "btw":
      case "session.aside":
        return open("btw", { question: argument })
      case "copy":
      case "messages.copy": {
        const id = activeSessionID()
        if (!id) return true
        const messages = data.session.message.list(id)
        const revertID = data.session.get(id)?.revert?.messageID
        const visible = revertID
          ? messages.slice(0, Math.max(0, messages.findIndex((message) => message.id === revertID)))
          : messages
        const last = visible.findLast(
          (message) =>
            message.type === "assistant" ||
            (message.type === "compaction" && message.status === "completed" && message.summary.trim() !== ""),
        )
        const text =
          last?.type === "assistant"
            ? last.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n")
                .trim()
            : last?.type === "compaction" && last.status === "completed"
              ? last.summary.trim()
              : ""
        if (!text) {
          toast.show({ message: "No assistant messages found", variant: "error" })
          return true
        }
        try {
          await clipboard.write(text)
          toast.show({ message: "Message copied to clipboard!", variant: "success" })
        } catch {
          toast.show({ message: "Failed to copy to clipboard", variant: "error" })
        }
        return true
      }
      case "session.copy.id": {
        const id = activeSessionID()
        if (!id) return true
        try {
          await clipboard.write(id)
          toast.show({ message: "Session ID copied to clipboard!", variant: "success" })
        } catch (error) {
          notifyError(error, "Failed to copy session ID")
        }
        return true
      }
      case "history":
      case "session.history":
        return open("history")
      case "find":
      case "session.find": {
        if (configState.data.experimental?.["session-find"] !== true) {
          toast.show({ message: "Session find is disabled. Enable experimental[\"session-find\"] first.", variant: "warning" })
          return true
        }
        return open("find")
      }
      case "stats":
      case "opencode.stats":
        return open("stats")
      case "plugins":
      case "opencode.plugins":
        return open("plugins")
      case "goal": {
        const id = activeSessionID()
        if (!id) {
          toast.show({ message: "Open a session first", variant: "warning" })
          return true
        }
        if (!argument) return open("goal")
        try {
          await client.api.session.command({ sessionID: id, name: "goal", text: argument })
        } catch (error) {
          notifyError(error, "Failed to update the goal")
        }
        return true
      }
      case "sidebar":
      case "session.sidebar.toggle":
        if (activeSurface === "sidebar") {
          dialog.clear()
          return true
        }
        return open("sidebar")
      case "terminal":
      case "session.terminal":
        return open("terminal", { create: true })
      case "terminal.toggle":
        if (activeSurface === "terminal") {
          dialog.clear()
          return true
        }
        return open("terminal")
      case "terminal.select":
      case "terminal.list":
        return open("terminal.list")
      case "terminal.close":
        if (activeSurface === "terminal") dialog.clear()
        return true
      case "shells":
      case "session.shells":
        return open("shells")
      case "scripts":
      case "session.scripts":
        return open("scripts")
      case "subagents":
      case "session.subagents":
        return open("subagents")
      case "session.child.first":
      case "session.child.next":
      case "session.child.previous": {
        const id = activeSessionID()
        if (!id) return true
        const current = data.session.get(id)
        const parentID = current?.parentID ?? id
        const children = data.session
          .list()
          .filter((session) => session.parentID === parentID)
          .toSorted((a, b) => a.time.created - b.time.created)
        if (children.length === 0) toast.show({ message: "No subagents for this session", variant: "info" })
        else {
          const index = current?.parentID ? children.findIndex((session) => session.id === id) : -1
          const target =
            trimmed === "session.child.first"
              ? children[0]!
              : trimmed === "session.child.previous"
                ? children[index < 0 ? children.length - 1 : (index - 1 + children.length) % children.length]!
                : children[(index + 1) % children.length]!
          route.navigate({ type: "session", sessionID: target.id })
        }
        return true
      }
      case "diff":
      case "diff.open":
        return open("diff")
      case "session.copy": {
        const id = activeSessionID()
        if (!id) return true
        try {
          const transcript = await client.api.experimental.session.export({ sessionID: id })
          const content = formatSessionTranscript(transcript.info, transcript.messages, true)
          await clipboard.write(content)
          toast.show({ message: "Session transcript copied to clipboard!", variant: "success" })
        } catch (error) {
          notifyError(error, "Failed to copy session transcript")
        }
        return true
      }
      case "undo":
      case "session.undo": {
        const id = activeSessionID()
        if (!id) return true
        const messages = data.session.message.list(id)
        const revertID = data.session.get(id)?.revert?.messageID
        const visible = revertID
          ? messages.slice(0, Math.max(0, messages.findIndex((message) => message.id === revertID)))
          : messages
        const message = visible.findLast(
          (item): item is Extract<typeof item, { type: "user" }> => item.type === "user" && item.text.trim().length > 0,
        )
        if (!message) {
          toast.show({ message: "Nothing to undo", variant: "error" })
          return true
        }
        try {
          const restored = await restorePrompt(message)
          const restoredRun = promptInfoToRunPrompt(restored)
          const applyRestored = () => {
            if (activeSessionID() === id) insertPrompt(restored)
            else setup.onSessionDraft?.(id, restoredRun)
          }
          const pending = data.session.pending
            .list(id)
            .some((item) => item.type === "user" && item.id === message.id)
          if (pending) {
            let cancelled = false
            try {
              await client.api.session.inbox.cancel({ sessionID: id, inboxID: message.id })
              cancelled = true
            } catch (error) {
              await data.session.sync(id).catch(() => undefined)
              await data.session.message.sync(id).catch(() => undefined)
              const delivered = data.session.message.list(id).some((item) => item.id === message.id)
              if (!delivered) {
                notifyError(error, "Failed to cancel queued prompt")
                return true
              }
            }
            if (cancelled) {
              applyRestored()
              if (activeSessionID() === id) setup.onReplay?.()
              return true
            }
          }
          await client.api.session.interrupt({ sessionID: id })
          await (client.api.experimental.session as { wait?: (input: { sessionID: string }) => Promise<unknown> }).wait?.(
            { sessionID: id },
          )
          const staged = await client.api.session.revert.stage({ sessionID: id, messageID: message.id })
          recordRestoredDraft(id, restoredRun, staged?.messageID)
          applyRestored()
          if (activeSessionID() === id) setup.onReplay?.()
          toast.show({ message: "Reverted to previous message", variant: "info" })
        } catch (error) {
          notifyError(error, "Failed to undo")
        }
        return true
      }
      case "redo":
      case "session.redo": {
        const id = activeSessionID()
        if (!id) return true
        try {
          const marker = restoredForRedo.get(id)
          await data.session.sync(id).catch(() => undefined)
          const currentRevert = data.session.get(id)?.revert?.messageID
          await client.api.session.revert.clear({ sessionID: id })
          if (marker) {
            restoredForRedo.delete(id)
            const matched = !!marker.revertMessageID && currentRevert === marker.revertMessageID
            const current = props.getPrompt?.()
            if (matched && activeSessionID() === id && current && promptSame(current, marker.prompt)) {
              if (props.replacePrompt) props.replacePrompt({ text: "", parts: [] })
              else setup.onPromptClear?.()
            }
          }
          await data.session.sync(id).catch(() => undefined)
          await data.session.message.sync(id).catch(() => undefined)
          setup.onReplay?.()
        } catch (error) {
          notifyError(error, "Failed to redo")
        }
        return true
      }
      case "compact":
      case "session.compact": {
        const id = activeSessionID()
        if (!id) return true
        const model = local.model.current()
        void client.api.session
          .compact({
            sessionID: id,
            ...(model
              ? {
                  model: {
                    providerID: model.providerID,
                    id: model.modelID,
                    variant: local.model.variant.current(),
                  },
                }
              : {}),
          })
          .catch((error: unknown) => notifyError(error, "Failed to compact session"))
        return true
      }
      case "background":
      case "session.background": {
        const id = activeSessionID()
        if (!id) return true
        try {
          await (client.api.session as unknown as { background: (input: { sessionID: string }) => Promise<unknown> }).background(
            { sessionID: id },
          )
          toast.show({ message: "Backgrounded blocking tools", variant: "success" })
        } catch (error) {
          notifyError(error, "Failed to background blocking tools")
        }
        return true
      }
      case "interrupt":
      case "session.interrupt": {
        const id = activeSessionID()
        if (!id) return true
        void client.api.session.interrupt({ sessionID: id }).catch(() => undefined)
        return true
      }
      case "reload":
      case "location.reload": {
        dialog.clear()
        toast.show({ variant: "info", message: "Reloading configuration…", duration: 30000 })
        await client.api.location
          .reload()
          .then(async () => {
            await configState.reload()
            await Promise.allSettled([data.project.sync(), data.location.sync()])
            toast.show({ variant: "success", message: "Configuration reloaded" })
          })
          .catch(toast.error)
        return true
      }
      case "restart":
      case "service.restart": {
        const restart = client.restart
        if (!restart) {
          toast.show({ message: "Service restart is unavailable for this server", variant: "warning" })
          return true
        }
        dialog.clear()
        toast.show({ variant: "info", message: "Restarting service…", duration: 30000 })
        await restart()
          .then(() => toast.show({ variant: "success", message: "Service restarted" }))
          .catch(toast.error)
        return true
      }
      case "session.toggle.thinking": {
        await updateConfig((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          draft.mini.thinking = (draft.mini.thinking ?? "show") === "show" ? "hide" : "show"
        })
        return true
      }
      case "session.toggle.exploration_grouping": {
        await updateConfig((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          draft.mini.grouping = (draft.mini.grouping ?? "auto") === "none" ? "auto" : "none"
        })
        return true
      }
      case "session.verbosity.cycle": {
        await updateConfig((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          const change = verbosityChange(resolveMiniSettings(draft as any), 1)
          if (change && change.key === "verbosity") Object.assign(draft.mini, verbosityPreset(change.value))
        })
        return true
      }
      case "app.toggle.animations": {
        await updateConfig((draft) => {
          draft.animations = !(draft as any).animations
        })
        return true
      }
      case "terminal.title.toggle": {
        await updateConfig((draft) => {
          draft.terminal = { ...draft.terminal, title: draft.terminal?.title === false ? true : false }
        })
        return true
      }
      case "app.toggle.diffwrap": {
        await updateConfig((draft) => {
          draft.diffs = { ...draft.diffs, wrap: draft.diffs?.wrap === "word" ? "none" : "word" }
        })
        return true
      }
      case "app.toggle.paste_summary": {
        await updateConfig((draft) => {
          draft.prompt = { ...draft.prompt, paste: draft.prompt?.paste === "full" ? "compact" : "full" }
        })
        return true
      }
      case "app.toggle.file_context": {
        await updateConfig((draft) => {
          draft.prompt = { ...draft.prompt, editor: !(draft.prompt?.editor ?? true) }
        })
        return true
      }
      default: {
        const slot = /^session\.quick_switch\.([1-9])$/.exec(trimmed)
        if (slot) {
          local.session.quickSwitch(Number(slot[1]))
          return true
        }
        return false
      }
    }
  }

  executeControlCommand = (name) => command(name, "")
  nav = {
    open: (name, props) => open(name, props),
    command: (name, args) => command(name, args),
  }

  const skipInlineCommands = new Set([
    "prompt.clear",
    "session.interrupt",
    "prompt.queue",
    "variant.cycle",
    "command.palette.show",
    "app.clear",
    "session.queued_prompts",
    "session.child.first",
    "prompt.editor",
  ])
  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => dialog.stack.length === 0,
    commands: [
      ...INLINE_COMMANDS.filter((item) => !skipInlineCommands.has(item.id)).map((item) => ({
        id: item.id,
        title: item.description,
        group: "Inline",
        ...(item.palette === false ? {} : { palette: true as const }),
        enabled: () => item.id !== "session.find" || configState.data.experimental?.["session-find"] === true,
        run: () => {
          if (item.id === "app.exit" && !canExit()) return
          if (item.promptAction === "editor") {
            keymap.dispatch("prompt.editor")
            return
          }
          void Promise.resolve(command(item.id, "")).then((handled) => {
            if (!handled) toast.show({ title: "Command unavailable", message: `/${item.name}`, variant: "warning" })
          })
        },
      })),
      {
        id: "prompt.stash",
        title: "Stash prompt",
        group: "Prompt",
        palette: true as const,
        enabled: () => Boolean(props.getPrompt?.()?.text.trim()),
        run: () => void command("prompt.stash", ""),
      },
      {
        id: "prompt.stash.pop",
        title: "Stash pop",
        group: "Prompt",
        palette: true as const,
        enabled: () => promptStash.list().length > 0,
        run: () => void command("prompt.stash.pop", ""),
      },
      {
        id: "terminal.suspend",
        title: "Suspend terminal",
        group: "System",
        enabled: () => process.platform !== "win32",
        run: async () => {
          await renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
    ],
  }))

  const controller: InlineController = {
    open,
    async resolveSession(query: string) {
      const trimmed = query.trim()
      if (!trimmed) return
      const id = parseSessionID(trimmed) ?? (data.session.get(trimmed) ? trimmed : undefined)
      if (!id) return
      let session = data.session.get(id)
      if (!session) {
        const remote = await client.api.session.get({ sessionID: id }).catch(() => undefined)
        if (!remote || remote.id !== id) return
        await data.session.sync(id).catch(() => undefined)
        session = data.session.get(id) ?? remote
      }
      const locationInfo = session.location
      const project = data.project.get(session.projectID)
      const name = project?.name || path.basename(locationInfo.directory)
      return {
        id: session.id,
        title: session.title || session.id,
        directory: locationInfo.directory,
        ...(name ? { project: name } : {}),
        archived: session.time.archived !== undefined,
      }
    },
    openSession(sessionID: string) {
      route.navigate({ type: "session", sessionID })
    },
    close() {
      dialog.clear()
    },
    command,
    dispatch(id, input) {
      keymap.dispatch(id, input)
    },
    notify(input: InlineToast) {
      toast.show({
        title: input.title,
        message: input.message,
        variant: input.variant ?? "info",
        duration: input.duration,
      })
    },
    async attention(input) {
      await attention.notify({
        title: input.title,
        message: input.message,
        notification: input.notification === false ? false : { when: "blurred" },
        ...(input.sound ? { sound: { name: input.sound, when: "always" } } : {}),
      })
    },
    appendPrompt(prompt) {
      if (prompt.skill) setup.onPromptInsert?.({ skill: prompt.skill })
      else if (prompt.text !== undefined)
        setup.onPromptInsert?.({ text: prompt.text, mode: prompt.mode, append: prompt.append })
    },
    clearPrompt() {
      setup.onPromptClear?.()
    },
    setRoute(next) {
      route.navigate(
        next.type === "session"
          ? { type: "session", sessionID: next.sessionID }
          : { type: "home", location: next.location },
      )
    },
    setSelection(selection) {
      if (selection.agent) local.agent.set(selection.agent)
      if (selection.model && local.model.available(selection.model)) local.model.set(selection.model)
      if (selection.variant !== undefined) local.model.variant.set(selection.variant)
    },
    getConfig() {
      return configState.data
    },
  }

  props.onController?.(controller)
  onCleanup(() => props.onController?.(undefined))

  return null
}
