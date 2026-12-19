// Plain replay context and resume instructions are committed to terminal history.
import {
  BoxRenderable,
  TextAttributes,
  TextRenderable,
  StyledText,
  fg,
  type ScrollbackRenderContext,
  type ScrollbackSnapshot,
  type ScrollbackWriter,
} from "@opentui/core"
import { Locale } from "../util/locale"
import { stringWidth } from "../util/string-width"
import stripAnsi from "strip-ansi"
import { monoTruncate } from "./mono"
import type { RunSplashTheme } from "./theme"

const SPLASH_TITLE_LIMIT = 50
const SPLASH_TITLE_FALLBACK = "Untitled session"

type SplashInput = {
  title: string | undefined
  session_id: string
  mono?: boolean
}

type SplashWriterInput = SplashInput & {
  theme: RunSplashTheme
  showSession?: boolean
}

export type SplashMeta = {
  title: string
  session_id: string
}

function title(text: string | undefined, mono = false): string {
  if (!text) {
    return SPLASH_TITLE_FALLBACK
  }

  let value = ""
  let gap = false
  for (const char of stripAnsi(text).trim()) {
    if (char === " " || char === "\n" || char === "\r" || char === "\t") {
      gap = true
      continue
    }

    if (gap && value.length > 0) {
      value += " "
    }

    value += char
    gap = false
  }

  if (!value) {
    return SPLASH_TITLE_FALLBACK
  }

  return mono ? monoTruncate(value, SPLASH_TITLE_LIMIT, true) : Locale.truncateWidth(value, SPLASH_TITLE_LIMIT)
}

function buildExit(input: SplashWriterInput, ctx: ScrollbackRenderContext): ScrollbackSnapshot {
  const width = Math.max(1, ctx.width)
  const meta = splashMeta(input)
  const session = "Session  "
  const label = "Continue "
  const command = `ocgnull -s ${meta.session_id}`
  const wide = stringWidth(label + command) <= width
  const showSession = wide && input.showSession !== false
  const commandHeight = wide ? 1 : Math.ceil(stringWidth(command) / width)
  const commandTop = showSession ? 2 : 1
  const height = commandTop + commandHeight
  const root = new BoxRenderable(ctx.renderContext, {
    width,
    height,
    backgroundColor: input.theme.leftShadow,
  })

  function write(text: string, top: number, left: number, emphasis: boolean, rows = 1) {
    root.add(
      new TextRenderable(ctx.renderContext, {
        position: "absolute",
        left,
        top,
        width: emphasis ? width - left : stringWidth(text),
        height: rows,
        wrapMode: rows > 1 ? "char" : "none",
        content: text,
        fg: emphasis ? input.theme.right : input.theme.left,
        bg: input.theme.leftShadow,
        attributes: emphasis ? TextAttributes.BOLD : undefined,
      }),
    )
  }

  if (showSession) {
    write(session, 1, 0, false)
    write(meta.title, 1, session.length, true)
  }
  if (wide) write(label, commandTop, 0, false)
  write(command, commandTop, wide ? label.length : 0, true, commandHeight)

  return {
    root,
    width,
    height,
    rowColumns: width,
    startOnNewLine: true,
    trailingNewline: false,
  }
}

export function splashMeta(input: SplashInput): SplashMeta {
  return {
    title: title(input.title, input.mono),
    session_id: input.session_id,
  }
}

export function entrySplash(input: {
  version: string
  detail?: string
  mono?: boolean
  theme: RunSplashTheme
}): ScrollbackWriter {
  return (ctx) => {
    const width = Math.max(1, ctx.width)
    const layout = entrySplashLayout({ ...input, width })
    const root = new BoxRenderable(ctx.renderContext, {
      width,
      height: 2,
      paddingTop: 1,
      backgroundColor: input.theme.leftShadow,
      flexDirection: "row",
      overflow: "hidden",
    })
    root.add(
      new TextRenderable(ctx.renderContext, {
        content: new StyledText([fg(input.theme.right)(layout.label), fg(input.theme.left)(layout.metadata)]),
        width,
        height: 1,
        bg: input.theme.leftShadow,
        wrapMode: "none",
      }),
    )
    return { root, width, height: 2, rowColumns: width, startOnNewLine: true, trailingNewline: false }
  }
}

export function entrySplashLayout(input: { width: number; version: string; detail?: string; mono?: boolean }) {
  const detail = stripAnsi(input.detail ?? "").replace(/[\r\n\t]+/g, " ")
  const segments = detail.split(/[/\\]/).filter(Boolean)
  const leaf = segments.at(-1) ?? detail
  const separator = input.mono ? " - " : " · "
  const ellipsis = input.mono ? "..." : "…"
  const slash = detail.includes("\\") ? "\\" : "/"
  const paths = segments
    .slice(1)
    .map((_, index) => ellipsis + slash + segments.slice(index + 1).join(slash))
    .reverse()
    .filter((path) => stringWidth(path) < stringWidth(detail))
  let layout = { label: "", version: "", path: "", metadata: "" }
  const stages = [
    ...(leaf ? [{ path: leaf }] : []),
    ...(input.version ? [{ version: input.version }] : []),
    ...paths.concat(detail ? [detail] : []).map((path) => ({ path })),
  ]
  // Stop at the first non-fitting stage instead of backfilling lower-priority metadata.
  for (const stage of stages) {
    const next = { ...layout, ...stage }
    const metadata = next.version ? `${next.path ? separator : ""}v${next.version}` : ""
    if (stringWidth(next.path + metadata) > input.width) break
    layout = { ...next, label: next.path, metadata }
  }
  return layout
}

export function exitSplash(input: SplashWriterInput): ScrollbackWriter {
  return (ctx) => buildExit(input, ctx)
}
