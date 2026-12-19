/** @jsxImportSource @opentui/solid */
import { CliRenderEvents, RGBA, type TerminalColors } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { render, testRender } from "@opentui/solid"
import { expect, spyOn, test } from "bun:test"
import { resolveThemeDocument } from "@opencode/theme/tui"
import { ConfigProvider, useConfig, type Info } from "../../src/config"
import { ThemeProvider, useTheme, useThemes } from "../../src/context/theme"
import { getOcgnullTheme, getOpenCodeTheme, getOpenCodeClassicTheme } from "../../src/theme"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { until } from "../fixture/turn"

// OpenTUI emits palette again when an OSC reply arrives after its query ended at DA1.
test("the system theme follows a palette reply that arrives after the query", async () => {
  await using temporary = await tmpdir()
  const settings: Info = { theme: { name: "system" } }
  let theme!: ReturnType<typeof useTheme>
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    theme = useTheme()
    themes = useThemes()
    return null
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settings)}
        service={{ get: async () => settings, update: async () => settings }}
      >
        <ThemeProvider mode="dark" source={emptyThemeSource}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))
  const colors = (fg: string): TerminalColors => ({
    palette: [],
    defaultForeground: fg,
    defaultBackground: "#000000",
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  })
  try {
    app.renderer.getPalette = async () => colors("#aaaaaa")
    app.renderer.start()
    await app.waitFor(() => themes !== undefined)
    themes.afterPaint()
    await app.waitFor(() => theme.text.base.equals(RGBA.fromHex("#aaaaaa")))
    app.renderer.emit(CliRenderEvents.PALETTE, colors("#123456"))
    expect(theme.text.base.equals(RGBA.fromHex("#123456"))).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})

test.each(["opencode", "opencode2"])("restores %s as the named theme and keeps the classic theme", async (name) => {
  await using temporary = await tmpdir()
  const settings: Info = { theme: { name } }
  let config!: ReturnType<typeof useConfig>
  let themes!: ReturnType<typeof useThemes>
  let theme!: ReturnType<typeof useTheme>
  function Probe() {
    config = useConfig()
    themes = useThemes()
    theme = useTheme()
    return null
  }
  const app = await testRender(() => (
    <TestTuiContexts paths={{ state: temporary.path }}>
      <ConfigProvider
        config={createTuiResolvedConfig(settings)}
        service={{
          get: async () => settings,
          update: async (update) => {
            update(settings)
            return settings
          },
        }}
      >
        <ThemeProvider mode="dark" source={emptyThemeSource}>
          <Probe />
        </ThemeProvider>
      </ConfigProvider>
    </TestTuiContexts>
  ))

  try {
    app.renderer.start()
    await app.waitForFrame(() => themes !== undefined)
    const newTheme = resolveThemeDocument(getOpenCodeTheme(), "dark").background.base
    const classic = resolveThemeDocument(getOpenCodeClassicTheme(), "dark").background.base
    expect(theme.background.base.equals(newTheme)).toBeTrue()
    expect(themes.selected).toBe("opencode")
    expect(themes.isMonochrome()).toBeFalse()
    expect(themes.set("opencode-classic")).toBeTrue()
    expect(theme.background.base.equals(classic)).toBeTrue()
    expect(themes.set("opencode2")).toBeTrue()
    expect(themes.selected).toBe("opencode")
    expect(themes.isMonochrome()).toBeFalse()
    expect(theme.background.base.equals(newTheme)).toBeTrue()

    // The names do not depend on the new designs experiment.
    await config.update((draft) => {
      draft.experimental = { "new-designs": false }
    })
    expect(theme.background.base.equals(newTheme)).toBeTrue()
    expect(themes.has("opencode-classic")).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})

test("removing theme or theme.name from config restores the default", async () => {
  await using temporary = await tmpdir()
  let settings: Info = { theme: { name: "gruvbox", mode: "light" } }
  let config!: ReturnType<typeof useConfig>
  let themes!: ReturnType<typeof useThemes>
  let theme!: ReturnType<typeof useTheme>
  function Probe() {
    config = useConfig()
    themes = useThemes()
    theme = useTheme()
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider
          config={createTuiResolvedConfig(settings)}
          service={{
            get: async () => structuredClone(settings),
            update: async (update) => {
              const next = structuredClone(settings)
              update(next)
              settings = next
              return structuredClone(settings)
            },
          }}
        >
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Probe />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 20, height: 2 },
  )

  try {
    await app.renderOnce()
    const defaultLight = resolveThemeDocument(getOcgnullTheme(), "light").background.base
    expect(themes.selected).toBe("gruvbox")
    expect(themes.mode()).toBe("light")
    expect(theme.background.base.equals(defaultLight)).toBeFalse()

    // Removing theme.name restores the default while preserving pinned mode.
    await config.update((draft) => {
      delete draft.theme?.name
    })
    await app.renderOnce()
    expect(themes.selected).toBe("ocgnull")
    expect(themes.mode()).toBe("light")
    expect(theme.background.base.equals(defaultLight)).toBeTrue()

    // Re-applying a theme and removing the entire theme block also restores the default.
    await config.update((draft) => {
      draft.theme = { name: "gruvbox", mode: "light" }
    })
    await app.renderOnce()
    expect(themes.selected).toBe("gruvbox")
    expect(theme.background.base.equals(defaultLight)).toBeFalse()

    await config.update((draft) => {
      delete draft.theme
    })
    await app.renderOnce()
    expect(themes.selected).toBe("ocgnull")
    expect(theme.background.base.equals(defaultLight)).toBeTrue()
  } finally {
    app.renderer.destroy()
  }
})
test("failed theme and mode writes restore the last committed state", async () => {
  await using temporary = await tmpdir()
  let settings: Info = { theme: { name: "opencode", mode: "dark" } }
  let fail = false
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    themes = useThemes()
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider
          config={createTuiResolvedConfig(settings)}
          service={{
            get: async () => structuredClone(settings),
            update: async (update) => {
              if (fail) throw new Error("disk full")
              const next = structuredClone(settings)
              update(next)
              settings = next
              return structuredClone(settings)
            },
          }}
        >
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Probe />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()
  try {
    await until(() => themes !== undefined)
    expect(themes.setMode("light")).toBeTrue()
    await until(() => themes.mode() === "light" && settings.theme?.mode === "light")
    expect(themes.locked()).toBeTrue()

    fail = true
    themes.unlock()
    await until(() => themes.locked() === true && themes.mode() === "light")
    themes.setMode("dark")
    await until(() => themes.mode() === "light" && themes.locked() === true)

    fail = false
    expect(themes.set("opencode-classic")).toBeTrue()
    await until(() => themes.selected === "opencode-classic" && settings.theme?.name === "opencode-classic")

    fail = true
    expect(themes.set("opencode")).toBeTrue()
    await until(() => themes.selected === "opencode-classic")
  } finally {
    app.renderer.destroy()
  }
})


