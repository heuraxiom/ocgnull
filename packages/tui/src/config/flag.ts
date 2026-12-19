// Mini loads the config module, and must not bundle Core, so the flag hooks and their resolver live here rather than in
// "./index". The resolution rules mirror Core's FlagResolve so the TUI and the server agree on every flag.
import { ConfigFlag } from "@opencode/schema/config/flag"
import { useTuiApp } from "../context/runtime"
import { useConfig } from "."

type FlagState = {
  readonly enabled: boolean
  readonly source: "env" | "config" | "default"
}

/**
 * Whether feature flag `key` is on in this TUI. It applies the same rules as Core to `OCGNULL_FLAGS` and the TUI
 * config's own `experimental` settings rather than the server's config, so the TUI and the server can differ.
 */
export function flagEnabled(key: ConfigFlag.Key, experimental: Record<string, boolean> | undefined, channel: string) {
  return flagState(key, experimental, channel).enabled
}

/** As {@link flagEnabled}, with what decided it: `env` when `OCGNULL_FLAGS` did, which no setting overrides. */
export function flagState(
  key: ConfigFlag.Key,
  experimental: Record<string, boolean> | undefined,
  channel: string,
): FlagState {
  const onByDefault = channel === "local" || channel === "dev"
  if (ConfigFlag.localOnly.has(key) && !onByDefault) return { enabled: false, source: "default" }

  const env = new Map(
    (process.env.OCGNULL_FLAGS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item): [string, boolean] => (item.startsWith("-") ? [item.slice(1), false] : [item, true])),
  )
  const all = env.get(ConfigFlag.wildcard) === true
  const optInOnly = ConfigFlag.optInOnly.has(key)
  const allFlags = experimental?.all_flags === true
  const override = env.get(key) ?? (all && !optInOnly ? true : undefined)
  const configured = experimental?.[key] ?? (allFlags && !optInOnly ? true : undefined)
  const [enabled, source]: [boolean, FlagState["source"]] =
    override !== undefined
      ? [override, "env"]
      : configured !== undefined
        ? [configured, "config"]
        : [!optInOnly && onByDefault, "default"]
  return { enabled, source }
}

/** Reactive accessor for the `rich_media` feature flag. */
export function useRichMedia() {
  const config = useConfig()
  const app = useTuiApp()
  return () => flagEnabled("rich_media", config.data.experimental, app.channel)
}

/**
 * Whether the transcript shows the files tools return: with rich media unless `session.image_preview` is false, and
 * otherwise only when it is true.
 */
export function useTranscriptMedia() {
  const config = useConfig()
  const richMedia = useRichMedia()
  return () =>
    richMedia() ? config.data.session?.image_preview !== false : config.data.session?.image_preview === true
}
