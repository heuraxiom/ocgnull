/** @jsxImportSource @opentui/solid */
import { TextareaRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { onCleanup } from "solid-js"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import type { Config } from "../../../src/config"
import type { TuiKeybind } from "../../../src/config/keybind"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { until } from "../../fixture/turn"
import { DialogWorktreeName, randomSlug, slugify } from "../../../src/component/dialog-worktree-name"

const wait = until

async function mountPrompt(input: {
  root: string
  keybinds: Partial<TuiKeybind.Keybinds>
  cursor?: Config.Info["cursor"]
  service?: Config.Interface
  value?: string
  mask?: boolean
  worktreeName?: boolean
  actions?: Array<{
    title: string
    command: string
    onTrigger: (prompt: { setValue: (value: string) => void }) => void
  }>
  onConfirm: (value: string) => void
}) {
  const state = path.join(input.root, "state")
  await mkdir(state, { recursive: true })

  const [{ DialogProvider }, { DialogPrompt }, { ThemeProvider }, { Config }, { ToastProvider }, { Keymap }] =
    await Promise.all([
      import("../../../src/ui/dialog"),
      import("../../../src/ui/dialog-prompt"),
      import("../../../src/context/theme"),
      import("../../../src/config"),
      import("../../../src/ui/toast"),
      import("../../../src/context/keymap"),
    ])

  let config: ReturnType<typeof Config.useConfig> | undefined
  let dispatch: ReturnType<typeof Keymap.use>["dispatch"] | undefined

  function Harness() {
    const resolvedConfig = createTuiResolvedConfig({
      keybinds: input.keybinds,
      leader: { timeout: 1000 },
      cursor: input.cursor,
    })

    function Prompt() {
      config = Config.useConfig()
      const keymap = Keymap.use()
      dispatch = keymap.dispatch
      onCleanup(keymap.mode.push("modal"))
      if (input.worktreeName) return <DialogWorktreeName onConfirm={input.onConfirm} />
      return (
        <DialogPrompt
          title="Rename Session"
          value={input.value ?? "draft"}
          mask={input.mask}
          actions={input.actions}
          onConfirm={input.onConfirm}
        />
      )
    }

    return (
      <TestTuiContexts
        directory={input.root}
        paths={{
          home: input.root,
          state,
          worktree: input.root,
        }}
      >
        <Config.ConfigProvider config={resolvedConfig} service={input.service}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <DialogProvider>
                  <Prompt />
                </DialogProvider>
              </ToastProvider>
            </ThemeProvider>
          </Keymap.Provider>
        </Config.ConfigProvider>
      </TestTuiContexts>
    )
  }

  const app = await testRender(() => <Harness />, { width: 80, height: 24, kittyKeyboard: true })
  app.renderer.start()
  return {
    app,
    get config() {
      if (!config) throw new Error("expected config context")
      return config
    },
    dispatch(command: string) {
      if (!dispatch) throw new Error("expected keymap dispatch")
      dispatch(command)
    },
    async cleanup() {
      app.renderer.destroy()
    },
  }
}

test("dialog prompt submit wins when return is also input newline", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {
      "input.submit": "super+return",
      "input.newline": "return,shift+return,alt+return,ctrl+j",
    },
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    prompt.app.mockInput.pressEnter()

    expect(confirmed).toEqual(["draft"])
    expect(textarea.plainText).toBe("draft")
  } finally {
    await prompt.cleanup()
  }
})

