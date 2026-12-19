/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { TextAttributes, type InputRenderable, type ScrollBoxRenderable } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import type { SessionMessageInfo } from "@opencode/client"
import { useData } from "../context/data"
import { useConfig } from "../config"
import { useTheme, useThemes } from "../context/theme"
import { useClipboard } from "../context/clipboard"
import { Keymap } from "../context/keymap"
import { useToast } from "../ui/toast"
import { useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useSessionFindExperiment } from "../config"
import { Locale } from "../util/locale"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { errorMessage } from "../util/error"
import { toolDisplayContent } from "../util/tool-display"
import { resolveMiniSettings } from "./runtime.boot"
import {
  expansionKey,
  expansionOverrides,
  expansionVersion,
  explorationGroupLabel,
  instructionGroupLabel,
  instructionPaths,
  isExplorationTool,
  setExpansionOverride,
} from "./transcript"
import type { MiniSettings } from "./types"

type ExpansionInput = ReadonlySet<string> | ReadonlyMap<string, boolean>

function readExpansion(input: ExpansionInput | undefined, key: string): boolean | undefined {
  if (!input) return undefined
  if (input instanceof Map) return input.get(key)
  return input.has(key) ? true : undefined
}

function toolSummary(
  _message: SessionMessageInfo,
  part: Extract<Extract<SessionMessageInfo, { type: "assistant" }>["content"][number], { type: "tool" }>,
  settings: MiniSettings,
  expanded?: boolean,
) {
  const input =
    typeof part.state.input === "object" && part.state.input
      ? Object.entries(part.state.input)
          .slice(0, 4)
          .map(([key, value]) => key + ": " + (typeof value === "string" ? value : JSON.stringify(value)))
          .join(" ")
      : ""
  const output =
    part.state.status === "error"
      ? part.state.error.message
      : part.state.status === "streaming"
        ? ""
        : toolDisplayContent(part.state)
            .flatMap((entry) =>
              entry.type === "text"
                ? [entry.text]
                : [entry.name || (/^data:/i.test(entry.uri) ? `[inline ${entry.mime || "media"}]` : entry.uri)],
            )
            .join("\n")
  const collapsed = expanded === undefined ? settings.tools === "collapsed" : !expanded
  if (collapsed) {
    const summary = input.replace(/\s+/g, " ").trim()
    return "Tool " + part.name + " (" + part.state.status + ")" + (summary ? " " + summary : "")
  }
  const showOutput = settings.shell_output === "show" || !["shell", "bash"].includes(part.name)
  return (
    "Tool " +
    part.name +
    " (" +
    part.state.status +
    ") " +
    input +
    (showOutput && output ? (input ? "\n" : "") + output : "")
  )
}

export function messageHistoryText(
  message: SessionMessageInfo,
  settings: MiniSettings = resolveMiniSettings(),
  expanded?: ExpansionInput,
) {
  switch (message.type) {
    case "user":
      return message.text
    case "assistant": {
      const messageExpanded =
        readExpansion(expanded, expansionKey.message(message.id)) ?? readExpansion(expanded, message.id)
      const lines = message.content.flatMap((part, index) => {
        if (part.type === "text") {
          if (
            settings.tools === "hide" &&
            message.content.slice(index + 1).some((following) => following.type === "tool")
          )
            return []
          return [part.text]
        }
        if (part.type === "reasoning") return settings.thinking === "hide" ? [] : ["Reasoning: " + part.text]
        if (part.type === "tool") {
          if (settings.tools === "hide") return []
          const toolExpanded = readExpansion(expanded, expansionKey.tool(message.id, part.id)) ?? messageExpanded
          return [toolSummary(message, part, settings, toolExpanded)]
        }
        return []
      })
      return lines.join("\n").trim()
    }
    case "shell": {
      const body = settings.shell_output === "show" ? "\n" + (message.output?.output ?? "") : ""
      return "$ " + message.command + body
    }
    case "compaction":
      if (message.status === "failed") return "Compaction failed: " + message.error.message
      return message.summary ?? ""
    case "system":
      return "text" in message && typeof message.text === "string" ? message.text : message.type
    case "synthetic": {
      const paths = instructionPaths(message)
      return paths.length > 0 ? paths.map((path) => "Loaded " + path).join("\n") : message.text
    }
    case "agent-switched":
      return "Agent switched to " + message.agent
    case "model-switched":
      return "Model switched to " + message.model.providerID + "/" + message.model.id
    default:
      return "text" in message && typeof message.text === "string" ? message.text : message.type
  }
}

