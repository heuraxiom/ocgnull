import { TextareaRenderable } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTextCursor, useTheme } from "../context/theme"
import { DialogButtons, DialogFooter, DialogHeader, DialogLayout, useDialog, type DialogSize } from "./dialog"
import { Show, createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { Spinner } from "../component/spinner"
import { useCursorStyle, useNewDesigns } from "../config"
import { useInteractivity } from "../context/interactivity"
import { useRenderer } from "@opentui/solid"

export type DialogPromptAction = {
  title: string
  /** Keymap command id, bound while the prompt input is focused and shown in the footer. */
  command: string
  /** Keymap command title, e.g. for help listings. Defaults to `title`. */
  commandTitle?: string
  onTrigger: (prompt: { setValue: (value: string) => void }) => void
}

export type DialogPromptProps = {
  title: string
  size?: DialogSize
  /** Muted line below the title, under the "new-designs" experiment. */
  subtitle?: string
  description?: () => JSX.Element
  placeholder?: string
  value?: string
  /** Mask typed and pasted values as bullets for credentials. */
  mask?: boolean
  busy?: boolean
  busyText?: string
  actions?: DialogPromptAction[]
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

export function DialogPrompt(props: DialogPromptProps) {
  const dialog = useDialog()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const textCursor = useTextCursor(theme)
  const cursorStyle = useCursorStyle()
  const newDesigns = useNewDesigns()
  const interactive = useInteractivity()
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  const keymap = Keymap.use()
  let textarea: TextareaRenderable
  const initial = props.value ?? ""
  let raw = initial
  let display = props.mask ? "•".repeat(initial.length) : initial
  let masking = false
  type MaskSnapshot = { raw: string; cursor: number }
  let undoStack: MaskSnapshot[] = []
  let redoStack: MaskSnapshot[] = []
  let pendingMaskSelection: { start: number; end: number } | undefined

  function confirm() {
    if (props.busy) return
    props.onConfirm?.(props.mask ? raw : textarea.plainText)
  }

  function maskCursor() {
    if (!textarea || textarea.isDestroyed) return raw.length
    const cell = Math.max(0, textarea.cursorOffset)
    const index = textarea.editBuffer?.cellOffsetToStringIndex?.(cell) ?? cell
    return Math.max(0, Math.min(index, raw.length))
  }

  function applyMask(nextRaw: string, cursor: number) {
    raw = nextRaw
    display = "•".repeat(raw.length)
    masking = true
    textarea.setText(display)
    textarea.cursorOffset = Math.min(cursor, display.length)
    masking = false
  }

  function rememberMaskSelection() {
    if (!props.mask || !textarea || textarea.isDestroyed) return
    const selection = textarea.getSelection()
    if (!selection || selection.end <= selection.start) return
    pendingMaskSelection = {
      start: textarea.editBuffer.cellOffsetToStringIndex(selection.start),
      end: textarea.editBuffer.cellOffsetToStringIndex(selection.end),
    }
  }

  function captureMaskSelection() {
    if (!props.mask || !textarea || textarea.isDestroyed) return
    const selection = textarea.getSelection()
    if (!selection || selection.end <= selection.start) {
      pendingMaskSelection = undefined
      return
    }
    pendingMaskSelection = {
      start: textarea.editBuffer.cellOffsetToStringIndex(selection.start),
      end: textarea.editBuffer.cellOffsetToStringIndex(selection.end),
    }
  }

  function maskChange(next: string) {
    if (!props.mask || !textarea || textarea.isDestroyed || masking) return
    const previous = display
    const previousRaw = raw
    const selection = pendingMaskSelection
    pendingMaskSelection = undefined
    if (next === previous) {
      if (!selection) return
      const start = Math.max(0, Math.min(selection.start, previousRaw.length))
      const end = Math.max(start, Math.min(selection.end, previousRaw.length))
      if (end <= start) return
      const inserted = next.slice(start, end)
      if (inserted.length !== end - start) return
      undoStack.push({ raw: previousRaw, cursor: end })
      redoStack = []
      applyMask(previousRaw.slice(0, start) + inserted + previousRaw.slice(end), start + inserted.length)
      return
    }
    const cell = Math.max(0, textarea.cursorOffset)
    const converted = textarea.editBuffer?.cellOffsetToStringIndex?.(cell) ?? cell
    const cursor = Math.max(0, Math.min(converted, next.length))
    let rawNext: string | undefined
    let rawCursor = cursor
    let previousCursor = cursor
    if (next.length < previous.length) {
      const removed = previous.length - next.length
      if (next === previous.slice(0, cursor) + previous.slice(cursor + removed)) {
        rawNext = previousRaw.slice(0, cursor) + previousRaw.slice(cursor + removed)
        previousCursor = Math.min(previousRaw.length, cursor + removed)
      }
    } else if (next.length > previous.length) {
      const inserted = next.length - previous.length
      const start = Math.max(0, cursor - inserted)
      if (next === previous.slice(0, start) + next.slice(start, cursor) + previous.slice(start)) {
        rawNext = previousRaw.slice(0, start) + next.slice(start, cursor) + previousRaw.slice(start)
        previousCursor = start
      }
    }
    if (rawNext === undefined) {
      let prefix = 0
      while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix]) prefix += 1
      let suffix = 0
      while (
        suffix < previous.length - prefix &&
        suffix < next.length - prefix &&
        previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
      )
        suffix += 1
      const inserted = next.slice(prefix, next.length - suffix)
      rawNext = previousRaw.slice(0, prefix) + inserted + previousRaw.slice(previousRaw.length - suffix)
      previousCursor = prefix
      rawCursor = prefix + inserted.length
    }
    undoStack.push({ raw: previousRaw, cursor: previousCursor })
    redoStack = []
    applyMask(rawNext, rawCursor)
  }

  function undoMasked() {
    if (!props.mask || !textarea || textarea.isDestroyed) return
    const previous = undoStack.pop()
    if (!previous) return
    redoStack.push({ raw, cursor: maskCursor() })
    applyMask(previous.raw, previous.cursor)
  }

  function redoMasked() {
    if (!props.mask || !textarea || textarea.isDestroyed) return
    const next = redoStack.pop()
    if (!next) return
    undoStack.push({ raw, cursor: maskCursor() })
    applyMask(next.raw, next.cursor)
  }

  const handle = {
    setValue(value: string) {
      raw = value
      display = props.mask ? "•".repeat(value.length) : value
      undoStack = []
      redoStack = []
      masking = true
      textarea.setText(display)
      masking = false
      textarea.gotoLineEnd()
    },
  }

  onCleanup(
    keymap.intercept(
      "key",
      ({ event, consume }) => {
        if (!props.mask || props.busy || !interactive() || !textarea || textarea.isDestroyed) return
        if (renderer.currentFocusedEditor !== textarea) return
        captureMaskSelection()
        if (keymap.matches(event, "input.undo")) {
          consume()
          undoMasked()
          return
        }
        if (keymap.matches(event, "input.redo")) {
          consume()
          redoMasked()
        }
      },
      { priority: 200 },
    ),
  )

  const extraActions = () =>
    (props.actions ?? []).map((action) => ({
      title: action.title,
      command: action.command,
      disabled: props.busy,
      onTrigger: () => action.onTrigger(handle),
    }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && !props.busy,
    // Dialog form semantics must win over the global managed textarea input layer.
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Submit dialog prompt",
        group: "Dialog",
        run: confirm,
      },
      ...(props.actions ?? []).map((action) => ({
        id: action.command,
        title: action.commandTitle ?? action.title,
        group: "Dialog",
        run: () => action.onTrigger(handle),
      })),
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.onCancel !== undefined,
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Back",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          if (!props.busy) props.onCancel?.()
        },
      },
    ],
  }))

  onMount(() => {
    dialog.setSize(props.size ?? "medium")
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (props.busy) return
      textarea.focus()
    }, 1)
    textarea.gotoLineEnd()
  })

  createEffect(() => {
    if (!textarea || textarea.isDestroyed) return
    const traits = props.busy
      ? {
          suspend: true,
          status: "BUSY",
        }
      : {}
    textarea.traits = traits
    if (props.busy) {
      textarea.blur()
      return
    }
    textarea.focus()
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={props.title}
          description={props.subtitle}
          onClose={() => {
            if (!props.busy) (props.onCancel ?? dialog.clear)()
          }}
        />
      }
      buttons={
        newDesigns() ? (
          <DialogButtons buttons={[{ label: "Submit", run: confirm }]} active={0} hints={extraActions()} />
        ) : undefined
      }
      legacyFooter={
        <Show when={!props.busy} fallback={<text fg={theme.text.muted}>processing…</text>}>
          <DialogFooter
            actions={{
              secondary: [{ title: "submit", command: "dialog.prompt.submit", onTrigger: confirm }, ...extraActions()],
            }}
          />
        </Show>
      }
    >
      <box gap={1}>
        {props.description?.()}
        <textarea
          height={1}
          wrapMode="none"
          ref={(val: TextareaRenderable) => {
            textarea = val
            setTextareaTarget(val)
          }}
          initialValue={display}
          placeholder={props.placeholder ?? "Enter text"}
          onCursorChange={rememberMaskSelection}
          onContentChange={(value) => maskChange(typeof value === "string" ? value : (textarea?.plainText ?? ""))}
          placeholderColor={theme.text.muted}
          textColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
          focusedTextColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
          cursorColor={props.busy ? theme.background.formfield.disabled : textCursor()}
          cursorStyle={cursorStyle()}
        />
        <Show when={props.busy}>
          <Spinner color={theme.text.muted}>{props.busyText ?? "Working…"}</Spinner>
        </Show>
      </box>
    </DialogLayout>
  )
}
