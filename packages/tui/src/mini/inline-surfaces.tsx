/** @jsxImportSource @opentui/solid */
import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import type { JobInfo, LocationRef, PluginInfo, SessionInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { useClient } from "../context/client"
import { useData, locationKey } from "../context/data"
import { useRoute } from "../context/route"
import { useConfig } from "../config"
import { useTheme } from "../context/theme"
import { useStorage } from "../context/storage"
import { Keymap } from "../context/keymap"
import { useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { DialogOpen } from "../component/dialog-open"
import { useToast } from "../ui/toast"
import { useInteractivity } from "../context/interactivity"
import { DialogShellOutput } from "../component/dialog-shell-output"
import { DialogErrorDetails } from "../component/dialog-error-details"
import { TodoItem } from "../component/todo-item"
import { StatsPoster } from "./inline-stats"
import { useUsageLimits, limitLabel } from "../component/usage"
import { useLocal } from "../context/local"
import { usageLevel } from "../util/usage-limits"
import { contextUsage, ownedJobs, scriptLabel, sessionFamily } from "../util/session"
import { sessionTodos } from "../util/todo"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { errorMessage } from "../util/error"
import { hasConnectedProvider } from "../util/connected-provider"
import { useSessionTerminals } from "../context/session-terminals"
import { TerminalPane } from "../component/terminal-pane"
import { GoalDialog, createGoal } from "../feature-plugins/prompt/goal"
import { abbreviateHome } from "../util/path-format"

export type InlineNavigation = {
  open(name: string, props?: Record<string, unknown>): boolean
  command(name: string, args: string): boolean | Promise<boolean>
}

function pluginDialog(context: { clear: () => void }) {
  return new Proxy(
    { clear: context.clear },
    {
      get(target, key) {
        if (key in target) return target[key as keyof typeof target]
        return () => undefined
      },
    },
  )
}

export function InlineOpenSurface() {
  const [sessions, setSessions] = createSignal<SessionInfo[]>([])
  return <DialogOpen sessions={sessions()} onLoad={(list) => setSessions(list)} />
}

// ---------------------------------------------------------------------------
// Sidebar overlay
// ---------------------------------------------------------------------------

export function InlineSidebarSurface(props: {
  sessionID?: string
  nav: InlineNavigation
  onClose: () => void
}) {
  const data = useData()
  const theme = useTheme()
  const dialog = useDialog()
  const dimensions = useTerminalDimensions()
  const shortcuts = Keymap.useShortcuts()
  const limit = useUsageLimits()
  const local = useLocal()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [todoOpen, setTodoOpen] = createSignal(true)
  const [dismissed, updateDismissed] = useStorage().store("sidebar-onboarding", { initial: { dismissed: false } })

  const session = createMemo(() => (props.sessionID ? data.session.get(props.sessionID) : undefined))
  const messages = createMemo(() => (props.sessionID ? data.session.message.list(props.sessionID) : []))
  const context = createMemo(() =>
    contextUsage(messages(), data.location.model.list(session()?.location), session()?.revert?.messageID),
  )
  const cost = createMemo(() => (props.sessionID ? data.session.cost(props.sessionID) : 0))
  const todos = createMemo(() =>
    sessionTodos(messages(), session()?.revert?.messageID),
  )
  const remainingTodos = createMemo(
    () => todos().filter((item) => item.status === "pending" || item.status === "in_progress").length,
  )
  const mcp = createMemo(() => data.location.mcp.server.list(session()?.location) ?? [])
  const mcpConnected = createMemo(() => mcp().filter((item) => item.status.status === "connected").length)
  const mcpFailed = createMemo(
    () => mcp().filter((item) => item.status.status === "failed" || item.status.status === "needs_auth").length,
  )
  const providers = createMemo(() => data.location.provider.list(session()?.location))
  const integrations = createMemo(() => data.location.integration.list(session()?.location))
  const models = createMemo(() => data.location.model.list(session()?.location))
  const showOnboarding = createMemo(() => {
    if (dimensions().height < 18) return false
    if (dismissed.dismissed) return false
    const i = integrations()
    const p = providers()
    const m = models()
    if (!i || !p || !m) return false
    return !hasConnectedProvider({ integrations: i, providers: p, models: m })
  })
  const selectedLimit = createMemo(() => {
    const selected = local.model.current()
    const model = limit
      .models()
      .find((item) => item.providerID === selected?.providerID && item.id === selected?.modelID)
    if (!model) return
    const usage = limit.usage(model)
    if (!usage) return
    return { label: limitLabel(usage, model), usage, left: usage.left, level: usageLevel(usage, model) }
  })
  const location = createMemo(() => session()?.location ?? data.location.default())
  const directory = createMemo(() => {
    const loc = location()
    if (!loc) return undefined
    const label = abbreviateHome(loc.directory, "")
    return data.location.vcs.info(loc)?.branch.current
      ? `${label}:${data.location.vcs.info(loc)!.branch.current}`
      : label
  })

  onMount(() => {
    if (!props.sessionID) return
    void data.shell.sync(location()).catch(() => undefined)
    void data.job.sync(data.session.root(props.sessionID)).catch(() => undefined)
    limit.load()
  })

  const close = () => props.onClose()
  const openAndClose = (name: string) => {
    dialog.clear()
    props.nav.open(name)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 2,
    commands: [
      { bind: "escape,q", title: "Close sidebar", group: "Sidebar", run: close },
      { id: "session.sidebar.toggle", title: "Close sidebar", group: "Sidebar", run: close },
      { bind: "t", title: "Toggle todo list", group: "Sidebar", run: () => setTodoOpen((v) => !v) },
      { bind: "m", title: "Open MCP servers", group: "Sidebar", run: () => openAndClose("mcps") },
      { bind: "u", title: "Open usage limits", group: "Sidebar", run: () => openAndClose("usage") },
      { bind: "w", title: "Manage workspaces", group: "Sidebar", run: () => openAndClose("worktrees") },
      { bind: "c", title: "Connect a provider", group: "Sidebar", run: () => openAndClose("connect") },
      {
        bind: "d",
        title: "Dismiss getting started",
        group: "Sidebar",
        run: () => void updateDismissed((draft) => void (draft.dismissed = true)).catch(() => undefined),
      },
      ...["up", "k"].map((bind) => ({ bind, title: "Scroll up", group: "Sidebar", run: () => scroll()?.scrollBy(-1) })),
      ...["down", "j"].map((bind) => ({ bind, title: "Scroll down", group: "Sidebar", run: () => scroll()?.scrollBy(1) })),
      { bind: "pageup", title: "Page up", group: "Sidebar", run: () => scroll()?.scrollBy(-10) },
      { bind: "pagedown", title: "Page down", group: "Sidebar", run: () => scroll()?.scrollBy(10) },
      { bind: "home", title: "Top", group: "Sidebar", run: () => scroll()?.scrollTo(0) },
      { bind: "end", title: "Bottom", group: "Sidebar", run: () => scroll()?.scrollTo(Infinity) },
    ],
  }))

  return (
    <box width="100%" flexDirection="column" gap={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
          {session() ? withTimestampedFallback(session()!) : "Session sidebar"}
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {session() ? data.session.status(session()!.id) : ""}
        </text>
      </box>
      <scrollbox
        ref={setScroll}
        flexGrow={1}
        maxHeight={Math.max(4, dimensions().height - 8)}
        scrollbarOptions={{ visible: false }}
      >
        <box gap={1} paddingRight={1}>
          <Show when={context() || cost() > 0}>
            <box>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Context</text>
              <Show when={context()}>
                {(value) => (
                  <>
                    <text fg={theme.text.muted}>{value().tokens.toLocaleString()} tokens</text>
                    <Show when={value().percent !== undefined}>
                      <text fg={theme.text.muted}>{value().percent}% used</text>
                    </Show>
                  </>
                )}
              </Show>
              <Show when={cost() > 0}>
                <text fg={theme.text.muted}>{new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cost())} spent</text>
              </Show>
            </box>
          </Show>
          <Show when={todos().length > 0}>
            <box>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                {todoOpen() ? "▼" : "▶"} Todo <span style={{ fg: theme.text.muted }}>({remainingTodos()} remaining · t toggle)</span>
              </text>
              <Show when={todoOpen()}>
                <For each={todos()}>{(item) => <TodoItem theme={theme} todo={item} />}</For>
              </Show>
            </box>
          </Show>
          <Show when={mcp().length > 0}>
            <box>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                MCP <span style={{ fg: theme.text.muted }}>({mcpConnected()} connected{mcpFailed() > 0 ? `, ${mcpFailed()} error${mcpFailed() > 1 ? "s" : ""}` : ""} · m open)</span>
              </text>
              <For each={mcp()}>
                {(item) => (
                  <box flexDirection="row" gap={1}>
                    <text fg={item.status.status === "connected" ? theme.text.feedback.success.base : item.status.status === "failed" ? theme.text.feedback.error.base : theme.text.feedback.warning.base}>
                      •
                    </text>
                    <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1}>{item.name}</text>
                    <text fg={theme.text.muted} wrapMode="none">{item.status.status}</text>
                  </box>
                )}
              </For>
            </box>
          </Show>
          <Show when={selectedLimit()?.label}>
            <box>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Limit</text>
              <text fg={selectedLimit()!.label!.danger ? theme.text.feedback.error.base : theme.text.muted}>
                {selectedLimit()!.label!.text} · u open
              </text>
            </box>
          </Show>
          <Show when={showOnboarding()}>
            <box gap={1}>
              <box flexDirection="row" justifyContent="space-between">
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Getting started</text>
                <text fg={theme.text.muted}>✕</text>
              </box>
              <text fg={theme.text.muted}>Connect a provider to use a local or hosted model.</text>
              <text fg={theme.text.base}>Connect provider (c) · dismiss (d)</text>
            </box>
          </Show>
          <Show when={directory()}>
            <box>
              <text fg={theme.text.base} attributes={TextAttributes.BOLD}>Workspace</text>
              <text fg={theme.text.muted} wrapMode="none" truncate>{directory()}</text>
              <text fg={theme.text.muted}>{shortcuts.list("pane.focus.left")[0] ?? ""} {session()?.id?.slice(0, 12) ?? ""} · w move</text>
            </box>
          </Show>
          <box>
            <text fg={theme.text.muted}>Version {useTuiVersion()}</text>
          </box>
        </box>
      </scrollbox>
      <box flexDirection="row" gap={2} flexShrink={0}>
        <text fg={theme.text.muted} wrapMode="none">esc close</text>
        <text fg={theme.text.muted} wrapMode="none">m MCP</text>
        <text fg={theme.text.muted} wrapMode="none">u usage</text>
        <text fg={theme.text.muted} wrapMode="none">w move</text>
      </box>
    </box>
  )
}