function messageRole(message: SessionMessageInfo) {
  switch (message.type) {
    case "user":
      return "You"
    case "assistant":
      return "Assistant"
    case "shell":
      return "Shell"
    case "compaction":
      return "Compaction"
    case "system":
      return "System"
    case "synthetic":
      return "System"
    default:
      return message.type
  }
}

function messageTime(message: SessionMessageInfo) {
  return "time" in message && message.time && typeof message.time.created === "number"
    ? Locale.time(message.time.created)
    : ""
}

export type HistoryRow =
  | {
      kind: "entry"
      key: string
      message: SessionMessageInfo
      text: string
      role: string
      time: string
      expanded: boolean
      depth?: number
    }
  | {
      kind: "group"
      key: string
      groupKey: string
      groupKind: "exploration" | "instructions"
      messages: SessionMessageInfo[]
      text: string
      label: string
      role: string
      time: string
      expanded: boolean
      searchText: string
      depth?: number
    }

function isExplorationMessage(message: SessionMessageInfo, settings: MiniSettings) {
  if (message.type !== "assistant" || settings.tools === "hide") return false
  const tools = message.content.filter((part) => part.type === "tool")
  if (tools.length === 0 || !tools.every((part) => isExplorationTool(part.name))) return false
  return message.content.every((part) => {
    if (part.type === "text") return !part.text.trim()
    if (part.type === "reasoning") return settings.thinking === "hide" || !part.text.trim()
    if (part.type === "tool") return isExplorationTool(part.name)
    return true
  })
}

function firstExplorationPart(message: SessionMessageInfo) {
  if (message.type !== "assistant") return
  return message.content.find(
    (part): part is Extract<(typeof message)["content"][number], { type: "tool" }> =>
      part.type === "tool" && isExplorationTool(part.name),
  )
}

function explorationStatus(message: SessionMessageInfo) {
  if (message.type !== "assistant") return true
  return message.content.every(
    (part) => part.type !== "tool" || (part.state.status !== "streaming" && part.state.status !== "running"),
  )
}

