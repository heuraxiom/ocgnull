// Shared type vocabulary for the direct interactive mode (`opencode mini`).
//
// Direct mode uses a split-footer terminal layout: immutable scrollback for the
// session transcript, and a mutable footer for prompt input, status, and
// permission/form UI. Every module in run/* shares these types to stay
// aligned on that two-lane model.
//
// Data flow through the system:
//
//   V2 events / demo actions → StreamCommit[] + FooterEvent[]
//     → stream.ts bridges to footer API
//       → footer.ts queues commits and patches the footer view
//         → OpenTUI split-footer renderer writes to terminal
import type {
  FormAnswer,
  FormInfo,
  OpenCodeClient,
  LocationGetOutput,
  LocationRef,
  PermissionRequest,
  ReferenceListOutput,
  SessionMessageAssistantTool,
} from "@opencode/client/promise"
import type { Config } from "../config"
import type { Todo } from "../util/todo"
import type { CliRenderer } from "@opentui/core"
import type { SessionInbox } from "@opencode/schema/session-inbox"

export type RunFilePart = {
  type: "file"
  url: string
  filename: string
  mime: string
}

type PromptModel = { providerID: string; modelID: string }

export type RunPromptPart =
  | {
      type: "file"
      url: string
      filename?: string
      mime?: string
      description?: string
      source?: {
        type: string
        text: { start: number; end: number; value: string }
        [key: string]: unknown
      }
    }
  | { type: "agent"; name: string; source?: { start: number; end: number; value: string } }
  | { type: "skill"; id: string; source?: { start: number; end: number; value: string } }

export type RunCommand = {
  name: string
  description?: string
  source?: string
}

type RunProviderModel = {
  name?: string
  cost?: {
    input: number
  }
  limit?: {
    context: number
  }
  status?: string
  variants?: Record<string, unknown>
}

export type RunProvider = {
  id: string
  name: string
  models: Record<string, RunProviderModel>
}

export type RunDelivery = SessionInbox.Delivery

export type RunPastedText = {
  text: string
  source: {
    start: number
    end: number
    text: string
  }
}

export type RunPrompt = {
  messageID?: string
  text: string
  parts: RunPromptPart[]
  pasted?: RunPastedText[]
  delivery?: RunDelivery
  mode?: "shell"
  command?: {
    name: string
    arguments: string
    source?: string
  }
}

export type FooterQueuedPrompt = {
  messageID: string
  prompt: RunPrompt
  delivery: RunDelivery
  skills?: ReadonlyArray<{ id: string; name: string }>
}

export type QueuedPromptAction = "steer" | "queue" | "cancel"

export type RunAgent = {
  id: string
  name: string
  description?: string
  color?: string
  mode: "subagent" | "primary" | "all"
  hidden: boolean
}

export type RunReference = ReferenceListOutput["data"][number]

export type RunSkill = {
  id: string
  name: string
  description?: string
}

export type RunInput = {
  sdk: OpenCodeClient
  location: LocationGetOutput
  agent: string | undefined
  model: PromptModel | undefined
  variant: string | undefined
  files: RunFilePart[]
  demo?: boolean
}

export type MiniHostPaths = {
  home: string
  state?: string
  config?: string
  data?: string
  cache?: string
  tmp?: string
  log?: string
}

export type MiniApp = {
  name: string
  version: string
  channel: string
  highlights?: ReadonlyArray<{ readonly title: string; readonly body: string }>
}

export type MiniServerService = {
  reconnect(signal: AbortSignal): Promise<{
    api: OpenCodeClient
    url?: string
    headers?: Record<string, string>
  }>
  restart?(): Promise<void>
}

export type MiniServer = {
  url?: string
  headers?: Record<string, string>
  local?: boolean
  service?: MiniServerService
}

