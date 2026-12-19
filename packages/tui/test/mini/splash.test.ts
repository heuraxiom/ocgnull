import { expect, test } from "bun:test"
import { RGBA, TextAttributes, type ScrollbackWriter } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { entrySplash, entrySplashLayout, exitSplash } from "../../src/mini/splash"
import { stringWidth } from "../../src/util/string-width"

const preview = "1.18.4-preview.abcd1234567890"
const sessionID = "ses_fac1eb1b0ffeOk15TDttH2E1Oy"
const theme = {
  left: RGBA.fromHex("#b0b0b0"),
  right: RGBA.fromHex("#ebebeb"),
  leftShadow: RGBA.fromHex("#000000"),
}

async function renderSplash(writer: ScrollbackWriter, width: number) {
  const app = await createTestRenderer({ width, height: 8, footerHeight: 4 })
  try {
    const snapshot = writer({
      width,
      widthMethod: app.renderer.widthMethod,
      tailColumn: 0,
      renderContext: app.renderer,
    })
    app.renderer.root.add(snapshot.root)
    await app.renderOnce()

    const frame = app
      .captureCharFrame()
      .split("\n")
      .map((row) => row.trimEnd())
    const rows = frame.slice(0, snapshot.height)
    const spans = app.captureSpans().lines.flatMap((line) => line.spans)
    expect(frame.slice(snapshot.height).every((row) => row === "")).toBe(true)
    expect(rows[0]).toBe("")
    expect(spans.every((span) => !(span.attributes & TextAttributes.DIM))).toBe(true)
    return { rows, spans }
  } finally {
    app.renderer.destroy()
  }
}

test.each([
  { width: 80, mono: false, detail: "~/src/wt/example", label: "~/src/wt/example", metadata: " · vlocal" },
  { width: 80, mono: true, detail: "~/src/wt/example", label: "~/src/wt/example", metadata: " - vlocal" },
  {
    width: 14,
    mono: false,
    detail: "/home/研究/長いディレクトリ/画面/設定/界e\u0301🙂",
    label: "界e\u0301🙂",
    metadata: " · vlocal",
  },
])("replay renders only directory and version with distinct foreground roles (%o)", async (input) => {
  const result = await renderSplash(entrySplash({ ...input, version: "local", theme }), input.width)
  expect(result.rows).toEqual(["", input.label + input.metadata])
  const labelStyle = result.spans.find((span) => span.text === input.label)
  expect(labelStyle?.width).toBe(stringWidth(input.label))
  expect(labelStyle?.fg.intent).toBe("rgb")
  expect(labelStyle?.fg.toInts()).toEqual(theme.right.toInts())
  const metadata = result.spans.find((span) => span.text === input.metadata)
  expect(metadata?.width).toBe(stringWidth(input.metadata))
  expect(metadata?.fg.toInts()).toEqual(theme.left.toInts())
  expect(metadata?.bg.toInts()).toEqual(theme.leftShadow.toInts())
  expect(result.spans.every((span) => !(span.attributes & TextAttributes.BOLD))).toBe(true)
})

test("replay and resume respect the active palette after switching themes", async () => {
  const light = {
    left: RGBA.fromHex("#525252"),
    right: RGBA.fromHex("#141414"),
    leftShadow: RGBA.fromHex("#ffffff"),
  }
  const terminal = {
    left: RGBA.fromIndex(8, "#666666"),
    right: RGBA.defaultForeground("#cccccc"),
    leftShadow: RGBA.defaultBackground("#111111"),
  }
  for (const palette of [theme, light, terminal, theme]) {
    const replay = await renderSplash(entrySplash({ version: "local", detail: "~/project", theme: palette }), 80)
    const exit = await renderSplash(exitSplash({ title: "Work", session_id: sessionID, theme: palette }), 80)
    const metadata = replay.spans.find((span) => span.text === " · vlocal")
    const command = exit.spans.find((span) => span.text.startsWith("ocgnull"))
    expect(metadata?.fg.intent).toBe(palette.left.intent)
    expect(metadata?.fg.toInts()).toEqual(palette.left.toInts())
    expect(command?.fg.intent).toBe(palette.right.intent)
    expect(command?.fg.toInts()).toEqual(palette.right.toInts())
    expect(command?.bg.intent).toBe(palette.leftShadow.intent)
    expect(command?.bg.toInts()).toEqual(palette.leftShadow.toInts())
  }
})

test.each([
  { width: 6, mono: false, version: "local", expected: "" },
  { width: 7, mono: false, version: "local", expected: "example" },
  { width: 16, mono: false, version: "local", expected: "example · vlocal" },
  { width: 18, mono: false, version: "local", expected: "…/example · vlocal" },
  { width: 6, mono: false, version: preview, expected: "" },
  { width: 24, mono: false, version: preview, expected: "example" },
  { width: 20, mono: true, version: "local", expected: ".../example - vlocal" },
  { width: 32, mono: false, version: preview, expected: "example" },
])("entry progressively admits the basename, whole version, and parent directories (%o)", (input) => {
  const layout = entrySplashLayout({ ...input, detail: "~/src/wt/example" })
  expect(layout.label + layout.metadata).toBe(input.expected)
})