export function messageHistoryRows(
  messages: readonly SessionMessageInfo[],
  settings: MiniSettings = resolveMiniSettings(),
  expanded?: ExpansionInput,
  target?: string,
): HistoryRow[] {
  const rows: HistoryRow[] = []
  const override = (key: string) => readExpansion(expanded, key)
  const entryExpanded = (message: SessionMessageInfo) =>
    override(expansionKey.message(message.id)) ?? override(message.id) ?? settings.tools !== "collapsed"
  const entryText = (message: SessionMessageInfo) => messageHistoryText(message, settings, expanded)
  const entryRow = (message: SessionMessageInfo, depth = 0): HistoryRow => ({
    kind: "entry",
    key: "entry:" + message.id,
    message,
    text: entryText(message),
    role: messageRole(message),
    time: messageTime(message),
    expanded: entryExpanded(message),
    ...(depth > 0 ? { depth } : {}),
  })
  const pushEntry = (message: SessionMessageInfo) => {
    const text = entryText(message)
    if (!text.trim() && message.type !== "compaction" && message.type !== "shell") return
    rows.push(entryRow(message))
  }
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    if (settings.grouping === "auto" && isExplorationMessage(message, settings)) {
      const groupMessages: SessionMessageInfo[] = [message]
      let next = index + 1
      while (next < messages.length && isExplorationMessage(messages[next]!, settings)) {
        groupMessages.push(messages[next]!)
        next++
      }
      const firstPart = firstExplorationPart(groupMessages[0]!)
      const groupKey = expansionKey.explorationGroup(groupMessages[0]!.id, firstPart?.id ?? "group")
      const names = groupMessages.flatMap((item) =>
        item.type === "assistant"
          ? item.content.flatMap((part) => (part.type === "tool" && isExplorationTool(part.name) ? [part.name] : []))
          : [],
      )
      const completed = groupMessages.every(explorationStatus)
      const label = explorationGroupLabel(names, completed)
      const expandedGroup = override(groupKey) ?? groupMessages.some((item) => item.id === target)
      const searchText = groupMessages.map(entryText).join("\n")
      rows.push({
        kind: "group",
        key: "group:" + groupKey,
        groupKey,
        groupKind: "exploration",
        messages: groupMessages,
        text: (expandedGroup ? "▾ " : "▸ ") + label,
        label,
        role: "Exploration",
        time: messageTime(groupMessages[0]!),
        expanded: expandedGroup,
        searchText,
      })
      if (expandedGroup) {
        for (const item of groupMessages) rows.push(entryRow(item, 1))
      }
      index = next - 1
      continue
    }
    if (settings.grouping === "auto" && message.type === "synthetic" && instructionPaths(message).length > 0) {
      const groupMessages: SessionMessageInfo[] = [message]
      let next = index + 1
      while (
        next < messages.length &&
        messages[next]!.type === "synthetic" &&
        instructionPaths(messages[next]!).length > 0
      ) {
        groupMessages.push(messages[next]!)
        next++
      }
      const paths = new Set(groupMessages.flatMap((item) => instructionPaths(item)))
      const groupKey = expansionKey.instructionsGroup(groupMessages[0]!.id)
      const label = instructionGroupLabel(paths.size)
      const expandedGroup = override(groupKey) ?? groupMessages.some((item) => item.id === target)
      rows.push({
        kind: "group",
        key: "group:" + groupKey,
        groupKey,
        groupKind: "instructions",
        messages: groupMessages,
        text: (expandedGroup ? "▾ " : "▸ ") + label,
        label,
        role: "Instructions",
        time: messageTime(groupMessages[0]!),
        expanded: expandedGroup,
        searchText: label + " " + groupMessages.map(entryText).join("\n"),
      })
      if (expandedGroup) {
        for (const item of groupMessages) rows.push(entryRow(item, 1))
      }
      index = next - 1
      continue
    }
    pushEntry(message)
  }
  return rows
}

function historyMessages(data: ReturnType<typeof useData>, sessionID: string) {
  const all = data.session.message.list(sessionID)
  const revertID = data.session.get(sessionID)?.revert?.messageID
  if (!revertID) return all
  const index = all.findIndex((message) => message.id === revertID)
  return index < 0 ? all : all.slice(0, index)
}

const FIND_EXCERPT_LIMIT = 300

function findExcerpt(text: string, offset: number) {
  if (text.length <= FIND_EXCERPT_LIMIT) return text
  const inner = FIND_EXCERPT_LIMIT - 2
  let start = Math.max(0, offset - Math.floor(inner / 2))
  let end = Math.min(text.length, start + inner)
  if (end === text.length) start = Math.max(0, end - inner)
  end = Math.min(text.length, start + inner)
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
}