function useTuiVersion() {
  const config = useConfig()
  return (config as unknown as { version?: string }).version ?? "ocgnull"
}

// ---------------------------------------------------------------------------
// Terminal overlay + terminal list
// ---------------------------------------------------------------------------

export function InlineTerminalSurface(props: {
  sessionID: string
  initialPtyID?: string
  createNew?: boolean
  onSelectList?: () => void
  onClose: () => void
}) {
  const terminals = useSessionTerminals()
  const theme = useTheme()
  const toast = useToast()
  const shortcuts = Keymap.useShortcuts()
  const keymap = Keymap.use()
  const interactive = useInteractivity()
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string>()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const entries = () => terminals.get(props.sessionID).terminals
  const selectedID = () => {
    const list = entries()
    const stored = terminals.get(props.sessionID).selectedTerminalID
    if (stored && list.some((item) => item.id === stored)) return stored
    if (props.initialPtyID && list.some((item) => item.id === props.initialPtyID)) return props.initialPtyID
    return list.at(-1)?.id
  }
  const current = () => entries().find((item) => item.id === selectedID())
  const fail = (cause: unknown) => {
    const message = errorMessage(cause)
    setError(message)
    toast.show({ variant: "error", message })
  }

  onMount(() => {
    void (async () => {
      try {
        await terminals.checked()
        if (disposed) return
        if (!terminals.available()) {
          setError("Persistent terminals are unavailable on this server.")
          return
        }
        await terminals.refresh(props.sessionID)
        if (disposed) return
        const list = entries()
        if (props.initialPtyID && list.some((item) => item.id === props.initialPtyID)) {
          await terminals.selectTerminal(props.sessionID, props.initialPtyID)
        } else if (props.createNew || list.length === 0) {
          await terminals.newTerminal(props.sessionID)
        } else if (!terminals.get(props.sessionID).selectedTerminalID) {
          await terminals.selectTerminal(props.sessionID, list.at(-1)!.id)
        }
      } catch (cause) {
        if (!disposed) fail(cause)
      } finally {
        if (!disposed) setLoading(false)
      }
    })()
  })

  Keymap.createLayer(() => ({
    mode: "global",
    commands: [
      { id: "terminal.toggle", title: "Close terminal", group: "Terminal", run: () => props.onClose() },
      { id: "terminal.close", title: "Close terminal", group: "Terminal", run: () => props.onClose() },
      { id: "terminal.select", title: "Select terminal", group: "Terminal", run: () => props.onSelectList?.() },
    ],
  }))

  let lastEscape = 0
  onCleanup(
    keymap.intercept(
      "key",
      ({ event, consume }) => {
        if (!interactive()) return
        if (event.name.toLowerCase() !== "escape") {
          lastEscape = 0
          return
        }
        const now = Date.now()
        if (now - lastEscape <= 600) {
          lastEscape = 0
          consume()
          props.onClose()
          return
        }
        lastEscape = now
      },
      { priority: 200 },
    ),
  )

  return (
    <box width="100%" height="100%" flexDirection="column" backgroundColor={theme.background.base}>
      <box height={1} flexShrink={0} flexDirection="row" paddingLeft={2} paddingRight={2} gap={2}>
        <text fg={theme.text.base} wrapMode="none" truncate flexGrow={1}>
          Terminal{current() ? ` · ${current()!.foregroundProcess ?? current()!.userTitle ?? current()!.title}` : ""}
          {entries().length > 1 ? ` [${Math.max(0, entries().findIndex((t) => t.id === selectedID())) + 1}/${entries().length}]` : ""}
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {shortcuts.list("terminal.select")[0] ?? "leader+down"} select · {shortcuts.list("terminal.toggle")[0] ?? "leader+t"} close · esc esc close
        </text>
      </box>
      <Show when={!loading()} fallback={<box padding={2}><text fg={theme.text.muted}>Connecting terminal…</text></box>}>
        <Show when={!error()} fallback={<box padding={2}><text fg={theme.text.feedback.error.base}>{error()}</text></box>}>
          <Show when={selectedID()} fallback={<box padding={2}><text fg={theme.text.muted}>No terminal selected</text></box>}>
            {(id) => <TerminalPane ptyID={id()} autoFocus resizing />}
          </Show>
        </Show>
      </Show>
    </box>
  )
}

