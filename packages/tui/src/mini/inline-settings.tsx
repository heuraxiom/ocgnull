/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, onMount } from "solid-js"
import { Config, useConfig } from "../config"
import { useThemes } from "../context/theme"
import { useDialog, type DialogContext } from "../ui/dialog"
import { DialogSelect, DialogSelectChoice } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { DialogThemeList, themeLabel } from "../component/dialog-theme-list"
import { resolveMiniSettings } from "./runtime.boot"
import { matchMiniVerbosity, verbosityChange, verbosityLabel, verbosityPreset } from "./verbosity"

export type InlineSetting = {
  title: string
  category: string
  path: string[]
  description: string
  default: unknown
  values?: readonly unknown[]
  labels?: readonly string[]
  step?: number
  min?: number
  max?: number
  format?: (value: unknown) => string
  keywords?: readonly string[]
  verbosity?: boolean
  open?: (dialog: DialogContext) => void
}

export const INLINE_SETTINGS: InlineSetting[] = [
  {
    title: "Theme",
    category: "Appearance",
    path: ["theme", "name"],
    description: "Color theme used across the interface",
    default: "ocgnull",
    format: (value) => themeLabel(String(value)),
    keywords: ["color scheme", "colors"],
    open: (dialog) =>
      dialog.replace(() => <DialogThemeList onClose={() => dialog.replace(() => <InlineSettingsSurface />)} />),
  },
  {
    title: "Color mode",
    category: "Appearance",
    path: ["theme", "mode"],
    description: "Dark or light variant, or follow the system",
    default: "system",
    values: ["system", "dark", "light"],
    keywords: ["dark mode", "light mode", "system theme"],
  },
  {
    title: "Animations",
    category: "Appearance",
    path: ["animations"],
    description: "Whether spinners and transitions animate",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["motion", "effects"],
  },
  {
    title: "New session location",
    category: "Session",
    path: ["session", "new_location"],
    description: "Directory new sessions start in",
    default: "launch",
    values: ["launch", "inherit"],
    labels: ["launch directory", "active session"],
    keywords: ["directory", "cwd", "inherit"],
  },
  {
    title: "Permissions",
    category: "Session",
    path: ["session", "permissions"],
    description: "Whether permission requests ask you or auto accept",
    default: "prompt",
    values: ["prompt", "autoaccept"],
    labels: ["prompt", "auto accept"],
    keywords: ["approve", "accept", "permission requests"],
  },
  {
    title: "Verbosity",
    category: "Transcript",
    path: [],
    description: "Preset over thinking, tools, shell output, turn summary, and footer details",
    default: "custom",
    verbosity: true,
    keywords: ["quiet", "default", "everything", "custom", "detail"],
  },
  {
    title: "Thinking",
    category: "Transcript",
    path: ["mini", "thinking"],
    description: "Show or hide model reasoning inline",
    default: "show",
    values: ["show", "hide"],
    keywords: ["reasoning", "chain of thought"],
  },
  {
    title: "Tools",
    category: "Transcript",
    path: ["mini", "tools"],
    description: "Show, collapse, or hide tool calls inline",
    default: "hide",
    values: ["show", "collapsed", "hide"],
    keywords: ["tool calls", "activity", "work", "steps", "intermediate"],
  },
  {
    title: "Shell output",
    category: "Transcript",
    path: ["mini", "shell_output"],
    description: "Show or hide raw shell tool output",
    default: "hide",
    values: ["show", "hide"],
    keywords: ["shell", "command", "output"],
  },
  {
    title: "Turn summary",
    category: "Transcript",
    path: ["mini", "turn_summary"],
    description: "Show or hide the agent, model, and duration summary",
    default: "show",
    values: ["show", "hide"],
    keywords: ["summary", "duration", "usage"],
  },
  {
    title: "Footer details",
    category: "Transcript",
    path: ["mini", "footer"],
    description: "Show or hide activity, model, usage, and context details in the footer",
    default: "show",
    values: ["show", "hide"],
    keywords: ["statusline", "footer"],
  },
  {
    title: "Session details",
    category: "Transcript",
    path: ["mini", "splash"],
    description: "Show session details on replay and a resume command on exit",
    default: "show",
    values: ["show", "hide"],
    keywords: ["splash", "details", "resume"],
  },
  {
    title: "History scrollback",
    category: "Transcript",
    path: ["mini", "scrollback"],
    description: "Windowed loads the newest messages; full loads the entire session history",
    default: "windowed",
    values: ["windowed", "full"],
    keywords: ["history", "replay", "full", "windowed"],
  },
  {
    title: "History replay",
    category: "Transcript",
    path: ["mini", "replay"],
    description: "Render session history on resume, switch, and resize",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["replay", "history", "restore"],
  },
  {
    title: "Replay limit",
    category: "Transcript",
    path: ["mini", "replay_limit"],
    description: "Maximum number of newest messages restored in windowed mode",
    default: 200,
    step: 50,
    min: 1,
    max: 10000,
    format: (value) => `${value} messages`,
    keywords: ["replay window", "history limit", "messages"],
  },
  {
    title: "Group related activity",
    category: "Transcript",
    path: ["mini", "grouping"],
    description: "Group exploration and instruction runs automatically or render each item separately",
    default: "auto",
    values: ["auto", "none"],
    keywords: ["grouping", "groups", "exploration"],
  },
  {
    title: "Markdown",
    category: "Transcript",
    path: ["mini", "markdown"],
    description: "Render Markdown or show its source",
    default: "rendered",
    values: ["rendered", "source"],
    keywords: ["syntax", "concealment", "rendering"],
  },
  {
    title: "Tokens per second",
    category: "Transcript",
    path: ["mini", "tps"],
    description: "Show output tokens per second while the model streams",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["tps", "throughput", "speed"],
  },
  {
    title: "ASCII monochrome",
    category: "Terminal",
    path: ["mini", "mono"],
    description: "Use monochrome ASCII output",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["mono", "monochrome", "ascii", "legacy"],
  },
  {
    title: "Work spinner",
    category: "Terminal",
    path: ["mini", "work_spinner"],
    description: "Work spinner animation in the Mini footer",
    default: "block-soft-slide",
    values: Config.MiniWorkSpinner.literals,
    format: (value) => String(value).replace("block-", "").replaceAll("-", " "),
    keywords: ["spinner", "animation"],
  },
  {
    title: "Editor context",
    category: "Input",
    path: ["prompt", "editor"],
    description: "Whether your editor's selection is added to prompts",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["file context", "prompt context", "editor selection"],
  },
  {
    title: "Large pastes",
    category: "Input",
    path: ["prompt", "paste"],
    description: "Whether large pastes are summarized or shown in full",
    default: "compact",
    values: ["compact", "full"],
    keywords: ["paste summary", "clipboard"],
  },
  {
    title: "Shortcut hints",
    category: "Input",
    path: ["prompt", "hints"],
    description: "Whether shortcut hints are shown under the prompt",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["footer hints", "keybind hints"],
  },
  {
    title: "Leader timeout",
    category: "Input",
    path: ["leader", "timeout"],
    description: "How long the leader key waits for the next key",
    default: 2000,
    step: 250,
    min: 250,
    max: 10000,
    format: (value) => `${value} ms`,
    keywords: ["leader key", "shortcut timeout"],
  },
  {
    title: "Diff source",
    category: "Diffs",
    path: ["diffs", "source"],
    description: "Initial diff source when the viewer opens",
    default: "branch",
    values: ["branch", "committed", "working", "turn"],
    keywords: ["diff", "branch", "uncommitted", "turn"],
  },
  {
    title: "Diff layout",
    category: "Diffs",
    path: ["diffs", "view"],
    description: "Whether diffs are side by side or in one column",
    default: "auto",
    values: ["auto", "split", "unified"],
    keywords: ["diff layout", "split diff", "unified diff"],
  },
  {
    title: "Diff wrapping",
    category: "Diffs",
    path: ["diffs", "wrap"],
    description: "Whether long lines in diffs wrap",
    default: "word",
    values: ["word", "none"],
    keywords: ["diff wrap", "word wrap", "line wrap"],
  },
  {
    title: "Diff file tree",
    category: "Diffs",
    path: ["diffs", "tree"],
    description: "Whether a file tree is shown next to diffs",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["diff files"],
  },
  {
    title: "Diff single patch",
    category: "Diffs",
    path: ["diffs", "single"],
    description: "Whether diffs show one file at a time",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["one file", "selected file"],
  },
  {
    title: "Notifications",
    category: "Alerts",
    path: ["attention", "notifications"],
    description: "Whether to notify when a session needs attention",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["system notifications", "desktop notifications", "alerts"],
  },
  {
    title: "Sounds",
    category: "Alerts",
    path: ["attention", "sound"],
    description: "Whether a sound plays when a session needs attention",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["audio", "sound effects", "alerts"],
  },
  {
    title: "Volume",
    category: "Alerts",
    path: ["attention", "volume"],
    description: "Volume of alert sounds",
    default: 0.4,
    step: 0.1,
    min: 0,
    max: 1,
    format: (value) => `${Math.round(Number(value) * 100)}%`,
    keywords: ["sound volume", "audio volume"],
  },
  {
    title: "Release highlights",
    category: "Alerts",
    path: ["highlights"],
    description: "Whether release highlights are shown after an update",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["what's new", "changelog", "release notes"],
  },
  {
    title: "Window title",
    category: "Terminal",
    path: ["terminal", "title"],
    description: "Whether the window title shows the current session",
    default: true,
    values: [true, false],
    labels: ["on", "off"],
    keywords: ["terminal title", "tab title"],
  },
  {
    title: "Copy behavior",
    category: "Terminal",
    path: ["terminal", "copy"],
    description: "Manual copy commands always work; terminal-native selection copies without mouse capture",
    default: process.platform === "win32" ? "manual" : "select",
    values: ["manual", "select"],
    keywords: ["selection", "clipboard"],
  },
  {
    title: "Developer tools",
    category: "Developer",
    path: ["debug", "devtools"],
    description: "Developer diagnostics surface",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["debug bar", "developer tools"],
  },
  {
    title: "Timing diagnostics",
    category: "Developer",
    path: ["debug", "timing"],
    description: "Show time-to-first-draw diagnostics",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["timing", "ttfd", "debug"],
  },
  {
    title: "Turn token diagnostics",
    category: "Developer",
    path: ["debug", "turn_tokens"],
    description: "Show per-turn token usage diagnostics",
    default: false,
    values: [false, "verbose", true],
    labels: ["off", "verbose", "on"],
    keywords: ["tokens", "debug", "turn"],
  },
  {
    title: "Experiment: session find",
    category: "Developer",
    path: ["experimental", "session-find"],
    description: "Enable find in session",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["experimental", "find", "search"],
  },
  {
    title: "Experiment: client MCP",
    category: "Developer",
    path: ["experimental", "client-mcp"],
    description: "Expose active-session terminal tools to client MCP",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["experimental", "mcp", "terminal"],
  },
  {
    title: "Experiment: new designs",
    category: "Developer",
    path: ["experimental", "new-designs"],
    description: "Enable redesigned dialog presentation",
    default: false,
    values: [false, true],
    labels: ["off", "on"],
    keywords: ["experimental", "dialog", "design"],
  },
]