test("failed theme save rolls back to the theme applied by a configuration reload", async () => {
  await using temporary = await tmpdir()
  let settings: Info = { theme: { name: "opencode", mode: "dark" } }
  let fail = false
  let config!: ReturnType<typeof useConfig>
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    config = useConfig()
    themes = useThemes()
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider
          config={createTuiResolvedConfig(settings)}
          service={{
            get: async () => structuredClone(settings),
            update: async (update) => {
              if (fail) throw new Error("disk full")
              const next = structuredClone(settings)
              update(next)
              settings = next
              return structuredClone(settings)
            },
          }}
        >
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Probe />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()
  try {
    await until(() => themes !== undefined)
    await config.update((draft) => {
      draft.theme = { name: "opencode-classic", mode: "dark" }
    })
    await until(() => themes.selected === "opencode-classic" && config.data.theme?.name === "opencode-classic")
    fail = true
    expect(themes.set("opencode")).toBeTrue()
    await until(() => themes.selected === "opencode-classic")
  } finally {
    app.renderer.destroy()
  }
})
test("restoring a committed system theme refreshes palette detection", async () => {
  await using temporary = await tmpdir()
  let settings: Info = { theme: { name: "opencode", mode: "dark" } }
  let fail = false
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    themes = useThemes()
    return null
  }
  const app = await testRender(
    () => (
      <TestTuiContexts paths={{ state: temporary.path }}>
        <ConfigProvider
          config={createTuiResolvedConfig(settings)}
          service={{
            get: async () => structuredClone(settings),
            update: async (update) => {
              if (fail) throw new Error("disk full")
              const next = structuredClone(settings)
              update(next)
              settings = next
              return structuredClone(settings)
            },
          }}
        >
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Probe />
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 20, height: 2 },
  )
  app.renderer.start()
  let paletteCalls = 0
  app.renderer.getPalette = async () => {
    paletteCalls += 1
    return {
      palette: [],
      defaultForeground: "#ffffff",
      defaultBackground: "#000000",
      cursorColor: null,
      mouseForeground: null,
      mouseBackground: null,
      tekForeground: null,
      tekBackground: null,
      highlightForeground: null,
      highlightBackground: null,
    }
  }
  try {
    await until(() => themes !== undefined)
    themes.afterPaint()
    expect(themes.set("system")).toBeTrue()
    await until(() => settings.theme?.name === "system" && themes.selected === "system")
    await until(() => paletteCalls > 0)
    paletteCalls = 0

    fail = true
    expect(themes.set("opencode")).toBeTrue()
    await until(() => themes.selected === "system")
    await until(() => paletteCalls > 0)
    expect(themes.selected).toBe("system")
  } finally {
    app.renderer.destroy()
  }
})

test("inline theme init leaves the terminal canvas untouched", async () => {
  await using temporary = await tmpdir()
  const app = await createTestRenderer({ width: 20, height: 2 })
  const setBackground = spyOn(app.renderer, "setBackgroundColor")
  let themes!: ReturnType<typeof useThemes>
  function Probe() {
    themes = useThemes()
    return null
  }
  try {
    await render(
      () => (
        <TestTuiContexts paths={{ state: temporary.path }}>
          <ConfigProvider config={createTuiResolvedConfig({ theme: { name: "opencode", mode: "dark" } })}>
            <ThemeProvider mode="dark" source={emptyThemeSource} inline>
              <Probe />
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      app.renderer,
    )
    app.renderer.start()
    await app.renderOnce()
    await until(() => themes?.ready === true)
    expect(setBackground).not.toHaveBeenCalled()
  } finally {
    app.renderer.destroy()
  }
})