export type MiniHost = {
  version: string
  terminal: {
    stdin: NodeJS.ReadStream
  }
  platform: NodeJS.Platform
  stdout: {
    write(value: string): void
  }
  files: {
    readText(url: string): Promise<string>
  }
  editor: {
    open(input: {
      value: string
      cwd: string
      renderer: CliRenderer
      stdin: NodeJS.ReadStream
    }): Promise<string | undefined>
  }
  paths: MiniHostPaths
  app?: MiniApp
  server?: MiniServer
  environment?: {
    variables?: Readonly<Record<string, string>>
    localServer?: boolean
  }
  auto?: boolean
  signals: {
    sigint: {
      subscribe(listener: () => void): () => void
    }
    sigusr2: {
      subscribe(listener: () => void): () => void
    }
  }
  startup: {
    showTiming: boolean
    now(): number
  }
  diagnostics: {
    trace?: {
      write(type: string, data?: unknown): void
    }
  }
  preferences: {
    resolveVariant(model: RunInput["model"]): Promise<string | undefined>
    saveVariant(model: RunInput["model"], variant: string | undefined): Promise<void>
  }
}

export type InlineRoute =
  | { type: "session"; sessionID: string; prompt?: RunPrompt }
  | { type: "home"; location?: LocationRef; prompt?: RunPrompt }

export type InlineSelection = {
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string | undefined
}

export type InlinePromptInput = {
  text?: string
  skill?: string
  mode?: "normal" | "shell"
  prompt?: RunPrompt
  append?: boolean
}

export type InlineToast = {
  title?: string
  message: string
  variant?: "info" | "success" | "warning" | "error"
  duration?: number
}

export type InlineSessionMatch = {
  id: string
  title: string
  directory: string
  project?: string
  archived: boolean
}

export type InlineController = {
  open(name: string, props?: Record<string, unknown>): boolean
  resolveSession(query: string): Promise<InlineSessionMatch | undefined>
  openSession(sessionID: string): void
  close(): void
  command(name: string, args: string): boolean | Promise<boolean>
  dispatch(id: string, input?: string): void
  notify(input: InlineToast): void
  attention(input: {
    title?: string
    message: string
    notification?: boolean
    sound?: "default" | "question" | "permission" | "error" | "done" | "subagent_done"
  }): Promise<void>
  appendPrompt(prompt: InlinePromptInput): void
  clearPrompt(): void
  setRoute(route: InlineRoute): void
  setSelection(selection: InlineSelection): void
  getConfig(): Config.Resolved | undefined
}

export type InlineConfigService = {
  readonly path?: string
  readonly get: () => Promise<Config.Info>
  readonly update: (update: (draft: any) => void) => Promise<Config.Info>
}

export type InlineSetup = {
  sdk: OpenCodeClient
  server: MiniServer
  directory: string
  app: MiniApp
  paths: {
    cwd: string
    home: string
    state: string
    worktree: string
    config: string
    tmp?: string
  }
  environment?: {
    variables?: Readonly<Record<string, string>>
    localServer?: boolean
  }
  config: Config.Resolved
  configService?: InlineConfigService
  auto?: boolean
  onNavigate: (route: InlineRoute) => boolean | void | Promise<boolean | void>
  onSelection: (selection: InlineSelection) => void
  onExitRequest?: () => boolean
  onPromptSubmit?: () => void
  onReplay?: () => void
  onConfigChange?: (config: Config.Resolved) => void
  registerConfigUpdater?: (fn: (update: (draft: any) => void) => Promise<Config.Info>) => void
  registerEditorContext?: (fn: () => { text: string; sent: () => void } | undefined) => void
  onPromptHistory?: (api: { entries: () => RunPrompt[]; append: (prompt: RunPrompt) => void }) => void
  onEditorContextLabel?: (label: string | undefined) => void
  onSessionTitle?: (title?: string) => void
  onSessionLocation?: (location: LocationRef) => void
  onPromptInsert?: (prompt: InlinePromptInput) => void
  onPromptClear?: () => void
  onSessionDraft?: (sessionID: string, prompt: RunPrompt) => void
  onEditorContextPending?: (pending: boolean) => void
  onOverlayChange?: (open: boolean) => void
  onGoalStatus?: (goal?: string) => void
}

// The semantic role of a scrollback entry. Maps 1:1 to theme colors.
export type EntryKind = "system" | "user" | "assistant" | "reasoning" | "tool" | "error"

// Whether the assistant is actively processing a turn.
type FooterPhase = "idle" | "running"

