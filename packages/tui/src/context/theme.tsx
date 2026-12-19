import { CliRenderEvents, SyntaxStyle, type TerminalColors } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import {
  generateSyntax,
  resolveThemeDocument,
  themeModes,
  type ResolvedTheme,
  type SurfaceName,
} from "@opencode/theme/tui"
import {
  allThemes,
  getOcgnullTheme,
  hasTheme,
  parseTheme,
  setCustomThemes,
  setSystemTheme,
  subscribeThemes,
  type ThemeDocumentSource,
} from "../theme"
import { generateSystem, terminalMode } from "../theme/system"
import { discoverThemes } from "../theme/discovery"
import { createComponentTheme, type ComponentTheme } from "../theme/component"
import {
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  type Accessor,
  type ParentProps,
} from "solid-js"
import { untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "./helper"
import { useConfig, useNewDesigns } from "../config"
import { useStorageOptional } from "./storage"
import { DevTools } from "../devtools"
import { configDirectories } from "../util/config-directories"
import { applyTerminalCanvas, observeAppearance, restoreTerminalCanvas } from "../util/terminal-canvas"
import { renderMonochrome } from "../util/ansi-monochrome"

function rgbaToHex(color: { r: number; g: number; b: number }): string {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v <= 1 ? v * 255 : v))).toString(16).padStart(2, "0")
  return `#${ch(color.r)}${ch(color.g)}${ch(color.b)}`
}

const themePerformance = DevTools.register({ id: "theme-performance", title: "Theme performance" })
export type ThemeError = { name: string; error: Error }
type ThemeErrorHandler = (event: ThemeError) => void

function createThemeErrors() {
  let handler: ThemeErrorHandler | undefined
  let pending: ThemeError | undefined

  return {
    emit(name: string, cause: unknown) {
      const event = { name, error: cause instanceof Error ? cause : new Error(String(cause)) }
      if (handler) {
        handler(event)
        return
      }
      pending = event
    },
    onError(next: ThemeErrorHandler) {
      handler = next
      if (pending) {
        next(pending)
        pending = undefined
      }
      return () => {
        if (handler === next) handler = undefined
      }
    },
  }
}

const themeErrors = createThemeErrors()

export type ThemeSource = Readonly<{
  discover(): Promise<Record<string, unknown>>
  subscribeRefresh?(refresh: () => void): () => void
}>

export const createThemeSource = (config: string): ThemeSource => ({
  async discover() {
    return discoverThemes(configDirectories(config, process.cwd()))
  },
  subscribeRefresh(refresh) {
    process.on("SIGUSR2", refresh)
    return () => process.off("SIGUSR2", refresh)
  },
})

const THEME_REFRESH_DELAYS = [250, 1000] as const

type State = {
  mode: "dark" | "light"
  lock: "dark" | "light" | undefined
  active: string
  ready: boolean
}

type Themes = {
  current: ComponentTheme
  currentTokens: Accessor<ResolvedTheme>
  readonly selected: string
  all: typeof allThemes
  has: typeof hasTheme
  currentSyntax: Accessor<SyntaxStyle>
  mode: Accessor<"dark" | "light">
  modes: Accessor<readonly ("dark" | "light")[]>
  supports(mode: "dark" | "light"): boolean
  isMonochrome: Accessor<boolean>
  locked: Accessor<boolean>
  lock(): void
  unlock(): void
  setMode(mode?: "dark" | "light", persist?: boolean): boolean
  set(theme: string): boolean
  afterPaint(): void
  onError(handler: ThemeErrorHandler): () => void
  readonly ready: boolean
}

type ThemeContextValue = {
  current: ComponentTheme
  themes: Themes
  readonly ready: boolean
}

const [store, setStore] = createStore<State>({
  mode: "dark",
  lock: undefined,
  active: "ocgnull",
  ready: false,
})
const [themeSources, setThemeSources] = createSignal(allThemes())

subscribeThemes(setThemeSources)

