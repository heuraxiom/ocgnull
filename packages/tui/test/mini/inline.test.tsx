import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { OpenCode } from "@opencode/client/promise"
import { RunFooter } from "../../src/mini/footer"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { RUN_THEME_MONO } from "../../src/mini/theme"
import type { InlineController, InlineSetup } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { tmpdir } from "../fixture/fixture"
import path from "node:path"

async function setup(options: {
  config?: Parameters<typeof createTuiResolvedConfig>[0]
  prepare?: (sdk: ReturnType<typeof OpenCode.make>) => void
  onConfigChange?: (config: any) => void
  onExitRequest?: () => boolean
  onNavigate?: (route: any) => void
} = {}) {
  const dir = await tmpdir()
  const app = await createTestRenderer({
    width: 100,
    height: 24,
    exitOnCtrlC: false,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
    bufferedOutput: "memory",
  })
  const requests: string[] = []
  const fixtureFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    requests.push(url)
    throw new Error("unexpected inline fixture request: " + url)
  }) as unknown as typeof globalThis.fetch
  const sdk = OpenCode.make({ baseUrl: "https://opencode.test", fetch: fixtureFetch })
  // Keep the event stream pending; this fixture exercises the mounted inline providers without a live server.
  sdk.event.subscribe = (() => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => {}),
        return: async () => ({ done: true as const, value: undefined }),
      }
    },
  })) as never
  const resolved = createTuiResolvedConfig({
    theme: { name: "opencode-classic", mode: "dark" },
    ...options.config,
  })
  options.prepare?.(sdk)
  let footer: RunFooter | undefined
  let controller: InlineController | undefined
  const inline: InlineSetup = {
    sdk,
    server: {},
    directory: dir.path,
    app: { name: "ocgnull", version: "test", channel: "local" },
    paths: {
      cwd: dir.path,
      home: dir.path,
      state: path.join(dir.path, "state"),
      worktree: path.join(dir.path, "worktree"),
      config: path.join(dir.path, "config"),
      tmp: path.join(dir.path, "tmp"),
    },
    config: resolved,
    configService: {
      get: async () => ({ theme: { name: "opencode-classic", mode: "dark" } }) as never,
      update: async (update) => {
        const info: any = { theme: { name: "opencode-classic", mode: "dark" } }
        update(info)
        return info
      },
    },
    onNavigate: (route) => options.onNavigate?.(route),
    onSelection: () => {},
    onConfigChange: (config) => options.onConfigChange?.(config),
    onExitRequest: options.onExitRequest,
    onPromptHistory: (api) => footer?.setPromptHistory(api),
    onEditorContextLabel: (label) => footer?.setEditorContextLabel(label),
    onOverlayChange: (open) => footer?.setOverlay(open),
  }
  footer = new RunFooter(app.renderer, {
    directory: () => dir.path,
    findFiles: async () => [],
    agents: [],
    references: [],
    agent: undefined,
    modelLabel: "Default model",
    model: undefined,
    variant: undefined,
    first: true,
    theme: RUN_THEME_MONO,
    wrote: true,
    tuiConfig: resolved,
    miniSettings: { current: resolveMiniSettings(resolved) },
    onPermissionReply: () => {},
    onFormReply: () => {},
    onFormCancel: () => {},
    onEditorOpen: async () => undefined,
    subscribeThemeSignal: () => () => {},
    inline,
  })
  // Capture the controller through the footer's getter once the provider effect has run.
  await app.renderOnce()
  await app.flush()
  controller = footer.inline
  return { app, dir, footer, requests, getController: () => footer!.inline, controller }
}

test("mounts shared providers inside the split footer and opens full-height inline surfaces", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline).toBeDefined()
    expect(app.captureCharFrame()).toContain("Ask anything")
    expect(footer.inline!.open("settings")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Settings")
    expect(frame).toContain("Theme")
    expect(app.renderer.footerHeight).toBe(24)
    footer.inline!.close()
    await app.flush()
    await app.renderOnce()
    expect(app.renderer.footerHeight).toBeLessThan(24)
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})


