// Shared transcript presentation state for direct interactive mode.
//
// Expansion overrides are kept in memory per session and shared by the
// append-only scrollback replay and the history surface. Grouping helpers
// mirror the fullscreen exploration/instruction rules without importing the
// fullscreen view tree.
import { createSignal } from "solid-js"
import { canonicalToolName } from "../util/tool-display"
import type { SessionMessageInfo } from "@opencode/client"

type ExpansionMap = Map<string, boolean>

const overrides = new Map<string, ExpansionMap>()
const [version, setVersion] = createSignal(0)

function sessionKey(sessionID: string | undefined) {
  return sessionID && sessionID !== "dummy" ? sessionID : "default"
}

export function expansionVersion() {
  return version()
}

export function getExpansionOverride(sessionID: string | undefined, key: string): boolean | undefined {
  version()
  return overrides.get(sessionKey(sessionID))?.get(key)
}

export function expansionOverrides(sessionID: string | undefined): ReadonlyMap<string, boolean> {
  version()
  return overrides.get(sessionKey(sessionID)) ?? new Map<string, boolean>()
}

export function setExpansionOverride(sessionID: string | undefined, key: string, expanded: boolean) {
  const id = sessionKey(sessionID)
  const current = overrides.get(id) ?? new Map<string, boolean>()
  if (current.get(key) === expanded) return
  current.set(key, expanded)
  overrides.set(id, current)
  setVersion((value) => value + 1)
}

export function toggleExpansionOverride(sessionID: string | undefined, key: string, defaultExpanded = false) {
  const current = getExpansionOverride(sessionID, key) ?? defaultExpanded
  setExpansionOverride(sessionID, key, !current)
  return !current
}

export function clearExpansionOverrides(sessionID: string | undefined) {
  if (!overrides.delete(sessionKey(sessionID))) return
  setVersion((value) => value + 1)
}

export const expansionKey = {
  tool(messageID: string, partID: string) {
    return `tool:${messageID}:${partID}`
  },
  message(messageID: string) {
    return `message:${messageID}`
  },
  explorationGroup(messageID: string, partID: string) {
    return `explore:${messageID}:${partID}`
  },
  instructionsGroup(messageID: string) {
    return `instructions:${messageID}`
  },
}

export function toolExpanded(sessionID: string | undefined, messageID: string, partID: string) {
  return (
    getExpansionOverride(sessionID, expansionKey.tool(messageID, partID)) ??
    getExpansionOverride(sessionID, expansionKey.message(messageID))
  )
}

const EXPLORATION_TOOLS = new Set(["read", "glob", "grep", "webfetch", "websearch"])

export function isExplorationTool(name: string | undefined) {
  if (!name) return false
  return EXPLORATION_TOOLS.has(canonicalToolName(name))
}

function explorationName(name: string) {
  const tool = canonicalToolName(name)
  if (tool === "grep" || tool === "glob" || tool === "websearch") return "search"
  if (tool === "webfetch") return "fetch"
  return tool
}

export function explorationGroupLabel(names: readonly string[], completed: boolean) {
  const counts = names.reduce<Record<string, number>>((result, name) => {
    const key = explorationName(name)
    result[key] = (result[key] ?? 0) + 1
    return result
  }, {})
  const parts = Object.entries(counts).map(
    ([name, count]) =>
      `${count} ${count === 1 ? name : name === "search" || name === "fetch" ? `${name}es` : `${name}s`}`,
  )
  const prefix = completed ? "Explored" : "Exploring"
  return parts.length > 0 ? `${prefix}: ${parts.join(", ")}` : prefix
}

export function instructionPaths(message: SessionMessageInfo | undefined): string[] {
  if (message?.type !== "synthetic") return []
  const instruction = (message.metadata as { instruction?: unknown } | undefined)?.instruction
  if (typeof instruction !== "object" || instruction === null || Array.isArray(instruction)) return []
  const paths = (instruction as { paths?: unknown }).paths
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string") : []
}

export function instructionGroupLabel(count: number) {
  return `Instructions: ${count} ${count === 1 ? "file" : "files"}`
}