export function InlineTerminalListSurface(props: {
  sessionID: string
  nav: InlineNavigation
  onClose: () => void
}) {
  const terminals = useSessionTerminals()
  const theme = useTheme()
  const toast = useToast()
  const dialog = useDialog()
  const client = useClient()
  const route = useRoute()
  let disposed = false
  const activeSession = () =>
    !disposed && route.data.type === "session" && route.data.sessionID === props.sessionID
  onCleanup(() => {
    disposed = true
  })
  const [result, { refetch }] = createResource(
    () => props.sessionID,
    async (sessionID) => {
      await terminals.checked()
      if (!terminals.available()) return { available: false, terminals: [] }
      await terminals.refresh(sessionID)
      return { available: true }
    },
  )

  const open = async (ptyID?: string) => {
    if (!activeSession()) return
    if (ptyID) {
      await terminals.selectTerminal(props.sessionID, ptyID).catch(() => undefined)
      if (!activeSession()) return
    }
    if (!activeSession()) return
    dialog.clear()
    props.nav.open("terminal", { ptyID })
  }
  const create = async () => {
    if (!activeSession()) return
    try {
      const terminal = await terminals.newTerminal(props.sessionID)
      if (!activeSession()) return
      await open(terminal.id)
    } catch (cause) {
      if (activeSession()) toast.show({ variant: "error", message: errorMessage(cause) })
    }
  }
  const remove = async (ptyID: string) => {
    if (!activeSession()) return
    try {
      await client.api.experimental.persistentPty.remove({ ptyID })
      if (!activeSession()) return
      await terminals.refresh(props.sessionID)
      if (!activeSession()) return
      void refetch()
    } catch (cause) {
      if (activeSession()) toast.show({ variant: "error", message: errorMessage(cause) })
    }
  }

  const options = createMemo((): DialogSelectOption<string>[] => {
    const list = terminals.get(props.sessionID).terminals
    const currentID = terminals.get(props.sessionID).selectedTerminalID
    return [
      {
        title: "+ New terminal",
        value: "new",
        category: "Terminal",
        footer: "create",
      },
      ...list.map(
        (terminal): DialogSelectOption<string> => ({
          title: terminal.foregroundProcess ?? terminal.userTitle ?? terminal.title,
          value: terminal.id,
          category: "Terminal",
          footer: `${terminal.status}${terminal.id === currentID ? " · current" : ""}`,
          searchText: `${terminal.title} ${terminal.command} ${terminal.foregroundProcess ?? ""}`,
        }),
      ),
    ]
  })

  return (
    <Show
      when={result.error ?? result()}
      fallback={<box padding={2}><text fg={theme.text.muted}>Loading terminals…</text></box>}
    >
      <Show
        when={!result.error}
        fallback={
          <box padding={2}>
            <text fg={theme.text.feedback.error.base}>Could not load terminals: {errorMessage(result.error)}</text>
          </box>
        }
      >
        <Show
          when={result()?.available !== false}
          fallback={
            <box padding={2}>
              <text fg={theme.text.feedback.warning.base}>Persistent terminals are unavailable on this server.</text>
            </box>
          }
        >
          <DialogSelect<string>
            title="Terminals"
            options={options()}
            onCancel={props.onClose}
            onSelect={(option) => {
              if (option.value === "new") {
                if (result()?.available === true) void create()
              } else void open(option.value)
            }}
            actions={[
              {
                title: "new terminal",
                command: "terminal.new",
                selection: "none",
                bind: "n",
                disabled: result()?.available !== true,
                onTrigger: () => {
                  if (result()?.available === true) void create()
                },
              },
              {
                title: "delete terminal",
                command: "terminal.delete",
                bind: "x",
                onTrigger: (option) => {
                  if (option.value !== "new") void remove(option.value)
                },
              },
            ]}
          />
        </Show>
      </Show>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Stats overlay
// ---------------------------------------------------------------------------

export function InlineStatsSurface(props: { onClose: () => void }) {
  const client = useClient()
  const theme = useTheme()
  const dialog = useDialog()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [result] = createResource(() => {
    const now = new Date()
    return client.api.experimental.session.stats({
      from: new Date(now.getFullYear(), 0, 1).getTime(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      tools: "none",
    })
  })
  const close = () => {
    dialog.clear()
    props.onClose()
  }
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 2,
    commands: [
      { bind: "escape,q", title: "Close stats", group: "Stats", run: close },
      { bind: "up,k", title: "Scroll up", group: "Stats", run: () => scroll()?.scrollBy(-1) },
      { bind: "down,j", title: "Scroll down", group: "Stats", run: () => scroll()?.scrollBy(1) },
      { bind: "pageup", title: "Page up", group: "Stats", run: () => scroll()?.scrollBy(-10) },
      { bind: "pagedown", title: "Page down", group: "Stats", run: () => scroll()?.scrollBy(10) },
      { bind: "home", title: "Top", group: "Stats", run: () => scroll()?.scrollTo(0) },
      { bind: "end", title: "Bottom", group: "Stats", run: () => scroll()?.scrollTo(Infinity) },
    ],
  }))
  return (
    <box width="100%" height="100%" backgroundColor={theme.background.base} flexDirection="column">
      <scrollbox
        ref={setScroll}
        focused
        flexGrow={1}
        contentOptions={{ alignItems: "center", justifyContent: "center", minHeight: "100%", paddingTop: 1, paddingBottom: 1 }}
      >
        <Show
          when={!result.error}
          fallback={<text fg={theme.text.feedback.error.base}>Could not load stats. Reopen /stats to try again.</text>}
        >
          <Show when={result()} fallback={<text fg={theme.text.muted}>Gathering your stats…</text>}>
            {(value) => <StatsPoster stats={value()} />}
          </Show>
        </Show>
      </scrollbox>
      <box height={1} flexShrink={0} paddingLeft={2}>
        <text fg={theme.text.muted}>esc close</text>
      </box>
    </box>
  )
}