// Full snapshot of footer status bar state. Every update replaces the whole
// object in the SolidJS signal so the view re-renders atomically.
export type FooterState = {
  phase: FooterPhase
  status: string
  notice: string
  model: string
  usage: { tokens: number; percent?: number; cost?: number } | undefined
  tps?: number
  first: boolean
  interrupt: number
  exit: number
  goal?: string
}

// A partial update to FooterState. The footer merges this onto the current state.
export type FooterPatch = Partial<FooterState>

export type TurnSummary = {
  agent: string
  model: string
  duration: string
}

export type ScrollbackOptions = {
  suppressBackgrounds?: boolean
  shellOutput?: boolean
  mono?: boolean
  // The session.markdown setting; defaults to rendered.
  markdown?: "source" | "rendered"
}

type ToolCodeSnapshot = {
  kind: "code"
  title: string
  content: string
  file?: string
}

type ToolDiffSnapshot = {
  kind: "diff"
  items: Array<{
    title: string
    diff: string
    file?: string
    deletions?: number
  }>
}

type ToolTaskSnapshot = {
  kind: "task"
  title: string
  rows: string[]
  tail: string
}

type ToolTodoSnapshot = {
  kind: "todo"
  items: Todo[]
}

type ToolQuestionSnapshot = {
  kind: "question"
  items: Array<{
    question: string
    answer: string
  }>
  tail: string
}

export type ToolSnapshot =
  | ToolCodeSnapshot
  | ToolDiffSnapshot
  | ToolTaskSnapshot
  | ToolTodoSnapshot
  | ToolQuestionSnapshot

type MiniToolState =
  | {
      status: "completed"
      input: Record<string, unknown>
      output: string
      title?: string
      metadata?: Record<string, unknown>
      time: { start: number; end: number }
    }
  | {
      status: "error"
      input: Record<string, unknown>
      error: string
      metadata?: Record<string, unknown>
      time: { start: number; end: number }
    }

// Retained only for the noninteractive run JSON/V1 compatibility boundary.
// Interactive Mini commits carry SessionMessageAssistantTool directly.
export type MiniToolPart = {
  partID: string
  sessionID: string
  messageID: string
  type?: "tool"
  id: string
  tool: string
  state: MiniToolState
}

export type MiniPermissionRequest = PermissionRequest & {
  tool?: SessionMessageAssistantTool
}

export type MiniFormRequest = FormInfo & {
  location?: LocationRef
}

export type EntryLayout = "inline" | "block"

export type RunEntryBody =
  | { type: "none" }
  | { type: "text"; content: string }
  | { type: "code"; content: string; filetype?: string }
  | { type: "markdown"; content: string }
  | { type: "structured"; snapshot: ToolSnapshot }

// Which interactive surface the footer is showing. Only one view is active at
// a time. The transport drives transitions: when a permission arrives the view
// switches to "permission", and when the permission resolves it falls back to
// "prompt".
export type FooterView =
  | { type: "prompt" }
  | { type: "permission"; request: MiniPermissionRequest }
  | { type: "form"; request: MiniFormRequest }

export type FooterPromptRoute =
  | { type: "composer" }
  | { type: "queued-menu" }
  | { type: "subagent-menu" }
  | { type: "subagent"; sessionID: string }
  | { type: "command" }
  | { type: "agent" }
  | { type: "model" }
  | { type: "variant" }
  | { type: "settings" }

export type FooterSubagentTab = {
  sessionID: string
  label: string
  description: string
  status: "running" | "completed" | "cancelled" | "error"
  title?: string
}

export type FooterSubagentDetail = {
  commits: StreamCommit[]
}

export type FooterSubagentState = {
  tabs: FooterSubagentTab[]
  details: Record<string, FooterSubagentDetail>
  permissions: MiniPermissionRequest[]
  forms: MiniFormRequest[]
}

