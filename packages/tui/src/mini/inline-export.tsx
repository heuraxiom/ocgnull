/** @jsxImportSource @opentui/solid */
import { EOL } from "node:os"
import path from "node:path"
import { mkdir, writeFile } from "node:fs/promises"
import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { withTimestampedFallback } from "@opencode/util/session-title-fallback"
import { onCleanup } from "solid-js"
import { useClipboard } from "../context/clipboard"
import { useClient } from "../context/client"
import { useConfig } from "../config"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useTuiPaths } from "../context/runtime"
import { useDialog } from "../ui/dialog"
import { DialogExportOptions } from "../ui/dialog-export-options"
import { DialogExportResult } from "../ui/dialog-export-result"
import { useToast } from "../ui/toast"
import { toolDisplayContent } from "../util/tool-display"
import { errorMessage } from "../util/error"
import { resolveMiniSettings } from "./runtime.boot"
import type { InlineSetup } from "./types"

const isInlineMediaUri = (value: unknown): value is string => typeof value === "string" && /^data:/i.test(value)
const inlineMediaPlaceholder = (mime?: string) =>
  `[inline ${mime && mime !== "application/octet-stream" ? mime : "media"}]`

function stripAttachmentMedia(file: unknown): unknown {
  if (!file || typeof file !== "object" || Array.isArray(file)) return file
  const record = file as Record<string, unknown>
  const copy: Record<string, unknown> = { ...record }
  if (typeof copy.data === "string") copy.data = ""
  if (isInlineMediaUri(copy.uri)) copy.uri = inlineMediaPlaceholder(typeof copy.mime === "string" ? copy.mime : undefined)
  if (copy.source && typeof copy.source === "object" && !Array.isArray(copy.source)) {
    const source = copy.source as Record<string, unknown>
    if (isInlineMediaUri(source.uri)) copy.source = { ...source, uri: inlineMediaPlaceholder() }
  }
  return copy
}

function stripToolContentMedia(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  let changed = false
  const next = content.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item
    const record = item as Record<string, unknown>
    if (record.type !== "file" || !isInlineMediaUri(record.uri)) return item
    changed = true
    return { ...record, uri: inlineMediaPlaceholder(typeof record.mime === "string" ? record.mime : undefined) }
  })
  return changed ? next : content
}

export function stripInlineMediaFromMessages(messages: readonly SessionMessageInfo[]): SessionMessageInfo[] {
  return messages.map((message) => {
    if (message.type === "user") {
      if (!message.files?.length) return message
      return { ...message, files: message.files.map(stripAttachmentMedia) } as SessionMessageInfo
    }
    if (message.type !== "assistant") return message
    let changed = false
    const content = message.content.map((item) => {
      if (item.type !== "tool") return item
      const state = item.state
      if (state.status === "completed") {
        const next = stripToolContentMedia(state.content)
        if (next === state.content) return item
        changed = true
        return { ...item, state: { ...state, content: next as typeof state.content } }
      }
      if (state.status === "error" && state.content) {
        const next = stripToolContentMedia(state.content)
        if (next === state.content) return item
        changed = true
        return { ...item, state: { ...state, content: next as typeof state.content } }
      }
      return item
    })
    return changed ? { ...message, content } : message
  })
}

export function formatSessionTranscript(
  session: SessionInfo,
  messages: SessionMessageInfo[],
  thinking: boolean,
  tools = true,
) {
  const body = stripInlineMediaFromMessages(messages).flatMap((message) => {
    if (message.type === "user") return [`## User\n\n${message.text}`]
    if (message.type === "shell")
      return [`## Shell\n\n\`\`\`\n$ ${message.command}\n${message.output?.output ?? ""}\n\`\`\``]
    if (message.type !== "assistant") return []
    const content = message.content.flatMap((item) => {
      if (item.type === "text") return [item.text]
      if (item.type === "reasoning") return thinking ? [`_Thinking:_\n\n${item.text}`] : []
      if (!tools) return []
      const input = typeof item.state.input === "string" ? item.state.input : JSON.stringify(item.state.input, null, 2)
      const output =
        item.state.status === "error"
          ? item.state.error.message
          : item.state.status === "streaming"
            ? ""
            : toolDisplayContent(item.state)
                .flatMap((entry) =>
                  entry.type === "text"
                    ? [entry.text]
                    : [entry.name || (isInlineMediaUri(entry.uri) ? inlineMediaPlaceholder(entry.mime) : entry.uri)],
                )
                .join("\n")
      return [`**Tool: ${item.name}**\n\n**Input:**\n\`\`\`json\n${input}\n\`\`\`\n\n${output}`]
    })
    if (content.length === 0) return []
    return [`## Assistant\n\n${content.join("\n\n")}`]
  })
  return `# ${withTimestampedFallback(session)}\n\n**Session ID:** ${session.id}\n**Created:** ${new Date(session.time.created).toLocaleString()}\n**Updated:** ${new Date(session.time.updated).toLocaleString()}\n\n---\n\n${body.join("\n\n---\n\n")}\n`
}

export function InlineExport(props: { sessionID: string; setup: InlineSetup }) {
  const dialog = useDialog()
  const client = useClient()
  const clipboard = useClipboard()
  const toast = useToast()
  const paths = useTuiPaths()
  const config = useConfig()
  const data = useData()
  const location = useLocation()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const run = async (options: {
    action: "copy" | "export"
    format: "markdown" | "json"
    location?: "project" | "temp"
    thinking: boolean
    tools: boolean
    sanitize: boolean
  }) => {
    try {
      const transcript = await client.api.experimental.session.export({
        sessionID: props.sessionID,
        sanitize: options.format === "json" ? options.sanitize : undefined,
      })
      const messages = stripInlineMediaFromMessages(transcript.messages)
      const content =
        options.format === "markdown"
          ? formatSessionTranscript(transcript.info, messages, options.thinking, options.tools)
          : JSON.stringify({ ...transcript, messages }, null, 2) + EOL
      if (options.action === "copy") {
        await clipboard.write(content)
        if (!disposed) dialog.clear()
        toast.show({ message: "Copied to clipboard", variant: "success" })
        return
      }
      const directory =
        options.location === "temp"
          ? (props.setup.paths.tmp ?? paths.state)
          : (data.session.get(props.sessionID)?.location.directory ?? location.ref?.directory ?? paths.cwd)
      const filepath = path.join(
        directory,
        `session-${crypto.randomUUID()}.${options.format === "markdown" ? "md" : "json"}`,
      )
      await mkdir(path.dirname(filepath), { recursive: true, mode: 0o700 })
      await writeFile(filepath, content, { flag: "wx", mode: 0o600 })
      if (disposed) {
        toast.show({ message: `Session exported to ${filepath}`, variant: "success" })
        return
      }
      dialog.replace(() => <DialogExportResult path={filepath} />)
    } catch (cause) {
      toast.show({ message: "Failed to export session: " + errorMessage(cause), variant: "error" })
    }
  }

  return (
    <DialogExportOptions
      defaultThinking={resolveMiniSettings(config.data).thinking === "show"}
      onConfirm={(options) => void run(options)}
      onCancel={() => dialog.clear()}
    />
  )
}