// ---------------------------------------------------------------------------
// Plugins overlay
// ---------------------------------------------------------------------------

const BUILTINS = [
  "Diff viewer (/diff)",
  "Side question (/btw)",
  "Usage statistics (/stats)",
  "Sidebar overlay (/sidebar)",
  "Notifications",
  "Goal (/goal)",
  "Mermaid and LaTeX",
  "Inline settings (/settings)",
]

export function InlinePluginsSurface(props: { location?: LocationRef; onClose: () => void }) {
  const client = useClient()
  const data = useData()
  const config = useConfig()
  const theme = useTheme()
  const toast = useToast()
  const [detail, setDetail] = createSignal<{ title: string; error: string; source?: string; context?: string }>()
  const [checking, setChecking] = createSignal(false)
  const location = () => props.location ?? data.location.default()
  const locationScope = createMemo(() => locationKey(location()))

  const [server, { refetch, mutate }] = createResource(
    () => locationScope(),
    () => {
      const target = location()
      return client.api.plugin
        .list({ location: target })
        .then((result) => ({ data: result.data, error: "" }))
        .catch((cause: unknown) => ({ data: [] as PluginInfo[], error: errorMessage(cause) }))
    },
  )
  const loadError = () => server()?.error ?? ""

  const externalPlugins = createMemo(() => config.data.plugins ?? [])

  const options = createMemo((): DialogSelectOption<string>[] => {
    const rows: DialogSelectOption<string>[] = [
      ...BUILTINS.map((label) => ({
        title: label,
        value: `builtin:${label}`,
        category: "Built-in",
        footer: "available",
      })),
      ...externalPlugins().map((entry) => {
        const target = typeof entry === "string" ? entry : entry.package
        return {
          title: target,
          value: `tui:${target}`,
          category: "TUI plugins",
          footer: "fullscreen-only · not loaded inline",
          disabled: false,
        }
      }),
      ...(server()?.data ?? []).map((plugin) => {
        const target = plugin.source.type === "package" ? plugin.source.target : plugin.source.type === "local" ? plugin.source.path : plugin.source.type
        const failed = plugin.state.status === "failed"
        return {
          title: plugin.id ?? target,
          value: `server:${plugin.id ?? target}`,
          category: "Server plugins",
          footer: failed
            ? "failed"
            : plugin.source.type === "package" && plugin.source.outdated
              ? `update available${plugin.source.version ? ` · ${plugin.source.version}` : ""}`
              : "active",
          footerColor: failed ? theme.text.feedback.error.base : undefined,
          searchText: target,
        }
      }),
    ]
    return rows
  })

  const findServer = (value: string) => {
    const id = value.slice("server:".length)
    return (server()?.data ?? []).find((plugin) => {
      const target = plugin.source.type === "package" ? plugin.source.target : plugin.source.type === "local" ? plugin.source.path : plugin.source.type
      return (plugin.id ?? target) === id
    })
  }

  const check = () => {
    if (checking()) return
    const target = location()
    const scope = locationKey(target)
    setChecking(true)
    client.api.plugin
      .check({ location: target })
      .then((result) => {
        if (locationKey(location()) === scope) mutate({ data: result.data, error: "" })
      })
      .catch((cause: unknown) => toast.show({ variant: "error", message: errorMessage(cause) }))
      .finally(() => setChecking(false))
  }
  const update = (plugin: PluginInfo | undefined) => {
    if (!plugin || plugin.source.type !== "package" || !plugin.source.outdated) return
    client.api.plugin
      .update({ location: location(), targets: [plugin.source.target] })
      .then(() => refetch())
      .catch((cause: unknown) => toast.show({ variant: "error", message: errorMessage(cause) }))
  }

  return (
    <Show
      when={!detail()}
      fallback={
        <DialogErrorDetails
          title={detail()!.title}
          source={detail()!.source}
          error={detail()!.error}
          context={detail()!.context}
          onBack={() => setDetail()}
        />
      }
    >
      <box flexDirection="column" width="100%" height="100%">
        <Show when={loadError()}>
          <box flexShrink={0} paddingLeft={2} paddingRight={2}>
            <text fg={theme.text.feedback.error.base} wrapMode="word">
              Server plugin list unavailable: {loadError()}
            </text>
          </box>
        </Show>
        <box flexDirection="column" flexGrow={1} minHeight={0}>
      <DialogSelect<string>
        title="Plugins"
        grow
        options={options()}
        onCancel={props.onClose}
        onMove={() => undefined}
        onSelect={(option) => {
          if (option.value.startsWith("builtin:")) return
          if (option.value.startsWith("tui:")) {
            toast.show({
              variant: "info",
              message: "External TUI plugins are fullscreen-only and are not loaded inline.",
            })
            return
          }
          const plugin = findServer(option.value)
          if (!plugin) return
          if (plugin.state.status === "failed") {
            const source = plugin.source.type === "package" ? plugin.source.target : plugin.source.type === "local" ? plugin.source.path : plugin.source.type
            setDetail({
              title: "Server plugin error",
              source,
              error: plugin.state.error,
              context: `Plugin: ${plugin.id ?? source}\nStatus: failed\nRuntime: server\nSource: ${source}`,
            })
            return
          }
          if (plugin.source.type === "package" && plugin.source.outdated) update(plugin)
        }}
        actions={[
          {
            title: "retry server plugin list",
            command: "dialog.plugins.retry",
            selection: "none",
            bind: "r",
            hidden: !loadError(),
            onTrigger: () => void refetch(),
          },
          {
            title: checking() ? "checking for updates" : "check for updates",
            command: "dialog.plugins.check",
            selection: "none",
            bind: "ctrl+r",
            disabled: checking(),
            onTrigger: check,
          },
          {
            title: "update",
            command: "dialog.plugins.update",
            bind: "ctrl+u",
            hidden: !(server()?.data ?? []).some((plugin) => plugin.source.type === "package" && plugin.source.outdated),
            onTrigger: (option) => {
              if (option.value.startsWith("server:")) update(findServer(option.value))
            },
          },
        ]}
      />
        </box>
      </box>
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Goal overlay
// ---------------------------------------------------------------------------

export function InlineGoalSurface(props: { sessionID: string; onClose: () => void }) {
  const client = useClient()
  const data = useData()
  const theme = useTheme()
  const dialog = useDialog()
  const toast = useToast()
  const context = {
    client: client.api,
    data,
    ui: {
      dialog: pluginDialog({ clear: () => {
        dialog.clear()
        props.onClose()
      } }),
      toast: {
        show: (options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error" }) =>
          toast.show({ title: options.title, message: options.message, variant: options.variant ?? "info" }),
      },
    },
  } as unknown as Plugin.Context
  const goal = createGoal(context, () => props.sessionID)
  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Close goal",
        group: "Goal",
        run: () => {
          dialog.clear()
          props.onClose()
        },
      },
    ],
  }))
  return (
    <Show
      when={goal()}
      fallback={
        <box padding={2}>
          <text fg={theme.text.muted}>No goal is set. Start one with /goal &lt;objective&gt;.</text>
        </box>
      }
    >
      <GoalDialog context={context} sessionID={props.sessionID} goal={goal} />
    </Show>
  )
}