test("settings surface exposes inline-owned transcript settings and categories", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("settings")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Settings")
    expect(app.captureCharFrame()).toContain("Theme")
    app.mockInput.typeText("Thinking")
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Thinking")
    expect(frame).toContain("Transcript")
    expect(frame).not.toContain("Tabs")
    expect(frame).not.toContain("Mouse")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("plugins surface lists built-ins and marks external TUI plugins fullscreen-only", async () => {
  const fixture = await setup({
    config: { plugins: [{ package: "external-tui-plugin" }] },
    prepare: (sdk) => {
      sdk.plugin.list = (async () => []) as never
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("plugins")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Plugins")
    expect(app.captureCharFrame()).toContain("Diff viewer (/diff)")
    app.mockInput.typeText("external-tui-plugin")
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("external-tui-plugin")
    expect(frame).toContain("fullscreen-only")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("plugins surface keeps built-ins visible when the server plugin list fails", async () => {
  let calls = 0
  const fixture = await setup({
    prepare: (sdk) => {
      sdk.plugin.list = (async () => {
        calls += 1
        throw new Error("server unavailable")
      }) as never
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("plugins")).toBe(true)
    await app.flush()
    for (let i = 0; i < 3; i++) await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Diff viewer (/diff)")
    expect(frame).toContain("Server plugin list unavailable")
    expect(frame).toContain("server unavailable")
    expect(frame).toContain("retry server plugin list")
    expect(calls).toBe(1)
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("stats surface renders usage statistics in an inline overlay", async () => {
  const stats = {
    range: { from: new Date(new Date().getFullYear(), 0, 1).getTime(), to: Date.now() },
    sessions: 12,
    subagents: 0,
    prompts: 5,
    steps: 10,
    tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 20, write: 0 } },
    cost: 0,
    tools: { mode: "none" },
    activeDays: 1,
    streak: 1,
    activity: [{ date: `${new Date().getFullYear()}-01-01`, steps: 1 }],
    models: [],
  }
  const fixture = await setup({
    prepare: (sdk) => {
      ;(sdk.experimental.session as any).stats = async () => stats
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("stats")).toBe(true)
    await app.flush()
    for (let i = 0; i < 4; i++) await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Usage statistics")
    expect(frame).toContain("TOKENS")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("session-scoped surfaces report missing sessions from home", async () => {
  const fixture = await setup({ config: { experimental: { "session-find": true } } })
  const { app, footer } = fixture
  const overlays: Record<string, string> = {
    find: "Find in session",
    history: "History",
    goal: "No goal is set",
    sidebar: "Session sidebar",
    terminal: "Terminals",
    "terminal.list": "Terminals",
    btw: "/btw",
  }
  try {
    await app.renderOnce()
    for (const [name, overlay] of Object.entries(overlays)) {
      expect(await footer.inline!.command(name, "")).toBe(true)
      await app.flush()
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Open a session first")
      expect(frame).not.toContain(overlay)
      expect(app.renderer.footerHeight).toBeLessThan(24)
    }
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("session find reports when its experiment flag is disabled", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(await footer.inline!.command("find", "")).toBe(true)
    await app.flush()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Session find is disabled")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("command catalog contains required inline commands and omits excluded tab/media commands", async () => {
  const { INLINE_COMMANDS, lookupInlineCommand } = await import("../../src/mini/commands")
  const names = new Set(INLINE_COMMANDS.map((item) => item.name))
  for (const name of [
    "sessions",
    "open",
    "history",
    "find",
    "stats",
    "plugins",
    "goal",
    "sidebar",
    "terminal",
    "diff",
    "btw",
    "help",
    "settings",
  ]) {
    expect(names.has(name)).toBe(true)
  }
  expect(lookupInlineCommand("resume")?.id).toBe("session.list")
  expect(lookupInlineCommand("model")).toBeDefined()
  expect(names.has("media")).toBe(false)
  expect(INLINE_COMMANDS.some((item) => item.id.startsWith("session.tab."))).toBe(false)
})

test("mini config accepts collapsed tools and falls back markdown/tps to session settings", async () => {
  const { Schema } = await import("effect")
  const { Info } = await import("../../src/config")
  const { resolveMiniSettings } = await import("../../src/mini/runtime.boot")
  const decodeInfo = Schema.decodeUnknownSync(Info)
  expect(
    decodeInfo({
      mini: {
        tools: "collapsed",
        scrollback: "full",
        grouping: "none",
        replay: false,
        replay_limit: 25,
        work_spinner: "block-low-comet",
      },
      session: { markdown: "source", tps: false },
    }),
  ).toMatchObject({
    mini: { tools: "collapsed", scrollback: "full", grouping: "none", replay: false, replay_limit: 25 },
    session: { markdown: "source", tps: false },
  })
  expect(resolveMiniSettings({ session: { markdown: "source", tps: false } })).toMatchObject({
    markdown: "source",
    tps: false,
    scrollback: "windowed",
    grouping: "auto",
  })
  expect(
    resolveMiniSettings({ mini: { markdown: "rendered", tps: true }, session: { markdown: "source", tps: false } }),
  ).toMatchObject({ markdown: "rendered", tps: true })
})


test("diff surface renders a full-height inline overlay with text metadata", async () => {
  const fixture = await setup({
    prepare: (sdk) => {
      ;(sdk.vcs as any).base = async () => ({ location: { directory: "test" }, data: null })
      ;(sdk.vcs as any).diff = async () => ({
        location: { directory: "test" },
        data: [
          {
            file: "src/example.ts",
            patch: "@@ -1 +1 @@\n-old\n+new\n",
            additions: 1,
            deletions: 1,
            status: "modified",
          },
        ],
      })
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("diff")).toBe(true)
    await app.flush()
    for (let i = 0; i < 5; i++) await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("src/example.ts")
    expect(frame).toContain("+1 -1")
    expect(app.renderer.footerHeight).toBe(24)
    app.mockInput.pressKey("ESCAPE")
    for (let i = 0; i < 4; i++) {
      await app.flush()
      await app.renderOnce()
    }
    expect(app.renderer.footerHeight).toBeLessThan(24)
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})


test("stash keeps the composer draft when the stash file cannot be written", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    const state = path.join(fixture.dir.path, "state")
    await import("node:fs/promises").then(({ rm }) => rm(state, { recursive: true, force: true }).catch(() => undefined))
    await Bun.write(state, "not a directory")
    footer.replacePrompt({ text: "keep this draft", parts: [] })
    await footer.inline!.command("prompt.stash", "")
    expect(footer.getPrompt()?.text).toBe("keep this draft")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("inline diff marks image previews unavailable with counts and status labels", async () => {
  const fixture = await setup({
    prepare: (sdk) => {
      ;(sdk.vcs as any).base = async () => ({ location: { directory: "test" }, data: null })
      ;(sdk.vcs as any).diff = async () => ({
        location: { directory: "test" },
        data: [
          {
            file: "assets/preview.png",
            patch: "",
            additions: 2,
            deletions: 1,
            status: "deleted",
          },
        ],
      })
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("diff")).toBe(true)
    await app.flush()
    for (let i = 0; i < 6; i++) await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("assets/preview.png")
    expect(frame).toContain("Image preview unavailable inline")
    expect(frame).toContain("+2 -1")
    expect(frame).toContain("deleted image")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("stash saves and restores the prompt through inline commands", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    footer.replacePrompt({ text: "draft prompt", parts: [] })
    await footer.inline!.command("prompt.stash", "")
    expect(footer.getPrompt()?.text).toBe("")
    await footer.inline!.command("prompt.stash.pop", "")
    expect(footer.getPrompt()?.text).toBe("draft prompt")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("history, find, and sidebar surfaces open for an active session route", async () => {
  const fixture = await setup({
    config: { experimental: { "session-find": true } },
    prepare: (sdk) => {
      sdk.message.list = (async () => ({ data: [], cursor: {} })) as never
      sdk.shell.list = (async (input: { location?: { directory: string } }) => ({
        location: input?.location ?? { directory: "." },
        data: [],
      })) as never
      sdk.experimental.job.list = (async () => []) as never
      sdk.experimental.usage.limits = (async (input: { location?: { directory: string } }) => ({
        location: input?.location ?? { directory: "." },
        data: null,
      })) as never
      sdk.rpc = Object.assign(
        () => ({
          get: async () => null,
          events: { on: () => () => {}, subscribe: async function* () {} },
        }),
        { call: async () => ({ output: null }) },
      ) as never
    },
  })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    footer.inline!.setRoute({ type: "session", sessionID: "ses_inline_test" })
    await app.flush()
    await app.renderOnce()
    expect(footer.inline!.open("history")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    let frame = app.captureCharFrame()
    expect(frame).toContain("History")
    expect(frame).toContain("No history yet")
    footer.inline!.close()
    await app.flush()
    await app.renderOnce()
    expect(footer.inline!.open("find")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Find in session")
    footer.inline!.close()
    await app.flush()
    await app.renderOnce()
    expect(footer.inline!.open("timeline")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Timeline")
    footer.inline!.close()
    await app.flush()
    await app.renderOnce()
    expect(footer.inline!.open("sidebar")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    frame = app.captureCharFrame()
    expect(frame).toContain("Session sidebar")
    expect(frame).toContain("Workspace")
    expect(fixture.requests).toEqual([])
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})


test("inline settings persist live and cycle transcript verbosity knobs", async () => {
  const changes: any[] = []
  let config: any
  const fixture = await setup({ onConfigChange: (next) => ((config = next), changes.push(next)) })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(await footer.inline!.command("session.verbosity.cycle", "")).toBe(true)
    await app.flush()
    await app.renderOnce()
    expect(changes.length).toBeGreaterThan(0)
    expect(config.mini).toMatchObject({
      thinking: "show",
      tools: "show",
      shell_output: "show",
      turn_summary: "show",
      footer: "show",
    })
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("exit command requests confirmation", async () => {
  let exits = 0
  const fixture = await setup({ onExitRequest: () => ((exits += 1), true) })
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(await footer.inline!.command("exit", "")).toBe(true)
    expect(exits).toBe(1)
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})


test("blocking permission surfaces preempt open overlays and restore the dialog state", async () => {
  const fixture = await setup()
  const { app, footer } = fixture
  try {
    await app.renderOnce()
    expect(footer.inline!.open("settings")).toBe(true)
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Settings")
    footer.event({
      type: "stream.view",
      view: {
        type: "permission",
        request: { id: "per_preempt", sessionID: "ses_1", action: "read", resources: ["src/index.ts"] },
      },
    })
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("src/index.ts")
    footer.event({ type: "stream.view", view: { type: "prompt" } })
    await app.flush()
    await app.renderOnce()
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Settings")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})

test("submitted prompts persist to profile history without media bytes", async () => {
  const fixture = await setup()
  const { app, footer, dir } = fixture
  const submitted: Array<{ text: string; parts: Array<{ type: string; url?: string }> }> = []
  try {
    await app.renderOnce()
    footer.onPrompt((prompt) => submitted.push(prompt))
    const image = "data:image/png;base64,AAAA"
    footer.replacePrompt({
      text: "remember this prompt",
      parts: [{ type: "file", url: image, filename: "shot.png", mime: "image/png" }],
    })
    await app.flush()
    await app.renderOnce()
    footer.submitPrompt()
    await app.renderOnce()
    await app.flush()
    expect(submitted).toHaveLength(1)
    expect(submitted[0]?.text).toBe("remember this prompt")
    expect(submitted[0]?.parts).toContainEqual(expect.objectContaining({ type: "file", url: image }))
    const file = path.join(dir.path, "state", "prompt-history.jsonl")
    const deadline = Date.now() + 2000
    let text = ""
    while (Date.now() < deadline) {
      text = await Bun.file(file).text().catch(() => "")
      if (text.includes("remember this prompt")) break
      await Bun.sleep(25)
    }
    expect(text).toContain("remember this prompt")
    expect(text).not.toContain("data:image")
    expect(text).not.toContain("base64")
  } finally {
    await fixture.dir[Symbol.asyncDispose]?.()
    footer.destroy()
    app.renderer.destroy()
  }
})
