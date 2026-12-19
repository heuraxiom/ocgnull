/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { mkdir, rename, symlink } from "node:fs/promises"
import path from "node:path"
import { ConfigProvider, resolve, useConfig, type Interface } from "../src/config"
import { tmpdir } from "./fixture/fixture"

// Windows needs elevated rights to create file symlinks.
test.skipIf(process.platform === "win32")("reloads when the target of a symlinked config file changes", async () => {
  await using tmp = await tmpdir()
  const config = path.join(tmp.path, "config")
  const dotfiles = path.join(tmp.path, "dotfiles")
  const target = path.join(dotfiles, "cli.json")
  const link = path.join(config, "cli.json")
  await mkdir(path.join(tmp.path, "staging"))
  await Bun.write(path.join(tmp.path, "staging-dotfiles", "cli.json"), JSON.stringify({ mouse: true }))
  await symlink(target, path.join(tmp.path, "staging", "cli.json"))
  // macOS can report events from just before a watch starts; renaming the directories into place leaves none under them.
  await rename(path.join(tmp.path, "staging"), config)
  await rename(path.join(tmp.path, "staging-dotfiles"), dotfiles)
  const service: Interface = {
    path: link,
    get: () => Bun.file(link).json(),
    update: () => Promise.reject(new Error("unused")),
  }
  let context: ReturnType<typeof useConfig> | undefined

  function Consumer() {
    context = useConfig()
    return <text>config</text>
  }

  const app = await testRender(
    () => (
      <ConfigProvider config={resolve({ mouse: true }, { terminalSuspend: true })} service={service}>
        <Consumer />
      </ConfigProvider>
    ),
    { width: 40, height: 5 },
  )
  try {
    await app.renderOnce()
    // The watch may start after the first write, so write again until it reloads.
    const deadline = Date.now() + 5_000
    while (context?.data.mouse !== false && Date.now() < deadline) {
      await Bun.write(target, JSON.stringify({ mouse: false }))
      await Bun.sleep(100)
    }
    expect(context?.data.mouse).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})

async function mountConfig(service: Interface, initial = resolve({ mouse: true }, { terminalSuspend: true })) {
  let context: ReturnType<typeof useConfig> | undefined
  function Consumer() {
    context = useConfig()
    return <text>config</text>
  }
  const app = await testRender(
    () => (
      <ConfigProvider config={initial} service={service}>
        <Consumer />
      </ConfigProvider>
    ),
    { width: 40, height: 5 },
  )
  await app.renderOnce()
  return {
    app,
    get context() {
      if (!context) throw new Error("expected config context")
      return context
    },
    cleanup() {
      app.renderer.destroy()
    },
  }
}

test("reload applies a successful config read and increments revision", async () => {
  let info = { mouse: true }
  const service: Interface = {
    get: async () => info,
    update: async (update) => {
      const next = structuredClone(info)
      update(next)
      info = next
      return info
    },
  }
  const fixture = await mountConfig(service)
  try {
    const revision = fixture.context.revision()
    info = { mouse: false }
    await fixture.context.reload()
    await fixture.app.renderOnce()
    expect(fixture.context.revision()).toBe(revision + 1)
    expect(fixture.context.data.mouse).toBe(false)
    expect(fixture.context.error()).toBeUndefined()
  } finally {
    fixture.cleanup()
  }
})

test("a failed update surfaces error and rethrows without advancing revision", async () => {
  const service: Interface = {
    get: async () => ({ mouse: true }),
    update: async () => {
      throw new Error("disk full")
    },
  }
  const fixture = await mountConfig(service)
  try {
    const revision = fixture.context.revision()
    await expect(fixture.context.update((draft) => void (draft.mouse = false))).rejects.toThrow("disk full")
    expect(fixture.context.error()).toBe("disk full")
    expect(fixture.context.revision()).toBe(revision)
  } finally {
    fixture.cleanup()
  }
})

test.skipIf(process.platform === "win32")("watcher failure reports error without rejecting", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "cli.json")
  await Bun.write(file, JSON.stringify({ mouse: true }))
  let fail = false
  const service: Interface = {
    path: file,
    get: async () => {
      if (fail) throw new Error("invalid config file")
      return { mouse: true }
    },
    update: async () => {
      throw new Error("unused")
    },
  }
  const fixture = await mountConfig(service)
  try {
    fail = true
    const deadline = Date.now() + 5_000
    while (fixture.context.error() === undefined && Date.now() < deadline) {
      await Bun.write(file, JSON.stringify({ mouse: false }))
      await Bun.sleep(100)
    }
    expect(fixture.context.error()).toBe("invalid config file")
  } finally {
    fixture.cleanup()
  }
})