// ---------------------------------------------------------------------------
// Running shells, scripts, and subagents
// ---------------------------------------------------------------------------

export function InlineShellsSurface(props: { sessionID: string; onClose: () => void }) {
  const data = useData()
  const client = useClient()
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme()
  const [error, setError] = createSignal("")
  const [result, { refetch }] = createResource(
    () => props.sessionID,
    async (sessionID) => {
      setError("")
      const session = data.session.get(sessionID)
      const location = session?.location ?? data.location.default()
      try {
        await data.shell.sync(location)
      } catch (cause) {
        setError(errorMessage(cause))
      }
      return true
    },
  )
  const entries = createMemo(() =>
    result() === undefined ? [] : data.shell.listBySession(props.sessionID).filter((shell) => shell.status === "running"),
  )
  const options = createMemo((): DialogSelectOption<string>[] =>
    entries().map((shell) => ({
      title: shell.command.split("\n", 1)[0] ?? shell.command,
      value: shell.id,
      category: "Shells",
      description: shell.cwd,
      footer: shell.status,
    })),
  )
  const kill = (shellID?: string) => {
    const shell = entries().find((item) => item.id === shellID)
    if (!shell) return
    void client.api.shell.remove({ id: shell.id, location: { directory: shell.location.directory } }).catch((cause: unknown) =>
      toast.show({ variant: "error", message: errorMessage(cause) }),
    )
  }
  return (
    <DialogSelect<string>
      title="Running shells"
      options={options()}
      onCancel={props.onClose}
      onSelect={(option) => {
        const shell = entries().find((item) => item.id === option.value)
        if (shell) {
          dialog.replace(() => <DialogShellOutput shell={shell} location={shell.location} />, undefined, { size: "xlarge" })
        }
      }}
      footer={
        error() ? (
          <text fg={theme.text.feedback.error.base}>Could not load running shells: {error()}</text>
        ) : undefined
      }
      actions={[
        {
          title: "retry running shells",
          command: "shells.retry",
          selection: "none",
          bind: "r",
          hidden: !error(),
          onTrigger: () => void refetch(),
        },
        {
          title: "kill shell",
          command: "shell.kill",
          bind: "x",
          onTrigger: (option) => kill(option.value),
        },
      ]}
    />
  )
}

