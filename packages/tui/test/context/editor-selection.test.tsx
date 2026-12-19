/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import {
  editorContextFileLabel,
  editorSelectionKey,
  EditorContextProvider,
  formatEditorContext,
  getEditorRangeLabel,
  hasEditorRangeSelection,
  useEditorContext,
  type EditorSelection,
} from "../../src/context/editor"
import { TestTuiContexts } from "../fixture/tui-environment"
import { until } from "../fixture/turn"

const collapsed = {
  text: "",
  selection: { start: { line: 2, character: 3 }, end: { line: 2, character: 3 } },
} as const

const selected = {
  text: "hello",
  selection: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
} as const

test("editor context helpers distinguish empty and non-empty selections", () => {
  expect(hasEditorRangeSelection(collapsed)).toBeFalse()
  expect(hasEditorRangeSelection(selected)).toBeTrue()
  expect(getEditorRangeLabel(collapsed)).toBeUndefined()
  expect(getEditorRangeLabel(selected)).toBe("#2-4")

  const onlyOpened: EditorSelection = { filePath: "src/a.ts", ranges: [collapsed] }
  expect(formatEditorContext(onlyOpened)).toBe(
    '<system-update>Note: The user opened the file "src/a.ts". This may or may not be relevant to the current task.</system-update>\n',
  )
  expect(editorContextFileLabel(onlyOpened)).toBe("src/a.ts")

  const withRange: EditorSelection = { filePath: "src/a.ts", ranges: [collapsed, selected] }
  expect(formatEditorContext(withRange)).toBe(
    '<system-update>Note: The user selected #2-4 from "src/a.ts". ```hello```\n\n This may or may not be relevant to the current task.</system-update>\n',
  )
  expect(editorContextFileLabel(withRange)).toBe("src/a.ts #2-4 +1")
  expect(editorSelectionKey(undefined)).toBe("")
  expect(editorSelectionKey(onlyOpened)).not.toBe(editorSelectionKey(withRange))
})

test("markSelectionSent ignores a mismatched key for the current selection", async () => {
  const previousTerm = process.env.ZED_TERM
  const previousPort = process.env.OCGNULL_EDITOR_SSE_PORT
  process.env.ZED_TERM = "true"
  delete process.env.OCGNULL_EDITOR_SSE_PORT
  const selection: EditorSelection = { filePath: "src/a.ts", ranges: [selected] }
  let editor: ReturnType<typeof useEditorContext> | undefined
  function Probe() {
    editor = useEditorContext()
    return <text>editor</text>
  }
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <EditorContextProvider
          integration={{ selection: async () => ({ type: "selection", selection }) }}
        >
          <Probe />
        </EditorContextProvider>
      </TestTuiContexts>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()
  try {
    await until(() => editor?.selection() !== undefined)
    if (!editor) throw new Error("expected editor context")
    expect(editor.labelState()).toBe("pending")
    editor.markSelectionSent("stale-key")
    expect(editor.labelState()).toBe("pending")
    editor.markSelectionSent(editorSelectionKey(editor.selection()))
    expect(editor.labelState()).toBe("sent")
  } finally {
    app.renderer.destroy()
    if (previousTerm === undefined) delete process.env.ZED_TERM
    else process.env.ZED_TERM = previousTerm
    if (previousPort === undefined) delete process.env.OCGNULL_EDITOR_SSE_PORT
    else process.env.OCGNULL_EDITOR_SSE_PORT = previousPort
  }
})