export function InlineHistorySurface(props: {
  sessionID: string
  nav: { open(name: string, props?: Record<string, unknown>): boolean }
  initialTarget?: string
  initialQuery?: string
  initialOccurrence?: number
  onReplay?: () => void
  onClose: () => void
}) {
  const data = useData()
  const config = useConfig()
  const theme = useTheme()
  const clipboard = useClipboard()
  const toast = useToast()
  const dialog = useDialog()
  const keymap = Keymap.use()
  const dimensions = useTerminalDimensions()
  const [query, setQuery] = createSignal("")
  const [searching, setSearching] = createSignal(false)
  const [selected, setSelected] = createSignal(0)
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [error, setError] = createSignal("")
  let input: InputRenderable | undefined
  const shortcuts = Keymap.useShortcuts()
  const themes = useThemes()
  const nodes = new Map<string, { y: number; height: number }>()
  const settings = createMemo(() => resolveMiniSettings(config.data))
  const messages = createMemo(() => historyMessages(data, props.sessionID))
  const overrides = createMemo(() => {
    expansionVersion()
    return expansionOverrides(props.sessionID)
  })
  const entries = createMemo(() => messageHistoryRows(messages(), settings(), overrides(), props.initialTarget))
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase()
    if (!needle) return entries()
    return entries().filter((entry) => {
      const search =
        entry.kind === "group"
          ? entry.role + " " + entry.text + " " + entry.searchText + " " + entry.messages.map((item) => item.id).join(" ")
          : entry.role + " " + entry.text + " " + entry.message.id
      return search.toLowerCase().includes(needle)
    })
  })
  const selectedEntry = createMemo(() => filtered()[selected()])
  const older = () => data.session.message.more(props.sessionID)

  const ensureVisible = (index: number) => {
    const view = scroll()
    const key = filtered()[index]?.key
    const node = key ? nodes.get(key) : undefined
    if (!view || !node) return
    const y = node.y - view.y
    if (y + node.height > view.height) view.scrollBy(y + node.height - view.height)
    if (y < 0) view.scrollBy(y)
  }
  const move = (delta: number) => {
    if (filtered().length === 0) return
    const next = Math.max(0, Math.min(filtered().length - 1, selected() + delta))
    setSelected(next)
    queueMicrotask(() => ensureVisible(next))
  }
  const close = () => {
    dialog.clear()
    props.onClose()
  }
  const openActions = (entry: ReturnType<typeof selectedEntry> | undefined) => {
    if (!entry) return
    const message = entry.kind === "group" ? entry.messages[0] : entry.message
    if (!message) return
    props.nav.open("message", { messageID: message.id })
  }
  const copyHint = () => {
    const shortcut = shortcuts.get("messages.copy")
    return shortcut ? `${shortcut} copy` : "copy"
  }
  const renderedMarkdown = (entry: HistoryRow) =>
    entry.kind === "entry" && entry.message.type === "assistant" && settings().markdown !== "source"
  const matchRange = (entry: HistoryRow) => {
    if (entry.kind !== "entry" || entry.message.id !== props.initialTarget) return
    const needle = props.initialQuery?.trim().toLowerCase()
    if (!needle) return
    const lower = entry.text.toLowerCase()
    let from = 0
    let index = -1
    const occurrence = props.initialOccurrence ?? 0
    for (let count = 0; count <= occurrence; count++) {
      index = lower.indexOf(needle, from)
      if (index === -1) return
      from = index + needle.length
    }
    return {
      before: entry.text.slice(0, index),
      match: entry.text.slice(index, index + needle.length),
      after: entry.text.slice(index + needle.length),
    }
  }
  const copySelected = () => {
    const entry = selectedEntry()
    if (!entry) return
    void clipboard
      .write(entry.text)
      .then(() => toast.show({ message: "Message copied to clipboard", variant: "success" }))
      .catch((cause: unknown) => toast.show({ message: errorMessage(cause), variant: "error" }))
  }
  const toggleExpand = () => {
    const entry = selectedEntry()
    if (!entry) return
    if (entry.kind === "group") setExpansionOverride(props.sessionID, entry.groupKey, !entry.expanded)
    else setExpansionOverride(props.sessionID, expansionKey.message(entry.message.id), !entry.expanded)
    props.onReplay?.()
  }
  const loadOlder = async (all = false) => {
    if (loadingOlder() || !older()) return
    setLoadingOlder(true)
    setError("")
    try {
      await data.session.message.loadMore(props.sessionID, { all })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingOlder(false)
    }
  }

  let targetApplied = false
  let targetLoadRequested = false
  createEffect(() => {
    const target = props.initialTarget
    if (!target) return
    const list = filtered()
    let index = list.findIndex((entry) => entry.kind === "entry" && entry.message.id === target)
    if (index < 0) {
      index = list.findIndex(
        (entry) => entry.kind === "group" && entry.messages.some((message) => message.id === target),
      )
    }
    if (index >= 0) {
      if (!targetApplied) {
        targetApplied = true
        setSelected(index)
        queueMicrotask(() => ensureVisible(index))
      }
      return
    }
    if (!targetLoadRequested && !loadingOlder() && older()) {
      targetLoadRequested = true
      void loadOlder(true)
    }
  })

  createEffect(() => {
    filtered()
    if (selected() >= filtered().length) setSelected(Math.max(0, filtered().length - 1))
  })

  onCleanup(
    keymap.intercept(
      "key",
      ({ event, consume }) => {
        if (!searching()) return
        if (event.name === "escape" || event.name === "return") {
          consume()
          setSearching(false)
          return
        }
      },
      { priority: 200 },
    ),
  )

  Keymap.createLayer(() => ({
    mode: "modal",
    priority: 2,
    enabled: () => !searching(),
    commands: [
      { bind: "escape,q", title: "Close history", group: "History", run: close },
      { id: "session.message.previous", bind: "up,k", title: "Previous message", group: "History", run: () => move(-1) },
      { id: "session.message.next", bind: "down,j", title: "Next message", group: "History", run: () => move(1) },
      { id: "session.page.up", bind: "pageup", title: "Page up", group: "History", run: () => scroll()?.scrollBy(-10) },
      { id: "session.page.down", bind: "pagedown", title: "Page down", group: "History", run: () => scroll()?.scrollBy(10) },
      { id: "session.first", bind: "home", title: "Top", group: "History", run: () => scroll()?.scrollTo(0) },
      { id: "session.last", bind: "end", title: "Bottom", group: "History", run: () => scroll()?.scrollTo(Infinity) },
      { id: "messages.copy", title: "Copy message", group: "History", run: copySelected },
      { bind: "return", title: "Message actions", group: "History", run: () => openActions(selectedEntry()) },
      { bind: "f,slash", title: "Search history", group: "History", run: () => setSearching(true) },
      { bind: "tab", title: "Expand or collapse tools", group: "History", run: toggleExpand },
      { bind: "g", title: "Load older history", group: "History", run: () => void loadOlder() },
      { bind: "x", title: "Clear search", group: "History", run: () => setQuery("") },
    ],
  }))

  return (
    <box width="100%" flexDirection="column" gap={1}>
      <box flexDirection="row" gap={2} justifyContent="space-between" flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          History
          <span style={{ fg: theme.text.muted }}>
            {" "}
            · {filtered().length} of {entries().length}
            {query() ? " · " + query() : ""}
          </span>
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {searching()
            ? "type to filter · enter/esc done"
            : `f search · enter actions · ${copyHint()} · tab expand · g older · esc close`}
        </text>
      </box>
      <Show when={searching()}>
        <box flexShrink={0}>
          <input
            ref={input}
            focused
            width="100%"
            value={query()}
            onInput={setQuery}
            placeholder="Search history…"
            placeholderColor={theme.text.muted}
            backgroundColor="transparent"
            focusedBackgroundColor="transparent"
            textColor={theme.text.base}
            focusedTextColor={theme.text.base}
            cursorColor={theme.text.base}
          />
        </box>
      </Show>
      <Show when={loadingOlder() || error() || older()}>
        <box flexShrink={0} flexDirection="row">
          <text fg={error() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="none">
            {loadingOlder()
              ? "Loading older history…"
              : error()
                ? "Could not load older history: " + error() + " · g retry"
                : "Older history available · g load older"}
          </text>
        </box>
      </Show>
      <scrollbox
        ref={setScroll}
        flexGrow={1}
        maxHeight={Math.max(6, dimensions().height - 9)}
        scrollbarOptions={{ visible: false }}
      >
        <Show
          when={filtered().length > 0}
          fallback={<text fg={theme.text.muted}>{query() ? "No matching messages" : "No history yet"}</text>}
        >
          <For each={filtered()}>
            {(entry, index) => {
              const active = () => index() === selected()
              const target = () =>
                entry.kind === "group"
                  ? entry.messages.some((message) => message.id === props.initialTarget)
                  : props.initialTarget === entry.message.id
              return (
                <box
                  ref={(node) => {
                    nodes.set(entry.key, node)
                  }}
                  flexDirection="column"
                  backgroundColor={active() ? theme.background.raised.high : undefined}
                  paddingLeft={1 + (entry.depth ?? 0) * 2}
                  paddingRight={1}
                  marginBottom={1}
                >
                  <box flexDirection="row" gap={2}>
                    <text
                      fg={active() ? theme.text.base : theme.text.muted}
                      attributes={active() ? TextAttributes.BOLD : undefined}
                    >
                      {entry.role}
                    </text>
                    <text fg={theme.text.muted}>{entry.time}</text>
                    <Show when={target()}>
                      <text fg={theme.text.base}>target</text>
                    </Show>
                  </box>
                  <Show
                    when={renderedMarkdown(entry) && !matchRange(entry)}
                    fallback={
                      <Show
                        when={matchRange(entry)}
                        fallback={
                          <text fg={theme.text.base} wrapMode="word">
                            {entry.text}
                          </text>
                        }
                      >
                        {(range) => (
                          <text fg={theme.text.base} wrapMode="word">
                            {range().before}
                            <span style={{ bg: theme.find.background.current, fg: theme.find.text.current }}>
                              {range().match}
                            </span>
                            {range().after}
                          </text>
                        )}
                      </Show>
                    }
                  >
                    <markdown
                      width="100%"
                      content={entry.text}
                      syntaxStyle={themes.currentSyntax()}
                      conceal={true}
                      fg={theme.markdown.text}
                      bg={theme.background.base}
                      tableOptions={{ style: "grid", cellPaddingX: 1, borderColor: theme.background.base }}
                    />
                  </Show>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </box>
  )
}

export function InlineFindSurface(props: {
  sessionID: string
  nav: { open(name: string, props?: Record<string, unknown>): boolean }
  onClose: () => void
}) {
  const data = useData()
  const config = useConfig()
  const theme = useTheme()
  const enabled = useSessionFindExperiment()
  const [query, setQuery] = createSignal("")
  const [selected, setSelected] = createSignal(0)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal("")
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const rows = new Map<string, { y: number; height: number }>()
  const settings = createMemo(() => resolveMiniSettings(config.data))
  const entries = createMemo(() => {
    const needle = query().trim().toLowerCase()
    if (!needle) return []
    return historyMessages(data, props.sessionID).flatMap((message) => {
      const text = messageHistoryText(message, settings()).trim().replace(/\s+/g, " ")
      if (!text) return []
      const lower = text.toLowerCase()
      const offsets: number[] = []
      let from = 0
      while (from <= lower.length - needle.length) {
        const index = lower.indexOf(needle, from)
        if (index === -1) break
        offsets.push(index)
        from = index + needle.length
      }
      return offsets.map((offset, occurrence) => ({
        key: `${message.id}:${occurrence}`,
        message,
        text,
        occurrence,
        offset,
        excerpt: findExcerpt(text, offset),
      }))
    })
  })

  onMount(() => {
    if (!enabled()) return
    setLoading(true)
    void data.session.message
      .loadMore(props.sessionID, { all: true })
      .catch((cause: unknown) => setError(errorMessage(cause)))
      .finally(() => setLoading(false))
  })

  const reveal = (index: number) => {
    const view = scroll()
    const key = entries()[index]?.key
    const node = key ? rows.get(key) : undefined
    if (!view || !node) return
    const y = node.y - view.y
    if (y + node.height > view.height) view.scrollBy(y + node.height - view.height)
    if (y < 0) view.scrollBy(y)
  }
  const move = (delta: number) => {
    if (entries().length === 0) return
    const next = (Math.max(0, Math.min(entries().length - 1, selected() + delta)) + entries().length) % entries().length
    setSelected(next)
    queueMicrotask(() => reveal(next))
  }
  const open = (index = selected()) => {
    const entry = entries()[index]
    if (!entry) return
    if (
      props.nav.open("history", {
        target: entry.message.id,
        query: query().trim(),
        occurrence: entry.occurrence,
        offset: entry.offset,
      })
    )
      return
    props.onClose()
  }

  createEffect(() => {
    query()
    setSelected(0)
  })

  useKeyboard((event) => {
    if (!enabled()) return
    if (event.name === "escape") {
      event.preventDefault()
      props.onClose()
      return
    }
    if (event.name === "up") {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.name === "down") {
      event.preventDefault()
      move(1)
      return
    }
    if (event.name === "return") {
      event.preventDefault()
      open()
    }
  })

  if (!enabled()) {
    return (
      <box padding={2}>
        <text fg={theme.text.muted}>Session find is disabled. Enable experimental["session-find"] in settings or config.</text>
      </box>
    )
  }
  return (
    <box width="100%" flexDirection="column" gap={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          Find in session
          <span style={{ fg: theme.text.muted }}>
            {query().trim()
              ? " · " + entries().length + " match" + (entries().length === 1 ? "" : "es") + (entries().length ? " · " + (selected() + 1) + "/" + entries().length : "")
              : ""}
          </span>
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          {loading() ? "loading history…" : error() ? "history load failed · " + error() : "↑/↓ match · enter open · esc close"}
        </text>
      </box>
      <input
        focused
        width="100%"
        value={query()}
        onInput={setQuery}
        placeholder="Find in session"
        placeholderColor={theme.text.muted}
        backgroundColor="transparent"
        focusedBackgroundColor="transparent"
        textColor={theme.text.base}
        focusedTextColor={theme.text.base}
        cursorColor={theme.text.base}
      />
      <scrollbox ref={setScroll} flexGrow={1} maxHeight={20} scrollbarOptions={{ visible: true }}>
        <Show
          when={entries().length > 0}
          fallback={
            <text fg={theme.text.muted}>
              {query().trim() ? "No matches" : loading() ? "Loading history…" : "Type to search this session"}
            </text>
          }
        >
          <For each={entries()}>
            {(entry, index) => {
              const active = () => index() === selected()
              return (
                <box
                  ref={(node) => {
                    rows.set(entry.key, node)
                  }}
                  flexDirection="column"
                  backgroundColor={active() ? theme.background.raised.high : undefined}
                  paddingLeft={1}
                  paddingRight={1}
                >
                  <box flexDirection="row" gap={2}>
                    <text fg={active() ? theme.text.base : theme.text.muted} attributes={active() ? TextAttributes.BOLD : undefined}>
                      {messageRole(entry.message)}
                    </text>
                    <text fg={theme.text.muted}>{messageTime(entry.message)}</text>
                  </box>
                  <text fg={theme.text.base} wrapMode="word">
                    {entry.excerpt}
                  </text>
                </box>
              )
            }}
          </For>
        </Show>
      </scrollbox>
    </box>
  )
}

export function InlineTimelineSurface(props: {
  sessionID: string
  onSelect: (messageID: string) => void
  onClose: () => void
}) {
  const data = useData()
  const config = useConfig()
  const theme = useTheme()
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const loadAll = async () => {
    setLoading(true)
    setError("")
    try {
      await data.session.message.loadMore(props.sessionID, { all: true })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoading(false)
    }
  }
  onMount(() => {
    void loadAll()
  })
  const settings = createMemo(() => resolveMiniSettings(config.data))
  const options = createMemo((): DialogSelectOption<string>[] => {
    return historyMessages(data, props.sessionID)
      .flatMap((message) => {
        if (!["user", "assistant", "compaction", "shell"].includes(message.type)) return []
        const text = messageHistoryText(message, settings()).trim()
        if (!text) return []
        const compact = text.replace(/\s+/g, " ")
        return [
          {
            title: compact.slice(0, 120),
            value: message.id,
            description: messageRole(message) + " · " + compact.slice(0, 240),
            searchText: text,
            footer: messageTime(message),
          },
        ]
      })
  })
  return (
    <box width="100%" flexDirection="column" flexGrow={1}>
      <Show when={loading() || error()}>
        <box paddingLeft={2} paddingRight={2}>
          <text fg={error() ? theme.text.feedback.error.base : theme.text.muted} wrapMode="word">
            {loading() ? "Loading older history…" : "Could not load older history: " + error() + " · r retry"}
          </text>
        </box>
      </Show>
      <DialogSelect<string>
        title="Timeline"
        searchInTitle
        titlePlaceholder="Search timeline"
        options={options()}
        onCancel={props.onClose}
        onSelect={(option) => props.onSelect(option.value)}
        bindings={[
          {
            bind: "r",
            title: "Retry loading history",
            group: "Timeline",
            run: () => void loadAll(),
          },
        ]}
      />
    </box>
  )
}