export function InlineScriptsSurface(props: { sessionID: string; onClose: () => void }) {
  const data = useData()
  const client = useClient()
  const toast = useToast()
  const theme = useTheme()
  const [error, setError] = createSignal("")
  const [result, { refetch }] = createResource(
    () => props.sessionID,
    async (sessionID) => {
      setError("")
      if (data.session.get(sessionID)?.parentID) return []
      try {
        await data.job.sync(sessionID)
      } catch (cause) {
        setError(errorMessage(cause))
      }
      return data.job.list(sessionID).filter((job) => job.kind === "codemode" && job.sessionID === sessionID)
    },
  )
  const entries = createMemo(() => {
    if (result() === undefined) return []
    if (data.session.get(props.sessionID)?.parentID) return []
    return data.job
      .list(props.sessionID)
      .filter((job) => job.kind === "codemode" && job.sessionID === props.sessionID)
  })
  const options = createMemo((): DialogSelectOption<string>[] =>
    entries().map((job) => ({
      title: scriptLabel(data.session.message.list(props.sessionID), job),
      value: job.id,
      category: "Scripts",
      footer: job.status,
    })),
  )
  const cancel = (job: JobInfo | undefined) => {
    if (!job) return
    void client.api.experimental.job.cancel({ id: job.id }).catch((cause: unknown) =>
      toast.show({ variant: "error", message: errorMessage(cause) }),
    )
  }
  return (
    <DialogSelect<string>
      title="Running scripts"
      options={options()}
      onCancel={props.onClose}
      onSelect={() => {}}
      footer={
        error() ? (
          <text fg={theme.text.feedback.error.base}>Could not load running scripts: {error()}</text>
        ) : undefined
      }
      actions={[
        {
          title: "retry running scripts",
          command: "scripts.retry",
          selection: "none",
          bind: "r",
          hidden: !error(),
          onTrigger: () => void refetch(),
        },
        {
          title: "cancel script",
          command: "script.cancel",
          bind: "x",
          onTrigger: (option) => cancel(entries().find((job) => job.id === option.value)),
        },
      ]}
    />
  )
}