const themeContext = createSimpleContext({
  name: "Theme",
  init: (props: { mode: "dark" | "light"; source: ThemeSource; inline?: boolean }): ThemeContextValue => {
    const renderer = useRenderer()
    const configState = useConfig()
    const newDesigns = useNewDesigns()
    const config = configState.data
    const themes = props.source
    const inline = props.inline === true
    const cache = useStorageOptional()?.store<{ colors?: TerminalColors }>("system-theme", { initial: {} })

    setStore(
      produce((draft) => {
        const lock = config.theme?.mode === "dark" || config.theme?.mode === "light" ? config.theme.mode : undefined
        const mode = lock ?? renderer.themeMode ?? props.mode
        draft.mode = mode
        draft.lock = lock
        draft.active = config.theme?.name || "ocgnull"
        draft.ready = false
      }),
    )
    let committedTheme = store.active

    createEffect(
      on(
        () => config.theme?.name,
        (name) => {
          const theme = name || "ocgnull"
          committedTheme = theme
          if (store.active === theme) return
          setStore("active", theme)
          if (theme === "system") refreshPalette()
        },
        { defer: true },
      ),
    )

    createEffect(() => {
      const mode = config.theme?.mode
      untrack(() => {
        if (mode === "dark" || mode === "light") {
          pin(mode, false)
          return
        }
        if (mode === "system" && store.lock !== undefined) free(false)
      })
    })

    function syncCustomThemes() {
      return themes
        .discover()
        .then((themes) => {
          setCustomThemes(themes)
        })
        .catch(() => setStore("active", "ocgnull"))
    }

    onMount(() => {
      // Terminal palette queries serialize with frame output. First paint uses the cached palette or built-in fallback.
      void syncCustomThemes().finally(() => {
        tokens()
        setStore("ready", true)
      })
    })

    const appearance = observeAppearance(renderer, () => {
      if (!store.lock) apply(appearance.current() ?? renderer.themeMode ?? props.mode)
    })
    const cachedPalette = cache?.[0].colors
    let palette = usablePalette(cachedPalette) ? cachedPalette : undefined
    const applyPalette = () => {
      if (palette) setSystemTheme(generateSystem(palette, store.mode))
    }
    if (palette) {
      const mode = store.lock ?? appearance.current() ?? renderer.themeMode ?? terminalMode(palette) ?? store.mode
      if (store.mode !== mode) setStore("mode", mode)
      applyPalette()
    } else setSystemTheme(undefined)

    let canProbe = false
    let probing = false
    let queued = false
    let disposed = false
    // OpenTUI emits palette for each query result and again for a reply that arrives after its query ended.
    const handlePalette = (colors: TerminalColors) => {
      if (disposed || !usablePalette(colors)) return
      palette = colors
      const mode = store.lock ?? appearance.current() ?? terminalMode(colors) ?? store.mode
      if (store.mode !== mode) setStore("mode", mode)
      applyPalette()
      void cache?.[1]((draft) => {
        draft.colors = colors
      }).catch(() => {})
    }
    renderer.on(CliRenderEvents.PALETTE, handlePalette)
    function refreshPalette() {
      if (store.active !== "system") return
      queued = true
      if (!canProbe || probing || disposed) return

      queued = false
      probing = true
      // Clearing does not cancel a query already owned by the renderer. Share it, then run one fresh query.
      const retry = renderer.paletteDetectionStatus === "detecting"
      renderer.clearPaletteCache()
      void renderer
        .getPalette({ size: 16 })
        .then(handlePalette)
        .catch(() => {})
        .finally(() => {
          probing = false
          if (disposed || (!retry && !queued)) return
          refreshPalette()
        })
    }

    function afterPaint() {
      canProbe = true
      refreshPalette()
    }

    function apply(mode: "dark" | "light") {
      if (store.mode !== mode) {
        setStore("mode", mode)
        applyPalette()
      }
      refreshPalette()
    }

    const committed = { lock: store.lock as "dark" | "light" | undefined, mode: store.mode as "dark" | "light" }
    let modeRequest = 0
    let themeRequest = 0
    function pin(mode: "dark" | "light" = store.mode, persist = true) {
      setStore("lock", mode)
      apply(mode)
      if (!persist || !configState.canUpdate) {
        committed.lock = mode
        committed.mode = mode
        return
      }
      const request = ++modeRequest
      void configState
        .update((draft) => {
          draft.theme = { ...draft.theme, mode }
        })
        .then(() => {
          committed.lock = mode
          committed.mode = mode
        })
        .catch(() => {
          if (request !== modeRequest) return
          restoreCommitted()
        })
    }

    function restoreCommitted() {
      setStore("lock", committed.lock)
      if (committed.lock === undefined) {
        apply(appearance.current() ?? renderer.themeMode ?? props.mode)
        return
      }
      if (committed.mode !== store.mode) apply(committed.mode)
    }

    function free(persist = true) {
      setStore("lock", undefined)
      apply(appearance.current() ?? renderer.themeMode ?? props.mode)
      if (!persist || !configState.canUpdate) {
        committed.lock = undefined
        committed.mode = store.mode
        return
      }
      const request = ++modeRequest
      void configState
        .update((draft) => {
          draft.theme = { ...draft.theme, mode: "system" }
        })
        .then(() => {
          committed.lock = undefined
          committed.mode = store.mode
        })
        .catch(() => {
          if (request !== modeRequest) return
          restoreCommitted()
        })
    }

    const handleMode = (mode: "dark" | "light") => {
      if (store.lock) return
      apply(appearance.current() ?? mode)
    }
    renderer.on(CliRenderEvents.THEME_MODE, handleMode)

    let themeRefreshTimeouts: ReturnType<typeof setTimeout>[] = []
    const refreshThemes = () => {
      for (const timeout of themeRefreshTimeouts) clearTimeout(timeout)
      themeRefreshTimeouts = THEME_REFRESH_DELAYS.map((delay) =>
        setTimeout(() => {
          refreshPalette()
          if (delay === THEME_REFRESH_DELAYS[THEME_REFRESH_DELAYS.length - 1]) void syncCustomThemes()
        }, delay),
      )
    }
    const unsubscribeRefresh = themes.subscribeRefresh?.(refreshThemes)

    onCleanup(() => {
      disposed = true
      appearance.dispose()
      if (!inline) restoreTerminalCanvas()
      renderer.off(CliRenderEvents.THEME_MODE, handleMode)
      renderer.off(CliRenderEvents.PALETTE, handlePalette)
      unsubscribeRefresh?.()
      for (const timeout of themeRefreshTimeouts) clearTimeout(timeout)
      themeRefreshTimeouts.length = 0
    })

    const available = themeSources
    const alias = (name: string) => name === "opencode2" && !available()[name] ? "opencode" : name
    const has = (name: string) => Boolean(name) && available()[alias(name)] !== undefined

    const initStarted = performance.now()
    const selected = createMemo(() => {
      const sources = available()
      const active = alias(store.active)
      const name = sources[active] ? active : "ocgnull"
      try {
        return loadTheme(sources[name], name, store.mode, newDesigns())
      } catch (error) {
        if (name === "ocgnull") throw error
        themeErrors.emit(name, error)
        setStore("active", "ocgnull")
        return loadTheme(sources.ocgnull, "ocgnull", store.mode, newDesigns())
      }
    })
    const modes = () => selected().modes
    const mode = () => selected().mode
    const tokens = () => selected().theme
    tokens()
    themePerformance.set("Init", `${(performance.now() - initStarted).toFixed(2)} ms`)
    const current = createComponentTheme(tokens)

    const isMonochrome = createMemo(() => (available()[alias(store.active)] ?? available().ocgnull) === getOcgnullTheme())
    createEffect(() => {
      if (inline || !isMonochrome()) return
      const scheme = mode()
      const paint = (buffer: import("@opentui/core").OptimizedBuffer) => renderMonochrome(buffer, scheme, renderer)
      renderer.addPostProcessFn(paint)
      onCleanup(() => renderer.removePostProcessFn(paint))
    })
    createEffect(() => {
      const t = tokens()
      // Inline surfaces share the split footer with the direct transcript. The transcript owns the
      // terminal canvas and background; a dialog host must never recolor scrollback with OSC 11.
      if (inline) {
        renderer.setSelectionColors(t.background.selection, t.text.selection)
        return
      }
      renderer.setBackgroundColor(t.background.base)
      if (!isMonochrome()) {
        restoreTerminalCanvas()
        return
      }
      applyTerminalCanvas({
        bg: rgbaToHex(t.background.base),
        fg: rgbaToHex(t.text.base),
        bold: rgbaToHex(t.hue.neutral[100]),
        cursor: rgbaToHex(t.hue.neutral[100]),
        steadyBlockCursor: config.cursor.style === "block" && !config.cursor.blinking,
      })
    })
    if (!inline) {
      createEffect(() => renderer.setSelectionColors(tokens().background.selection, tokens().text.selection))
    }

    const currentSyntax = createSyntaxStyleMemo(() => generateSyntax(tokens(), renderer.nativeScene))
    const service: Themes = {
      current,
      currentTokens: tokens,
      currentSyntax,
      get selected() {
        return alias(store.active)
      },
      all: available,
      has,
      mode,
      modes,
      supports: (requested) => modes().includes(requested),
      isMonochrome,
      locked: () => store.lock !== undefined,
      lock: () => pin(mode()),
      unlock: free,
      setMode(requested = mode(), persist = true) {
        if (!modes().includes(requested)) return false
        pin(requested, persist)
        return true
      },
      set(requested: string) {
        if (!has(requested)) return false
        const theme = alias(requested)
        setStore("active", theme)
        if (theme === "system") refreshPalette()
        if (!configState.canUpdate) {
          committedTheme = theme
          return true
        }
        const request = ++themeRequest
        void configState
          .update((draft) => {
            draft.theme = { ...draft.theme, name: theme }
          })
          .then(() => {
            committedTheme = theme
          })
          .catch(() => {
            if (request !== themeRequest) return
            setStore("active", committedTheme)
            if (committedTheme === "system") refreshPalette()
          })
        return true
      },
      afterPaint,
      onError: themeErrors.onError,
      get ready() {
        return store.ready
      },
    }
    return {
      current,
      themes: service,
      get ready() {
        return service.ready
      },
    }
  },
})

