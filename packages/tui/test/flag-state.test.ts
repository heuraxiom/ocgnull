import { afterEach, expect, test } from "bun:test"
import { flagState } from "../src/config/flag"

const previous = process.env.OCGNULL_FLAGS
afterEach(() => {
  if (previous === undefined) delete process.env.OCGNULL_FLAGS
  else process.env.OCGNULL_FLAGS = previous
})

function state(key: Parameters<typeof flagState>[0], experimental: Record<string, boolean> | undefined, channel: string, flags?: string) {
  if (flags === undefined) delete process.env.OCGNULL_FLAGS
  else process.env.OCGNULL_FLAGS = flags
  return flagState(key, experimental, channel)
}

test.each([
  ["local default enables a regular flag", "media_blob", undefined, "local", undefined, { enabled: true, source: "default" }],
  ["dev default enables a regular flag", "media_blob", undefined, "dev", undefined, { enabled: true, source: "default" }],
  ["release default keeps a regular flag off", "media_blob", undefined, "latest", undefined, { enabled: false, source: "default" }],
  ["env enables on release", "media_blob", undefined, "latest", "media_blob", { enabled: true, source: "env" }],
  ["env disables on local", "media_blob", { media_blob: true }, "local", " -media_blob ", { enabled: false, source: "env" }],
  ["last env entry wins", "media_blob", undefined, "latest", "media_blob,-media_blob", { enabled: false, source: "env" }],
  ["env all enables regular release flags", "media_blob", undefined, "latest", "all", { enabled: true, source: "env" }],
  ["env all and disable wins", "media_blob", undefined, "latest", "all,-media_blob", { enabled: false, source: "env" }],
  ["env all excludes opt-in-only flags", "todo", undefined, "latest", "all", { enabled: false, source: "default" }],
  ["env all excludes opt-in-only flags in local", "env_secrets", undefined, "local", "all", { enabled: false, source: "default" }],
  ["explicit env enables opt-in-only flag", "todo", undefined, "latest", "todo", { enabled: true, source: "env" }],
  ["explicit config enables opt-in-only flag", "model_speeds", { model_speeds: true }, "latest", undefined, { enabled: true, source: "config" }],
  ["experimental all_flags enables regular release flags", "media_blob", { all_flags: true }, "latest", undefined, { enabled: true, source: "config" }],
  ["experimental all_flags excludes opt-in-only flags", "todo", { all_flags: true }, "latest", undefined, { enabled: false, source: "default" }],
  ["config overrides local default", "media_blob", { media_blob: false }, "local", undefined, { enabled: false, source: "config" }],
  ["env overrides experimental all_flags", "media_blob", { all_flags: true, media_blob: false }, "local", "all", { enabled: true, source: "env" }],
  ["env disables regular release flag", "media_blob", undefined, "latest", "-media_blob", { enabled: false, source: "env" }],
  ["local_api defaults on in local", "local_api", undefined, "local", undefined, { enabled: true, source: "default" }],
  ["local_api is unavailable in release despite env and config", "local_api", { local_api: true }, "latest", "local_api", { enabled: false, source: "default" }],
  ["local_api can be disabled in dev", "local_api", undefined, "dev", "-local_api", { enabled: false, source: "env" }],
] as const)("%s", (_name, key, experimental, channel, flags, expected) => {
  expect(state(key, experimental, channel, flags)).toEqual(expected)
})