test("alt return inserts a newline with default keybinds", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    prompt.app.mockInput.pressEnter({ meta: true })

    expect(confirmed).toEqual([])
    expect(textarea.plainText).toBe("draft\n")
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt submit can be rebound separately from input submit", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {
      "input.submit": "return",
      "dialog.prompt.submit": "ctrl+y",
    },
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual([])
    expect(textarea.plainText).toBe("draft")

    prompt.app.mockInput.pressKey("y", { ctrl: true })

    expect(confirmed).toEqual(["draft"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt submit can be disabled", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {
      "input.submit": "return",
      "dialog.prompt.submit": "none",
    },
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    prompt.app.mockInput.pressEnter()

    expect(confirmed).toEqual([])
    expect(textarea.plainText).toBe("draft")
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt renders block cursor and survives cursor hot reloads", async () => {
  await using tmp = await tmpdir()
  let current: Config.Info = { cursor: { style: "block", blinking: true } }
  const service: Config.Interface = {
    get: async () => current,
    update: async (fn) => {
      const next = structuredClone(current)
      fn(next)
      current = next
      return current
    },
  }
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    cursor: current.cursor,
    service,
    onConfirm: () => {},
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    await prompt.app.renderOnce()
    expect(prompt.app.captureCharFrame()).toContain("Rename Session")
    expect(textarea.cursorStyle).toMatchObject({ style: "block", blinking: true })

    await prompt.config.update((draft) => {
      delete draft.cursor
    })
    await prompt.app.renderOnce()
    expect(textarea.cursorStyle).toMatchObject({ style: "block", blinking: false })

    const cases = (["block", "underline", "default", "line"] as const).flatMap((style) =>
      ([true, false] as const).map((blinking) => ({ style, blinking })),
    )
    for (const cursor of cases) {
      await prompt.config.update((draft) => {
        draft.cursor = cursor
      })
      await prompt.app.renderOnce()
      expect(textarea.cursorStyle).toMatchObject(cursor)
    }

    await prompt.config.update((draft) => {
      delete draft.cursor
    })
    await prompt.app.renderOnce()
    expect(textarea.cursorStyle).toMatchObject({ style: "block", blinking: false })
  } finally {
    await prompt.cleanup()
  }
})
test("dialog prompt masks typed and pasted credentials and submits the raw value", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")

    await prompt.app.mockInput.typeText("aaaa")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••")

    await prompt.app.mockInput.pasteBracketedText("pasted")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••••••••")

    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["aaaapasted"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt mask edits at the cursor and removes selections", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "abcdef",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    expect(textarea.plainText).toBe("••••••")

    prompt.app.mockInput.pressArrow("left")
    prompt.app.mockInput.pressArrow("left")
    prompt.app.mockInput.pressBackspace()
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("•••••")

    await prompt.app.mockInput.typeText("XY")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("•••••••")

    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["abcXYef"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt mask removes a selected credential range", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "abcdef",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    expect(textarea.plainText).toBe("••••••")

    prompt.app.mockInput.pressArrow("left", { shift: true })
    await prompt.app.renderOnce()
    prompt.app.mockInput.pressArrow("left", { shift: true })
    await prompt.app.renderOnce()
    prompt.app.mockInput.pressBackspace()
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••")

    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["abcd"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt setValue updates masked display and keeps the raw value", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "initial",
    mask: true,
    actions: [
      {
        title: "fill",
        command: "test.fill",
        onTrigger: (value) => value.setValue("replaced"),
      },
    ],
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    expect(textarea.plainText).toBe("•••••••")

    prompt.dispatch("test.fill")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••••••")

    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["replaced"])
  } finally {
    await prompt.cleanup()
  }
})
test("dialog prompt mask converts wide cell offsets before restoring the cursor", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "abcd",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    for (let index = 0; index < 4; index++) prompt.app.mockInput.pressArrow("left")
    await prompt.app.renderOnce()
    await prompt.app.mockInput.typeText("界")
    await prompt.app.renderOnce()
    await prompt.app.mockInput.typeText("X")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••••")
    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["界Xabcd"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt mask undo and redo keep raw and masked values together", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: { "input.undo": "ctrl+u" },
    value: "abc",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })

  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    await prompt.app.mockInput.typeText("X")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("••••")
    prompt.app.mockInput.pressKey("u", { ctrl: true })
    await prompt.app.renderOnce()
    expect(textarea.plainText).toBe("•••")
    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["abc"])
  } finally {
    await prompt.cleanup()
  }
})

test("dialog prompt mask preserves replacement edits with unchanged display", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "abcd",
    mask: true,
    onConfirm: (value) => confirmed.push(value),
  })
  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    textarea.setSelection(1, 2)
    await prompt.app.renderOnce()
    await prompt.app.mockInput.typeText("•")
    await prompt.app.renderOnce()
    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual(["a•cd"])
  } finally {
    await prompt.cleanup()
  }
})

test("worktree name falls back to a random slug for empty or non-slugifiable names", async () => {
  expect(slugify("Hello, World!")).toBe("hello-world")
  expect(slugify("!!!")).toBe("")
  expect(randomSlug()).toMatch(/^[a-z]+-[a-z]+$/)

  for (const value of ["", "   ", "!!!"]) {
    await using tmp = await tmpdir()
    const confirmed: string[] = []
    const prompt = await mountPrompt({
      root: tmp.path,
      keybinds: {},
      value,
      worktreeName: true,
      onConfirm: (next) => confirmed.push(next),
    })
    try {
      await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
      prompt.app.mockInput.pressEnter()
      expect(confirmed).toHaveLength(1)
      expect(confirmed[0]).toMatch(/^[a-z]+-[a-z]+$/)
    } finally {
      await prompt.cleanup()
    }
  }
})

test("generate action fills the worktree prompt with a random slug", async () => {
  await using tmp = await tmpdir()
  const confirmed: string[] = []
  const prompt = await mountPrompt({
    root: tmp.path,
    keybinds: {},
    value: "",
    worktreeName: true,
    onConfirm: (next) => confirmed.push(next),
  })
  try {
    await wait(() => prompt.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
    const textarea = prompt.app.renderer.currentFocusedEditor
    if (!(textarea instanceof TextareaRenderable)) throw new Error("expected focused dialog textarea")
    prompt.dispatch("dialog.worktree.generate")
    await prompt.app.renderOnce()
    expect(textarea.plainText).toMatch(/^[a-z]+-[a-z]+$/)
    prompt.app.mockInput.pressEnter()
    expect(confirmed).toEqual([textarea.plainText.trim()])
  } finally {
    await prompt.cleanup()
  }
})
