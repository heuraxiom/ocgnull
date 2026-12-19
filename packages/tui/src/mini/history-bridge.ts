import type { PromptInfo } from "../prompt/history"
import type { RunPrompt, RunPromptPart } from "./types"

const MEDIA_DATA = /^data:(?:image|video)\//i

/** Converts a live Mini prompt to profile-history metadata without retaining media bytes. */
export function promptToHistory(prompt: RunPrompt): PromptInfo | undefined {
  const files: NonNullable<PromptInfo["files"]> = []
  const agents: NonNullable<PromptInfo["agents"]> = []
  const skills: NonNullable<PromptInfo["skills"]> = []
  for (const part of prompt.parts as RunPromptPart[]) {
    if (part.type === "file") {
      if (MEDIA_DATA.test(part.url)) continue
      files.push({
        uri: part.url,
        ...(part.filename ? { name: part.filename } : {}),
        ...(part.description ? { description: part.description } : {}),
        ...(part.source?.text
          ? { mention: { start: part.source.text.start, end: part.source.text.end, text: part.source.text.value } }
          : {}),
      })
    } else if (part.type === "agent") {
      agents.push({
        name: part.name,
        ...(part.source ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } } : {}),
      })
    } else if (part.type === "skill") {
      skills.push({
        id: part.id as NonNullable<PromptInfo["skills"]>[number]["id"],
        ...(part.source ? { mention: { start: part.source.start, end: part.source.end, text: part.source.value } } : {}),
      })
    }
  }
  if (!prompt.text.trim() && files.length === 0 && agents.length === 0 && skills.length === 0) return
  return {
    text: prompt.text,
    files,
    agents,
    skills,
    pasted: structuredClone(prompt.pasted ?? []),
    ...(prompt.mode === "shell" ? { mode: "shell" as const } : {}),
  }
}

export function historyToPrompt(info: PromptInfo): RunPrompt {
  return {
    text: info.text,
    ...(info.pasted?.length ? { pasted: structuredClone(info.pasted) } : {}),
    parts: [
      ...(info.files ?? []).map((file): RunPromptPart => ({
        type: "file",
        url: file.uri,
        ...(file.name ? { filename: file.name } : {}),
        ...(file.description ? { description: file.description } : {}),
        ...(file.mention
          ? {
              source: {
                type: "file",
                path: file.name ?? file.uri,
                text: { start: file.mention.start, end: file.mention.end, value: file.mention.text },
              },
            }
          : {}),
      })),
      ...(info.agents ?? []).map((agent): RunPromptPart => ({
        type: "agent",
        name: agent.name,
        ...(agent.mention
          ? { source: { start: agent.mention.start, end: agent.mention.end, value: agent.mention.text } }
          : {}),
      })),
      ...(info.skills ?? []).map((skill): RunPromptPart => ({
        type: "skill",
        id: String(skill.id),
        ...(skill.mention
          ? { source: { start: skill.mention.start, end: skill.mention.end, value: skill.mention.text } }
          : {}),
      })),
    ],
    ...(info.mode === "shell" ? { mode: "shell" as const } : {}),
  }
}
