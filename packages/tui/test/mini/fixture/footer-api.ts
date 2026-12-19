import type { FooterApi, FooterEvent, RunPrompt, StreamCommit } from "../../../src/mini/types"

export function createFooterApiFixture(input: { events?: FooterEvent[]; commits?: StreamCommit[] } = {}) {
  const prompts = new Set<(input: RunPrompt) => void>()
  const closes = new Set<() => void>()
  let ready!: () => void
  const promptReady = new Promise<void>((resolve) => {
    ready = resolve
  })
  const events = input.events ?? []
  const commits = input.commits ?? []
  const calls: Array<{ type: "event"; value: FooterEvent } | { type: "commit"; value: StreamCommit }> = []
  const replaced: Array<{ prompt: RunPrompt; cursor?: number }> = []
  let prompt: RunPrompt | undefined
  let promptCursor: number | undefined
  let closed = false

  const api: FooterApi = {
    get isClosed() {
      return closed
    },
    onPrompt(fn) {
      prompts.add(fn)
      ready()
      return () => prompts.delete(fn)
    },
    onClose(fn) {
      if (closed) {
        fn()
        return () => {}
      }
      closes.add(fn)
      return () => closes.delete(fn)
    },
    event(next) {
      events.push(next)
      calls.push({ type: "event", value: next })
    },
    append(next) {
      commits.push(next)
      calls.push({ type: "commit", value: next })
    },
    idle: () => Promise.resolve(),
    getPrompt: () => prompt,
    getPromptCursor: () => promptCursor,
    replacePrompt(next, cursor) {
      prompt = next
      promptCursor = cursor
      replaced.push({ prompt: next, cursor })
    },
    close() {
      if (closed) return
      closed = true
      for (const fn of [...closes]) fn()
    },
    destroy() {
      api.close()
      prompts.clear()
      closes.clear()
    },
  }

  return {
    api,
    events,
    commits,
    calls,
    replaced,
    promptReady,
    prompt: () => prompt,
    promptCursor: () => promptCursor,
    setPrompt(next: RunPrompt | undefined, cursor?: number) {
      prompt = next
      promptCursor = cursor
    },
    submit(text: string | RunPrompt, mode?: RunPrompt["mode"], delivery?: RunPrompt["delivery"]) {
      if (prompts.size === 0) return false
      const prompt: RunPrompt =
        typeof text === "string"
          ? { text, parts: [], ...(mode ? { mode } : {}), ...(delivery ? { delivery } : {}) }
          : text
      for (const fn of [...prompts]) fn(prompt)
      return true
    },
  }
}
