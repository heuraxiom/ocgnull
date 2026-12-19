import { expect, test } from "bun:test"
import { historyToPrompt, promptToHistory } from "../../src/mini/history-bridge"

test("history conversion keeps metadata and mode while dropping media bytes", () => {
  const prompt = {
    text: "check this",
    mode: "shell" as const,
    parts: [
      { type: "file" as const, url: "data:image/png;base64,AAAA", filename: "shot.png", mime: "image/png" },
      {
        type: "file" as const,
        url: "file:///tmp/notes.txt",
        filename: "notes.txt",
        description: "notes",
        source: { type: "file" as const, path: "notes.txt", text: { start: 0, end: 11, value: "@notes.txt" } },
      },
      { type: "agent" as const, name: "build", source: { start: 12, end: 18, value: "@build" } },
      { type: "skill" as const, id: "demo", source: { start: 19, end: 24, value: "@demo" } },
    ],
  }
  const info = promptToHistory(prompt)
  expect(info).toMatchObject({ text: "check this", mode: "shell" })
  expect(info!.files?.map((file) => file.uri)).toEqual(["file:///tmp/notes.txt"])
  expect(info!.files?.[0]).toMatchObject({
    name: "notes.txt",
    description: "notes",
    mention: { start: 0, end: 11, text: "@notes.txt" },
  })
  expect(info!.agents?.[0]).toMatchObject({ name: "build", mention: { start: 12, end: 18, text: "@build" } })
  expect(info!.skills?.[0]).toMatchObject({ id: "demo", mention: { start: 19, end: 24, text: "@demo" } })
  expect(JSON.stringify(info)).not.toContain("base64")
  const restored = historyToPrompt(info!)
  expect(restored.mode).toBe("shell")
  expect(restored.text).toBe("check this")
  expect(restored.parts).toEqual([
    {
      type: "file",
      url: "file:///tmp/notes.txt",
      filename: "notes.txt",
      description: "notes",
      source: { type: "file", path: "notes.txt", text: { start: 0, end: 11, value: "@notes.txt" } },
    },
    { type: "agent", name: "build", source: { start: 12, end: 18, value: "@build" } },
    { type: "skill", id: "demo", source: { start: 19, end: 24, value: "@demo" } },
  ])
})

test("history conversion ignores empty prompts", () => {
  expect(promptToHistory({ text: "   ", parts: [] })).toBeUndefined()
})