// Typed messages sent to RunFooter.event(). The prompt queue and stream
// transport both emit these to update footer state without reaching into
// internal signals directly.
export type FooterEvent =
  | {
      type: "history"
      history: RunPrompt[]
    }
  | {
      type: "agent"
      agent: string | undefined
    }
  | {
      type: "catalog"
      agents: RunAgent[]
      references: RunReference[]
      skills?: RunSkill[]
      commands?: RunCommand[]
    }
  | {
      type: "models"
      providers: RunProvider[]
    }
  | {
      type: "variants"
      variants: string[]
      current: string | undefined
    }
  | {
      type: "queued.prompts"
      prompts: FooterQueuedPrompt[]
    }
  | {
      type: "first"
      first: boolean
    }
  | {
      type: "model"
      model: string
      selection: NonNullable<RunInput["model"]>
    }
  | { type: "turn.send" }
  | { type: "turn.idle" }
  | {
      type: "turn.duration"
      duration: string
    }
  | {
      type: "stream.patch"
      patch: FooterPatch
    }
  | {
      type: "stream.view"
      view: FooterView
    }
  | {
      type: "stream.subagent"
      state: FooterSubagentState
    }

export type PermissionReply = Parameters<OpenCodeClient["permission"]["reply"]>[0]

export type FormReply = {
  sessionID: string
  formID: string
  answer: FormAnswer
  location?: LocationRef
}

export type FormCancel = {
  sessionID: string
  formID: string
  location?: LocationRef
}

export type RunTuiConfig = Pick<
  Config.Resolved,
  "keybinds" | "leader" | "theme" | "mini" | "prompt" | "session" | "cursor" | "animations"
>

export type MiniSettings = {
  thinking: "show" | "hide"
  tools: "show" | "collapsed" | "hide"
  shell_output: "show" | "hide"
  turn_summary: "show" | "hide"
  footer: "show" | "hide"
  splash: "show" | "hide"
  work_spinner: Config.MiniWorkSpinner
  mono: boolean
  scrollback: "windowed" | "full"
  grouping: "auto" | "none"
  markdown: "rendered" | "source"
  tps: boolean
}

export type MiniVerbosity = "quiet" | "default" | "everything"

export type MiniSettingChange =
  | {
      [Key in keyof MiniSettings]: { key: Key; value: MiniSettings[Key] }
    }[keyof MiniSettings]
  | { key: "verbosity"; value: MiniVerbosity }

// Lifecycle phase of a scrollback entry. "start" opens the entry, "progress"
// appends content (coalesced in the footer queue), "final" closes it.
type StreamPhase = "start" | "progress" | "final"

type StreamSource = "assistant" | "reasoning" | "tool" | "system"

type StreamToolState = "running" | "completed" | "error"

// A single append-only commit to scrollback. The transport produces these from
// V2 events, and RunFooter.append() queues them for the next
// microtask flush. Once flushed, they become immutable terminal scrollback
// rows -- they cannot be rewritten.
export type StreamCommit = {
  kind: EntryKind
  text: string
  image?: string
  phase: StreamPhase
  source: StreamSource
  compaction?: true
  summary?: TurnSummary
  messageID?: string
  partID?: string
  tool?: string
  directory?: string
  part?: SessionMessageAssistantTool
  interrupted?: boolean
  toolState?: StreamToolState
  toolError?: string
  shell?: {
    command: string
  }
  collapsed?: boolean
  group?: {
    id: string
    kind: "exploration" | "instructions"
    label: string
    expanded: boolean
  }
  instruction?: {
    paths: string[]
  }
}

export type LocalReplayRow = {
  commit: StreamCommit
}

// The public contract between the stream transport / prompt queue and
// the footer. RunFooter implements this. The transport and queue never
// touch the renderer directly -- they go through this interface.
export type FooterApi = {
  readonly isClosed: boolean
  readonly inline?: InlineController
  onPrompt(fn: (input: RunPrompt) => void): () => void
  onClose(fn: () => void): () => void
  event(next: FooterEvent): void
  append(commit: StreamCommit): void
  idle(): Promise<void>
  close(): void
  destroy(): void
  setInlineRoute?(route: InlineRoute): void
  setInlineSelection?(selection: InlineSelection): void
  setInlineConfig?(config: Config.Resolved): void
  setConfig?(config: Config.Resolved): Promise<void> | void
  appendPrompt?(prompt: InlinePromptInput): void
  getPrompt?(): RunPrompt | undefined
  getPromptCursor?(): number | undefined
  replacePrompt?(prompt: RunPrompt, cursor?: number): void
  submitPrompt?(): void
  setPromptHistory?(api: { entries: () => RunPrompt[]; append: (prompt: RunPrompt) => void } | undefined): void
  setEditorContextLabel?(label: string | undefined): void
}