export function InlineSubagentsSurface(props: { sessionID: string; onClose: () => void }) {
  const data = useData()
  const client = useClient()
  const route = useRoute()
  const toast = useToast()
  const [filter, updateFilter] = useStorage().memory("inline-subagents-filter", { initial: { active: true } })
  createResource(
    () => props.sessionID,
    async (sessionID) => {
      await data.job.sync(data.session.root(sessionID)).catch(() => undefined)
      return true
    },
  )
  const entries = createMemo(() => {
    const current = data.session.get(props.sessionID)
    if (!current) return []
    const jobs = data.job.list(data.session.root(current.id))
    const list = sessionFamily<SessionInfo>(data.session.list(), current.id).map(({ session, prefix }) => {
      const title = withTimestampedFallback(session)
      const agentMatch = title.match(/@(\w+) subagent/)
      return {
        sessionID: session.id,
        title: agentMatch ? title.replace(agentMatch[0], "").trim() || title : title,
        status: data.session.status(session.id),
        jobs: ownedJobs(jobs, session.id, (id) => data.session.get(id)?.parentID).map((job) => job.id),
        prefix,
      }
    })
    return list.filter((entry) => filter.active === (entry.status === "running" || entry.jobs.length > 0))
  })
  const options = createMemo((): DialogSelectOption<string>[] =>
    entries().map((entry) => ({
      title: `${entry.prefix}${entry.title}`,
      value: entry.sessionID,
      category: "Subagents",
      footer: entry.status === "running" || entry.jobs.length > 0 ? "running" : entry.status,
    })),
  )
  const interrupt = async (sessionID?: string) => {
    const entry = entries().find((item) => item.sessionID === sessionID)
    if (!entry) return
    const failures: string[] = []
    const tasks: Promise<void>[] = []
    if (entry.status === "running") {
      tasks.push(
        client.api.session.interrupt({ sessionID: entry.sessionID }).then(
          () => {},
          (cause: unknown) => {
            failures.push("interrupt session: " + errorMessage(cause))
          },
        ),
      )
    }
    for (const id of entry.jobs) {
      tasks.push(
        client.api.experimental.job.cancel({ id }).then(
          () => {},
          (cause: unknown) => {
            failures.push("cancel job " + id + ": " + errorMessage(cause))
          },
        ),
      )
    }
    await Promise.all(tasks)
    if (failures.length === 0) return
    const partial = failures.length < tasks.length
    toast.show({
      variant: "error",
      message: (partial ? "Some interrupt requests failed: " : "Failed to interrupt: ") + failures.join("; "),
    })
  }
  return (
    <DialogSelect<string>
      title="Subagents"
      options={options()}
      current={route.data.type === "session" ? route.data.sessionID : undefined}
      onCancel={props.onClose}
      onSelect={(option) => {
        route.navigate({ type: "session", sessionID: option.value })
        props.onClose()
      }}
      bindings={[
        {
          bind: "ctrl+a",
          title: "Toggle active/inactive",
          group: "Subagents",
          run: () => updateFilter((draft) => void (draft.active = !draft.active)),
        },
      ]}
      footerHints={[{ title: filter.active ? "show inactive" : "show active", label: "ctrl+a" }]}
      actions={[
        {
          title: "interrupt",
          command: "subagent.interrupt",
          bind: "x",
          onTrigger: (option) => void interrupt(option.value),
        },
      ]}
    />
  )
}