function getPath(object: unknown, path: string[]): unknown {
  return path.reduce<unknown>((result, key) => {
    if (!result || typeof result !== "object") return undefined
    return (result as Record<string, unknown>)[key]
  }, object)
}

function setPath(draft: Record<string, unknown>, path: string[], value: unknown) {
  const parent = path.slice(0, -1).reduce<Record<string, unknown>>((result, key) => {
    if (!result[key] || typeof result[key] !== "object") result[key] = {}
    return result[key] as Record<string, unknown>
  }, draft)
  parent[path.at(-1)!] = value
}

function settingIndex(value: string | undefined) {
  if (!value) return 0
  const index = INLINE_SETTINGS.findIndex(
    (setting) =>
      setting.title === value ||
      `${setting.category} · ${setting.title}` === value ||
      setting.path.join(".") === value,
  )
  return Math.max(0, index)
}

export function InlineSettingsSurface(props: { initialSetting?: string } = {}) {
  const config = useConfig()
  const themes = useThemes()
  const dialog = useDialog()
  const toast = useToast()
  const [selected, setSelected] = createSignal(settingIndex(props.initialSetting))
  const [saving, setSaving] = createSignal(false)

  onMount(() => {
    dialog.setSize("large")
    dialog.setFit(true)
  })

  const resolvedMini = createMemo(() => resolveMiniSettings(config.data))

  const value = (setting: InlineSetting): unknown => {
    if (setting.verbosity) return verbosityLabel(matchMiniVerbosity(resolvedMini()))
    if (setting.path.join(".") === "theme.name") return themes.selected
    if (setting.path[0] === "mini" && setting.path[1]) {
      const key = setting.path[1]
      if (key === "replay_limit") return config.data.mini?.replay_limit ?? setting.default
      if (key === "replay") return config.data.mini?.replay ?? setting.default
      const resolved = resolvedMini() as unknown as Record<string, unknown>
      if (key in resolved) return resolved[key]
    }
    return getPath(config.data, setting.path) ?? setting.default
  }

  const values = (setting: InlineSetting): readonly unknown[] | undefined => {
    if (setting.path.join(".") === "theme.name") {
      return Object.keys(themes.all()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    }
    return setting.values
  }

  const display = (setting: InlineSetting) => {
    const current = value(setting)
    if (setting.format) return setting.format(current)
    const index = setting.values?.indexOf(current)
    if (setting.path.join(".") === "theme.name") return themeLabel(String(current))
    return index === undefined || index < 0 ? String(current) : (setting.labels?.[index] ?? String(current))
  }

  const options = createMemo(() =>
    INLINE_SETTINGS.map((setting, index) => ({
      title: setting.title,
      category: setting.category,
      searchText: setting.keywords?.join(" "),
      footer: <DialogSelectChoice value={display(setting)} active={selected() === index} open={setting.open !== undefined} />,
      footerOverhang: 2,
      detail: setting.description,
      value: index,
    })),
  )

  async function change(direction: number, index = selected()) {
    if (saving()) return
    const setting = INLINE_SETTINGS[index]
    if (!setting) return
    setSaving(true)
    try {
      if (setting.verbosity) {
        const change = verbosityChange(resolvedMini(), direction < 0 ? -1 : 1)
        if (!change || change.key !== "verbosity") return
        const preset = verbosityPreset(change.value)
        await config.update((draft) => {
          if (!draft.mini || typeof draft.mini !== "object") draft.mini = {}
          Object.assign(draft.mini, preset)
        })
        return
      }
      const current = value(setting)
      const choices = values(setting)
      const next = choices
        ? choices[(Math.max(0, choices.indexOf(current)) + direction + choices.length) % choices.length]
        : Math.min(setting.max!, Math.max(setting.min!, Number(current) + direction * setting.step!))
      if (next === current) return
      await config.update((draft) => {
        setPath(draft as Record<string, unknown>, setting.path, next)
      })
    } catch (error) {
      toast.show({ variant: "error", message: error instanceof Error ? error.message : String(error) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <DialogSelect
      title="Settings"
      searchInTitle
      titlePlaceholder="Search settings"
      options={options()}
      current={props.initialSetting !== undefined ? settingIndex(props.initialSetting) : undefined}
      preserveSelection
      filterThreshold={0.7}
      onMove={(option) => setSelected(option.value)}
      onSelect={(option) => {
        const setting = INLINE_SETTINGS[option.value]
        if (setting?.open) return setting.open(dialog)
        void change(1, option.value)
      }}
      footerHints={[{ title: "change", label: "←/→" }]}
      bindings={[
        { bind: "left", title: "Previous value", group: "Settings", run: () => void change(-1) },
        { bind: "right", title: "Next value", group: "Settings", run: () => void change(1) },
      ]}
    />
  )
}
