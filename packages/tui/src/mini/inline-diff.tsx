/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createResource, createSignal, Show, type JSX } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import type { LocationRef } from "@opencode/client"
import { useClient } from "../context/client"
import { useData, locationKey } from "../context/data"
import { useConfig } from "../config"
import { useTheme } from "../context/theme"
import { Dialog } from "../ui/dialog"
import { useStorage } from "../context/storage"
import { Keymap } from "../context/keymap"
import {
  VCS_SOURCES,
  DiffBaseDialog,
  DiffViewerContent,
  needsBase,
  normalizeDiffs,
  type DiffMode,
} from "../feature-plugins/system/diff-viewer"

const VCS_DIFF_CONTEXT_LINES = 12

type DiffMemory = { source?: DiffMode; bases: Record<string, string> }

export function InlineDiffSurface(props: { sessionID?: string; location?: LocationRef; onClose: () => void }) {
  const client = useClient()
  const data = useData()
  const config = useConfig()
  const theme = useTheme()
  const storage = useStorage()
  const keymap = Keymap.use()
  const shortcuts = Keymap.useShortcuts()

  const [memory, updateMemory] = storage.memory<DiffMemory>("inline-diff-review", { initial: { bases: {} } })
  const sessionID = () => props.sessionID
  const sources = (): readonly DiffMode[] => (sessionID() ? [...VCS_SOURCES, "turn"] : VCS_SOURCES)
  const initialMode = memory.source ?? config.data.diffs?.source ?? "branch"
  const [mode, setMode] = createSignal<DiffMode>(sources().includes(initialMode) ? initialMode : "branch")
  const location = createMemo<LocationRef | undefined>(
    () => {
      const id = sessionID()
      return id ? data.session.get(id)?.location : (props.location ?? data.location.default())
    },
    undefined,
    { equals: (a, b) => (a === undefined || b === undefined ? a === b : locationKey(a) === locationKey(b)) },
  )
  const baseKey = createMemo(() => {
    const target = location()
    return target ? JSON.stringify([locationKey(target), data.location.vcs.info(target)?.branch.current]) : ""
  })
  const selectedBase = () => (location() ? memory.bases[baseKey()] : undefined)
  const bases = new Map<string, ReturnType<typeof client.api.vcs.base>>()
  const [reportedBases, setReportedBases] = createSignal<ReadonlyMap<string, { ref: string; name: string } | null>>(
    new Map(),
  )
  const loadBase = (target: LocationRef, key: string) => {
    const cached = bases.get(key)
    if (cached) return cached
    const pending = client.api.vcs.base({ location: target }).then((result) => {
      setReportedBases((known) => new Map(known).set(key, result.data))
      return result
    })
    bases.set(key, pending)
    void pending.catch(() => {
      if (bases.get(key) === pending) bases.delete(key)
    })
    return pending
  }
  const diffInput = createMemo(() => {
    const current = mode()
    const id = sessionID()
    if (current === "turn" && id) return { mode: current, sessionID: id }
    const vcs = current === "turn" ? "branch" : current
    const target = location()
    if (!target) return undefined
    return {
      mode: vcs,
      location: target,
      key: baseKey(),
      selected: needsBase(vcs) ? selectedBase() : undefined,
    }
  })
  const [diff, { refetch }] = createResource(diffInput, async (input) => {
    if (!input) return { base: null, files: [] }
    if (input.mode === "turn") {
      return {
        base: null,
        files: normalizeDiffs(
          await client.api.session.diff({ sessionID: input.sessionID!, context: VCS_DIFF_CONTEXT_LINES }),
        ),
      }
    }
    const base = !needsBase(input.mode)
      ? undefined
      : input.selected
        ? { name: input.selected, ref: input.selected }
        : (await loadBase(input.location, input.key)).data
    if (input !== diffInput() || (input.mode === "committed" && !base)) {
      return { base: null, files: [] }
    }
    const result = await client.api.vcs.diff({
      location: input.location,
      mode: input.mode,
      ...(base ? { base: base.ref } : {}),
      context: VCS_DIFF_CONTEXT_LINES,
    })
    return { base, files: normalizeDiffs(result.data ?? []) }
  })

  createEffect((previous) => {
    if (mode() !== "turn") return undefined
    const id = sessionID()
    const status = id ? data.session.status(id) : undefined
    if (previous === "running" && status === "idle") void refetch()
    return status
  })

  type SubView = { render: () => JSX.Element; onClose?: () => void }
  const [sub, setSub] = createSignal<SubView>()
  const closeSub = () => {
    const current = sub()
    setSub(undefined)
    current?.onClose?.()
  }
  const subDialog = {
    show(render: () => JSX.Element, onClose?: () => void) {
      setSub({ render, onClose })
    },
    clear() {
      closeSub()
    },
    set() {},
  }

  const context = {
    client: client.api,
    data,
    theme,
    keymap: {
      layer: (input: () => import("@opencode/plugin/tui/context").KeymapLayer) =>
        Keymap.createLayer(() => ({ mode: "modal", priority: 1, ...input() })),
      dispatch: keymap.dispatch,
      shortcuts: shortcuts.list,
      commands: () => [],
      pending: () => false,
      active: () => true,
      mode: () => keymap.mode.current(),
    },
    storage: {
      store: (key: string, options: { initial: Record<string, unknown>; key?: string }) =>
        storage.store(`inline.${key}`, options),
      memory: (key: string, options: { initial: Record<string, unknown> }) => storage.memory(`inline.${key}`, options),
    },
    ui: {
      dialog: subDialog,
      format: { path: (value: string) => value },
    },
  } as unknown as Plugin.Context

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: sub() !== undefined,
    priority: 5,
    commands: [
      {
        bind: "escape",
        title: "Close dialog",
        group: "Dialog",
        run: () => closeSub(),
      },
    ],
  }))

  const waitingLocation = () => mode() !== "turn" && location() === undefined
  const sourceBase = () => {
    if (!location()) return undefined
    const ref = selectedBase()
    return ref ? { name: ref, ref } : (reportedBases().get(baseKey()) ?? undefined)
  }
  const result = () => (diff.error || diff.loading || waitingLocation() ? undefined : diff())
  const sourceDetail = () => {
    if (mode() === "turn") return diff.error ? "Diff unavailable" : undefined
    if (waitingLocation()) return "Resolving diff…"
    if (mode() === "working") return "vs HEAD"
    if (diff.error) return "Base or diff unavailable"
    if (!result()) return "Resolving diff…"
    const base = result()?.base
    if (!base) return "Base not reported"
    return `vs ${base.name}`
  }

  return (
    <box width="100%" height="100%" position="relative">
      <DiffViewerContent
        context={context}
        files={result()?.files ?? []}
        loading={diff.loading || waitingLocation()}
        error={diff.error}
        mode={mode()}
        sources={sources()}
        sourceDetail={sourceDetail()}
        sourceBase={sourceBase()}
        unavailable={mode() === "committed" && !!result() && !result()?.base}
        preferences={config.data.diffs}
        disableImages
        onPreferencesChange={(value) => {
          void config
            .update((draft) => {
              draft.diffs = { ...draft.diffs, ...value }
            })
            .catch(() => {})
        }}
        onClose={() => {
          subDialog.clear()
          props.onClose()
        }}
        onSwitchSource={(next) => {
          updateMemory((draft) => {
            draft.source = next
          })
          setMode(next)
        }}
        onChooseBase={() => {
          const currentLocation = location()
          if (!currentLocation) return
          const target = { ...currentLocation }
          const key = baseKey()
          if (!memory.bases[key]) void loadBase(target, key).catch(() => {})
          subDialog.show(() => (
            <DiffBaseDialog
              context={context}
              location={target}
              current={memory.bases[key] ?? reportedBases().get(key)?.ref}
              onSelect={(ref) =>
                updateMemory((draft) => {
                  draft.bases[key] = ref
                })
              }
            />
          ))
        }}
      />
      <Show when={sub()}>
        {(current) => (
          <box position="absolute" left={0} top={0} width="100%" height="100%" zIndex={10}>
            <Dialog onClose={closeSub} fit size="medium">
              {current().render()}
            </Dialog>
          </box>
        )}
      </Show>
    </box>
  )
}
