import path from "path"
import { onMount, useContext } from "solid-js"
import { createStore, produce, unwrap } from "solid-js/store"
import { ClientContext } from "../context/client"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, readText, writeText } from "../util/persistence"
import { parsePromptInfo, persistablePrompt, promptServer, prunePromptMedia, type PromptInfo } from "./history"

export type StashEntry = {
  prompt: PromptInfo
  timestamp: number
}

export const MAX_STASH_ENTRIES = 50

export function parsePromptStash(text: string) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        const value = JSON.parse(line) as unknown
        if (!value || typeof value !== "object") return
        const entry = value as Record<string, unknown>
        const prompt = parsePromptInfo(entry.prompt)
        if (!prompt || typeof entry.timestamp !== "number") return
        return { prompt, timestamp: entry.timestamp }
      } catch {
        return undefined
      }
    })
    .filter((line): line is StashEntry => line !== undefined)
    .slice(-MAX_STASH_ENTRIES)
}

export const { use: usePromptStash, provider: PromptStashProvider } = createSimpleContext({
  name: "PromptStash",
  init: () => {
    const paths = useTuiPaths()
    const client = useContext(ClientContext)
    const stashPath = path.join(paths.state, "prompt-stash.jsonl")
    const loaded = Promise.withResolvers<void>()
    onMount(async () => {
      const lines = parsePromptStash(await readText(stashPath).catch(() => ""))
      setStore("entries", lines)
      if (lines.length > 0)
        writeText(stashPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n").catch(() => {})
      await prunePromptMedia(paths.state)
      loaded.resolve()
    })

    const [store, setStore] = createStore({ entries: [] as StashEntry[] })

    return {
      /** Settles once the entries are read and the kept videos none of them name are pruned. */
      loaded: loaded.promise,
      list() {
        return store.entries
      },
      /** Returns once the entry is written, and the kept videos it no longer names are pruned. */
      push(entry: Omit<StashEntry, "timestamp">) {
        const stash = structuredClone({
          prompt: persistablePrompt(unwrap(entry.prompt), paths.state, promptServer(client?.url)),
          timestamp: Date.now(),
        })
        const dropped =
          store.entries.length >= MAX_STASH_ENTRIES ? structuredClone(unwrap(store.entries[0])) : undefined
        let trimmed = false
        setStore(
          produce((draft) => {
            draft.entries.push(stash)
            if (draft.entries.length > MAX_STASH_ENTRIES) {
              draft.entries = draft.entries.slice(-MAX_STASH_ENTRIES)
              trimmed = true
            }
          }),
        )

        const persisted = trimmed
          ? writeText(stashPath, store.entries.map((line) => JSON.stringify(line)).join("\n") + "\n").then(() =>
              prunePromptMedia(paths.state).catch(() => {}),
            )
          : appendText(stashPath, JSON.stringify(stash) + "\n")
        return persisted.catch((error) => {
          setStore(
            produce((draft) => {
              const index = draft.entries.findIndex((item) => item.timestamp === stash.timestamp)
              if (index !== -1) draft.entries.splice(index, 1)
              if (dropped && !draft.entries.some((item) => item.timestamp === dropped.timestamp)) {
                draft.entries.unshift(dropped)
              }
            }),
          )
          throw error
        })
      },
      pop() {
        if (store.entries.length === 0) return undefined
        const entry = store.entries[store.entries.length - 1]
        setStore(produce((draft) => void draft.entries.pop()))
        writeText(
          stashPath,
          store.entries.length > 0 ? store.entries.map((line) => JSON.stringify(line)).join("\n") + "\n" : "",
        ).catch(() => {})
        return entry
      },
      remove(index: number) {
        if (index < 0 || index >= store.entries.length) return
        setStore(produce((draft) => void draft.entries.splice(index, 1)))
        writeText(
          stashPath,
          store.entries.length > 0 ? store.entries.map((line) => JSON.stringify(line)).join("\n") + "\n" : "",
        ).catch(() => {})
      },
    }
  },
})