test.each([undefined, "", "/", "~/", "C:\\projects\\mini\\"])(
  "entry handles absent and root locations (%s)",
  (detail) => {
    const layout = entrySplashLayout({ width: 80, version: "local", detail })
    expect(layout.label).toBe(detail ?? "")
    expect(layout.metadata).toBe(detail ? " · vlocal" : "vlocal")
  },
)

test.each([false, true])("entry layout preserves admitted information at every width (mono=%s)", (mono) => {
  const suffix = (value: string) =>
    value
      .replace(/^(?:…|\.\.\.)[/\\]/, "")
      .replace(/[\\/]+/g, "/")
      .replace(/\/$/, "")
  for (const detail of [
    undefined,
    "",
    "/",
    "~/",
    "x/y",
    "a/b/c",
    "~/src/wt/example",
    "C:\\projects\\mini\\",
    "/home/研究/画面/界e\u0301🙂",
    "~/project-directory-that-cannot-meaningfully-fit",
  ]) {
    for (const version of ["", "local", preview]) {
      let previous = entrySplashLayout({ width: 0, detail, version, mono })
      for (let width = 1; width <= 160; width++) {
        const layout = entrySplashLayout({ width, detail, version, mono })
        expect(stringWidth(layout.label + layout.metadata)).toBeLessThanOrEqual(width)
        expect(layout.version === "" || layout.version === version).toBe(true)
        if (previous.version) expect(layout.version).toBe(previous.version)
        if (previous.path) {
          expect(layout.path).not.toBe("")
          expect(suffix(layout.path)).toEndWith(suffix(previous.path))
        }
        if (layout.version && detail) expect(layout.path).not.toBe("")
        if (layout.path) expect(suffix(detail!)).toEndWith(suffix(layout.path))
        expect(layout.label).toBe(layout.path)
        previous = layout
      }
      expect(previous.path).toBe(detail ?? "")
      expect(previous.version).toBe(version)
    }
  }
})

test.each([false, true])("entry skips abbreviated paths that are longer than the full path (mono=%s)", (mono) => {
  const label = "a/b/c"
  const metadata = mono ? " - vlocal" : " · vlocal"
  expect(
    entrySplashLayout({ width: stringWidth(label + metadata), version: "local", detail: "a/b/c", mono }),
  ).toMatchObject({ label, metadata, path: "a/b/c" })
})

test.each(["entry", "exit"])("%s commits one scrollback snapshot without reflow on resize", async (kind) => {
  const writer =
    kind === "entry"
      ? entrySplash({ version: "local", detail: "~/src/wt/example", theme })
      : exitSplash({ title: "Review mini layout", session_id: sessionID, theme })
  const result = await renderSplash(writer, 24)
  const app = await createTestRenderer({
    width: 24,
    height: 8,
    footerHeight: 4,
    screenMode: "split-footer",
    externalOutputMode: "capture-stdout",
  })
  try {
    app.renderer.writeToScrollback(writer)
    await app.renderOnce()
    expect(app.externalOutput.take()).toMatchObject([
      {
        width: 24,
        height: result.rows.length,
        rowColumns: 24,
        rows: result.rows,
        startOnNewLine: true,
        trailingNewline: false,
      },
    ])
    app.resize(112, 8)
    await app.renderOnce()
    expect(app.externalOutput.take()).toEqual([])
  } finally {
    app.renderer.destroy()
  }
})

test.each(
  [
    { width: 16, showSession: true },
    { width: 32, showSession: true },
    { width: 56, showSession: true },
    { width: 80, showSession: true },
    { width: 80, showSession: false },
  ].flatMap((size) => [false, true].map((mono) => ({ ...size, mono }))),
)("exit retains the complete resume command (%o)", async (input) => {
  const result = await renderSplash(
    exitSplash({ ...input, title: "Review mini layout", session_id: sessionID, theme }),
    input.width,
  )
  const command = `ocgnull -s ${sessionID}`
  const wide = input.width >= stringWidth("Continue " + command)
  const commandRows = wide ? [result.rows.at(-1)!.slice("Continue ".length)] : result.rows.slice(1)
  const reconstructed = commandRows
    .map((row, index) => (index < commandRows.length - 1 ? row.padEnd(input.width) : row))
    .join("")
  expect(reconstructed).toBe(command)
  if (wide) {
    expect(result.rows).toEqual([
      "",
      ...(input.showSession ? ["Session  Review mini layout"] : []),
      "Continue " + command,
    ])
  } else {
    expect(result.rows.join("\n")).not.toMatch(/Session|Continue|Review mini layout/)
    expect(result.rows).toHaveLength(1 + Math.ceil(command.length / input.width))
  }
  if (input.mono) expect(result.rows.join("")).not.toMatch(/[^\x20-\x7e]/)
  const span = result.spans.find((span) => span.text.includes("ocgnull"))
  expect(span?.fg.intent).toBe("rgb")
  expect(span?.fg.toInts()).toEqual(theme.right.toInts())
  expect(span?.bg.toInts()).toEqual(theme.leftShadow.toInts())
})

test("replay and resume text ignore terminal styling and embedded line breaks", async () => {
  const text = "\x1b[31mProject\x1b[0m\nstatus"
  const layout = entrySplashLayout({ width: 80, detail: text, version: "local" })
  expect(layout.label).toBe("Project status")
  const result = await renderSplash(exitSplash({ title: text, session_id: sessionID, theme }), 80)
  expect(result.rows[1]).toBe("Session  Project status")
})