export function useThemes() {
  return themeContext.use().themes
}
export function useTheme(): ComponentTheme {
  return themeContext.use().current
}
export function useTextCursor(theme: ComponentTheme) {
  const { isMonochrome } = useThemes()
  return () => (isMonochrome() ? theme.hue.neutral[100] : theme.text.base)
}
export const ThemeProvider = themeContext.provider

/** Switches the ambient theme surface without remounting children; undefined inherits the enclosing view. */
export function ThemeContextProvider(props: ParentProps<{ context: SurfaceName | undefined }>) {
  const value = themeContext.use()
  const current = createComponentTheme(() => {
    const name = props.context
    return name ? value.themes.currentTokens().surface(name) : value.current
  })
  return (
    <themeContext.context.Provider value={{ current, themes: value.themes, ready: value.ready }}>
      {props.children}
    </themeContext.context.Provider>
  )
}

function usablePalette(colors: TerminalColors | undefined): colors is TerminalColors {
  return Boolean(
    colors && (colors.defaultBackground ?? colors.palette[0]) && (colors.defaultForeground ?? colors.palette[7]),
  )
}

function loadTheme(source: ThemeDocumentSource, name: string, requested: "dark" | "light", newDesigns: boolean) {
  const document = parseTheme(source, name, { newDesigns })
  const modes = themeModes(document)
  const mode = modes.includes(requested) ? requested : (modes[0] ?? requested)
  return { modes, mode, theme: resolveThemeDocument(document, mode) }
}

export function createSyntaxStyleMemo(factory: () => SyntaxStyle) {
  const renderer = useRenderer()
  const retained = new Set<SyntaxStyle>()
  let current: SyntaxStyle | undefined

  const release = (style: SyntaxStyle) => {
    retained.add(style)
    void renderer
      .idle()
      .catch(() => {})
      .finally(() => {
        if (!retained.delete(style)) return
        style.destroy()
      })
  }

  onCleanup(() => {
    if (current) release(current)
  })

  return createMemo(() => {
    const previous = current
    current = factory()
    if (previous) release(previous)
    return current
  })
}
