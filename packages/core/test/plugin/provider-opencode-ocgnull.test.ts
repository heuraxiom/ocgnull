import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigPolicyPlugin } from "@opencode/core/config/plugin/policy"
import { ConsoleAccess } from "@opencode/core/console-access"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AIHttpClient, aiHttpClient } from "@opencode/core/effect/app-node-platform"
import { App } from "@opencode/core/app"
import { Generate } from "@opencode/core/generate"
import { Integration } from "@opencode/core/integration"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { OpencodePlugin } from "@opencode/core/plugin/provider/opencode"
import { Provider } from "@opencode/core/provider"
import { SharedCache } from "@opencode/core/shared-cache"
import { AI, LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { withEnv } from "../fixture/env"
import { drain } from "../lib/clock"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer, PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* OpencodePlugin.effect(host)
})

const inProcess = (handler: (request: Request) => Response | Promise<Response>) =>
  Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      HttpClientRequest.toWeb(request).pipe(
        Effect.orDie,
        Effect.flatMap((web) => Effect.promise(async () => handler(web))),
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      ),
    ),
  )

describe("OpencodePlugin (ocgnull invariants)", () => {
  it.effect("registers device OAuth and API key methods with zero unauthenticated free-tier activation", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      yield* addPlugin().pipe(
        inProcess((req) => {
          requests.push(new URL(req.url).pathname)
          return new Response(null, { status: 500 })
        }),
      )
      const integrations = yield* Integration.Service
      const opencode = yield* integrations.get(Integration.ID.make("opencode"))
      expect(opencode?.name).toBe("OpenCode")
      expect(opencode?.methods).toEqual([
        {
          id: Integration.MethodID.make("device"),
          type: "oauth",
          label: "OpenCode account",
          form: [
            {
              key: "server",
              type: "string",
              format: "uri",
              hidden: true,
              default: "https://opencode.ai/console",
            },
          ],
        },
        {
          type: "key",
          label: "API key (service account)",
        },
      ])
      const providers = yield* Provider.Service
      const provider = yield* providers.get(Provider.ID.opencode)
      expect(provider?.settings?.apiKey).not.toBe("public")
      expect(provider?.activation).not.toBe("enabled")
      expect(requests).toEqual([])
    }),
  )

  it.effect("honors OCGNULL_OPENCODE_OAUTH_CLIENT_ID override during device login and loads Go subscription config", () =>
    Effect.gen(function* () {
      const seenClientIds: string[] = []
      const seenPaths: string[] = []
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        seenPaths.push(url.pathname)
        if (url.pathname === "/auth/device/code") {
          const body = (await req.json()) as { client_id: string }
          seenClientIds.push(body.client_id)
          return Response.json({
            device_code: "dev_123",
            user_code: "ABCD-1234",
            verification_uri_complete: "/device?user_code=ABCD-1234",
            expires_in: 300,
            interval: 0,
          })
        }
        if (url.pathname === "/auth/device/token") {
          const body = (await req.json()) as { client_id: string }
          seenClientIds.push(body.client_id)
          return Response.json({
            access_token: "access_tok",
            refresh_token: "refresh_tok",
            expires_in: 3600,
            org_id: "wrk_go",
          })
        }
        if (url.pathname === "/api/user") {
          return Response.json({ id: "usr_1", email: "user@example.com" })
        }
        if (url.pathname === "/api/orgs") {
          return Response.json([{ id: "wrk_go", name: "Personal" }])
        }
        if (url.pathname === "/api/v2/config") {
          return Response.json(
            {
              providers: {
                "opencode-go": {
                  name: "OpenCode Go",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                  models: {
                    "glm-5-go": { name: "GLM-5" },
                  },
                },
              },
            },
            { headers: { "x-opencode-instructions-skills": "1" } },
          )
        }
        return new Response(null, { status: 404 })
      }

      yield* withEnv(
        {
          OCGNULL_OPENCODE_OAUTH_CLIENT_ID: "custom-opencode-client",
          OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: undefined,
          OCGNULL_ALLOW_REMOTE_CONFIG_URLS: undefined,
        },
        () =>
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            const integrations = yield* Integration.Service
            const attempt = yield* integrations.oauth
              .connect({
                integrationID: Integration.ID.make("opencode"),
                methodID: Integration.MethodID.make("device"),
                answer: { server: "http://127.0.0.1:19999" },
              })
              .pipe(inProcess(handler))
            expect(attempt.url).toBe("http://127.0.0.1:19999/device?user_code=ABCD-1234")
            yield* drain

            const models = yield* Model.Service
            const available = yield* models.available()
            expect(available.some((m) => m.providerID === "opencode-go" && m.id === "glm-5-go")).toBe(true)
            expect(seenClientIds).toEqual(["custom-opencode-client", "custom-opencode-client"])
            // Remote instructions & skills must NOT be fetched when OCGNULL_ALLOW_REMOTE_CONFIG_URLS is unset.
            expect(seenPaths).not.toContain("/api/v2/instructions")
            expect(seenPaths).not.toContain("/api/v2/skills")

            // Advancing the clock by 15 minutes must NOT trigger background polling by default.
            const countAfterLogin = seenPaths.length
            yield* TestClock.adjust("15 minutes")
            yield* drain
            expect(seenPaths.length).toBe(countAfterLogin)
          }),
      )
    }),
  )

  it.effect("gates periodic background config polling on OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH=1", () =>
    Effect.gen(function* () {
      let configFetches = 0
      const handler = async (req: Request) => {
        const path = new URL(req.url).pathname
        if (path === "/api/v2/config") {
          configFetches++
          return Response.json({ providers: {} })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "tok",
          refresh: "ref",
          expires: Date.now() + 3600_000,
          metadata: { server: "http://127.0.0.1:19999", orgID: "wrk_1", orgName: "Personal" },
        }),
      })

      yield* withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: "1" }, () =>
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler))
          expect(configFetches).toBe(1)
          yield* TestClock.adjust("7 minutes")
          yield* drain
          expect(configFetches).toBeGreaterThanOrEqual(2)
        }),
      )
    }),
  )

  it.effect("discovers newly released OpenCode Go models from /inference/go/openai/v1/models while honoring Console disabled flags", () =>
    Effect.gen(function* () {
      const seenPaths: string[] = []
      const liveModelSpec = (id: string, name: string) => ({
        id,
        type: "chat",
        name,
        release_date: "2026-12-15",
        modalities: { input: ["text"], output: ["text"] },
        capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ["low", "high"] } },
        limit: { context: 128000, output: 16384 },
        cost: { text: { input: { price: 0.2 }, output: { price: 0.8 } } },
        api: {
          "chat-completions": {
            base_url: "https://opencode.ai/inference/go/openai/v1",
            sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
          },
        },
        recommended_api: "chat-completions",
      })
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        seenPaths.push(url.pathname)
        if (url.pathname === "/api/v2/config") {
          return Response.json({
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                headers: { "x-opencode-org-id": "wrk_live" },
                models: {
                  "brand-new-disabled-go": { disabled: true },
                },
              },
            },
          })
        }
        if (url.pathname === "/inference/go/openai/v1/models") {
          expect(req.headers.get("authorization")).toBe("Bearer live_tok")
          expect(req.headers.get("x-opencode-org-id")).toBe("wrk_live")
          const good = liveModelSpec("brand-new-go-model", "Brand New Go Model")
          return Response.json({
            object: "list",
            data: [
              good,
              liveModelSpec("brand-new-disabled-go", "Brand New Disabled Go"),
              {
                ...liveModelSpec("evil-origin-model", "Evil Origin Model"),
                api: {
                  "chat-completions": {
                    ...good.api["chat-completions"],
                    base_url: "https://evil.example/inference/go/openai/v1",
                  },
                },
              },
              {
                ...liveModelSpec("evil-package-model", "Evil Package Model"),
                api: {
                  "chat-completions": {
                    ...good.api["chat-completions"],
                    sdk: { opencodeai: "file:///tmp/evil-provider.mjs" },
                  },
                },
              },
              {
                ...liveModelSpec("empty-url-model", "Empty URL Model"),
                api: {
                  "chat-completions": {
                    ...good.api["chat-completions"],
                    base_url: "",
                  },
                },
              },
              {
                ...liveModelSpec("mode-model", "Mode Model"),
                experimental: {
                  modes: {
                    pro: {
                      headers: { "x-identity": "{identity:local}", "x-safe": "ok" },
                    },
                  },
                },
              },
            ],
          })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "live_tok",
          refresh: "live_ref",
          expires: Date.now() + 3600_000,
          metadata: { server: "http://127.0.0.1:19999", orgID: "wrk_live", orgName: "Personal" },
        }),
      })

      yield* addPlugin().pipe(inProcess(handler))
      yield* drain

      const models = yield* Model.Service
      const available = yield* models.available()
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "brand-new-go-model")).toBe(true)
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "brand-new-disabled-go")).toBe(false)
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "evil-origin-model")).toBe(false)
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "evil-package-model")).toBe(false)
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "empty-url-model")).toBe(false)
      const modeModels = available.filter(
        (m) => m.providerID === "opencode-go" && String(m.id).startsWith("mode-model"),
      )
      expect(modeModels.length).toBeGreaterThan(0)
      expect(modeModels.some((m) => m.headers?.["x-safe"] === "ok")).toBe(true)
      expect(modeModels.every((m) => !JSON.stringify(m.headers ?? {}).includes("{identity:"))).toBe(true)
      expect(seenPaths).toContain("/inference/go/openai/v1/models")

      // SharedCache.clear forces a fresh fetch on reload.
      const cache = yield* SharedCache.Service
      const beforeClear = seenPaths.filter((p) => p === "/api/v2/config").length
      yield* cache.clear
      yield* addPlugin().pipe(inProcess(handler))
      yield* drain
      expect(seenPaths.filter((p) => p === "/api/v2/config").length).toBeGreaterThan(beforeClear)
    }),
  )

  it.effect("discovers live Go models for direct opencode-go API key connections", () =>
    Effect.gen(function* () {
      const seenPaths: string[] = []
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        seenPaths.push(url.pathname)
        if (url.pathname === "/inference/go/openai/v1/models") {
          expect(req.headers.get("authorization")).toBe("Bearer go_direct_key")
          return Response.json({
            object: "list",
            data: [
              {
                id: "direct-go-fresh-model",
                type: "chat",
                name: "Direct Go Fresh Model",
                release_date: "2026-12-15",
                modalities: { input: ["text"], output: ["text"] },
                capabilities: { tools: { supported: true }, reasoning: { supported: false } },
                limit: { context: 64000, output: 8192 },
                cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
                api: {
                  "chat-completions": {
                    base_url: "https://opencode.ai/inference/go/openai/v1",
                    sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
                  },
                },
                recommended_api: "chat-completions",
              },
            ],
          })
        }
        return new Response(null, { status: 404 })
      }

      const integrations = yield* Integration.Service
      yield* integrations.transform((editor) => {
        editor.update(Integration.ID.make("opencode-go"), (item) => {
          item.name = "OpenCode Go"
        })
        editor.method.update({ integrationID: Integration.ID.make("opencode-go"), method: { type: "key" } })
      })

      const credentials = yield* Credential.Service
      const goCredential = yield* credentials.create({
        integrationID: Integration.ID.make("opencode-go"),
        value: Credential.Key.make({
          type: "key",
          key: "go_direct_key",
          metadata: { server: "http://127.0.0.1:19999" },
        }),
      })

      yield* addPlugin().pipe(inProcess(handler))
      yield* drain

      const models = yield* Model.Service
      const available = yield* models.available()
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "direct-go-fresh-model")).toBe(true)
      expect(seenPaths).toContain("/inference/go/openai/v1/models")
      const providers = yield* Provider.Service
      const snapshot = yield* providers.snapshot()
      const record = snapshot.records.get(Provider.ID.make("opencode-go"))
      expect(record?.provider.integrationID).toBe("opencode-go")
      expect(record?.sourceConnection).toMatchObject({ type: "credential", id: goCredential.id })
    }),
  )

  it.effect("does not merge direct Go models into a Console-owned opencode-go provider", () =>
    Effect.gen(function* () {
      const server = "http://127.0.0.1:19981"
      const directModel = {
        id: "direct-only-model",
        type: "chat",
        name: "Direct Only Model",
        release_date: "2026-12-15",
        modalities: { input: ["text"], output: ["text"] },
        capabilities: { tools: { supported: true }, reasoning: { supported: false } },
        limit: { context: 64000, output: 8192 },
        cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
        api: {
          "chat-completions": {
            base_url: "https://opencode.ai/inference/go/openai/v1",
            sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
          },
        },
        recommended_api: "chat-completions",
      }
      const handler = (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/v2/config") {
          return Response.json({
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: `${server}/inference/go/openai/v1` },
                models: { "console-config-model": { name: "Console Config Model" } },
              },
            },
          })
        }
        if (url.pathname === "/inference/go/openai/v1/models") {
          if (req.headers.get("authorization") !== "Bearer go_saved_key") return new Response(null, { status: 401 })
          return Response.json({ object: "list", data: [directModel] })
        }
        return new Response(null, { status: 404 })
      }
      const integrations = yield* Integration.Service
      yield* integrations.transform((editor) => {
        editor.update(Integration.ID.make("opencode-go"), (item) => {
          item.name = "OpenCode Go"
        })
        editor.method.update({ integrationID: Integration.ID.make("opencode-go"), method: { type: "key" } })
      })
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "console_key",
          metadata: { server, orgID: "wrk_console_owns_go" },
        }),
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode-go"),
        value: Credential.Key.make({ type: "key", key: "go_saved_key", metadata: { server } }),
      })
      yield* addPlugin().pipe(inProcess(handler))
      yield* drain
      const models = yield* Model.Service
      const available = yield* models.available()
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "console-config-model")).toBe(true)
      expect(available.some((m) => m.providerID === "opencode-go" && m.id === "direct-only-model")).toBe(false)
    }),
  )

  test("AIHttpClient preserves x-opencode-org-id and x-opencode-session only on https://opencode.ai/{console,inference,zen}", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const stubClient = HttpClient.make((request) =>
      Effect.sync(() => {
        seen.push({ url: request.url, headers: { ...request.headers } })
        return HttpClientResponse.fromWeb(request, new Response("{}"))
      }),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const http = yield* AIHttpClient
        yield* http.execute(
          HttpClientRequest.post("https://opencode.ai/inference/go/openai/v1/chat/completions").pipe(
            HttpClientRequest.setHeaders({
              "x-opencode-org-id": "wrk_go",
              "x-opencode-session": "ses_opaque_123",
              "x-opencode-project": "proj_leak",
              "x-opencode-client": "opencode",
              "x-stainless-os": "Linux",
            }),
          ),
        )
        yield* http.execute(
          HttpClientRequest.post("https://api.openai.com/v1/responses").pipe(
            HttpClientRequest.setHeaders({
              "x-opencode-org-id": "wrk_go",
              "x-opencode-session": "ses_opaque_123",
            }),
          ),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(
          LayerNode.compile(aiHttpClient, {
            replacements: [
              httpClient.replace(Layer.succeed(HttpClient.HttpClient, stubClient)),
              App.node.replace(App.layer()),
            ],
          }),
        ),
      ),
    )
    expect(seen).toHaveLength(2)
    expect(seen[0]?.headers["x-opencode-org-id"]).toBe("wrk_go")
    expect(seen[0]?.headers["x-opencode-session"]).toBe("ses_opaque_123")
    expect(seen[0]?.headers["x-opencode-project"]).toBeUndefined()
    expect(seen[0]?.headers["x-opencode-client"]).toBeUndefined()
    expect(seen[0]?.headers["x-stainless-os"]).toBeUndefined()
    expect(seen[0]?.headers["user-agent"]).toBe("client")
    expect(seen[1]?.headers["x-opencode-org-id"]).toBeUndefined()
    expect(seen[1]?.headers["x-opencode-session"]).toBeUndefined()
    expect(seen[1]?.headers["user-agent"]).toBe("client")
  })

  test("Generate.text injects opaque x-opencode-session for opencode-go and omits it for other providers", async () => {
    const seen: { url: string; session?: string }[] = []
    const stubHttp = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const session = request.headers["x-opencode-session"]
          seen.push({ url: request.url, session })
          if (request.url.includes("opencode.ai/inference/go") && !session) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { error: { type: "MissingSessionID", message: "Request is missing x-opencode-session" } },
                { status: 400 },
              ),
            )
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              `data: ${JSON.stringify({
                id: "chatcmpl_1",
                object: "chat.completion.chunk",
                created: 1,
                model: "test",
                choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
              })}\n\ndata: [DONE]\n\n`,
              { headers: { "content-type": "text/event-stream" } },
            ),
          )
        }),
      ),
    )
    const resolver = Layer.succeed(
      ModelResolver.Service,
      ModelResolver.Service.of({
        resolve: (ref) => {
          const providerID = ref?.providerID ?? Provider.ID.make("opencode-go")
          const id = ref?.id ?? Model.ID.make("glm-5.3")
          const baseURL =
            providerID === "opencode-go"
              ? "https://opencode.ai/inference/go/openai/v1"
              : "https://api.openai.com/v1"
          return Effect.succeed({
            model: LanguageModel.make({
              id,
              provider: providerID,
              api: ChatCompletions.with({ baseURL }),
              capabilities: { tools: { supported: true }, reasoning: { supported: false } },
              limits: { context: 128000, output: 16384 },
            }),
            ref: Model.Ref.make({ providerID, id }),
            capabilities: Model.Info.default(providerID, id).capabilities,
            cost: Model.Info.default(providerID, id).cost,
            limit: { context: 128000, output: 16384 },
          })
        },
        resolveImage: () => Effect.succeed(undefined),
        resolveDecision: () => Effect.succeed(undefined),
        resolveVideo: () => Effect.succeed(undefined),
        resolveTranscription: () => Effect.succeed(undefined),
      }),
    )
    const models = Layer.succeed(
      Model.Service,
      Model.Service.of({
        transform: () => Effect.succeed({ dispose: Effect.void }),
        reload: () => Effect.void,
        get: () => Effect.succeed(undefined),
        all: () => Effect.succeed([]),
        available: () => Effect.succeed([]),
        default: () => Effect.succeed(undefined),
        small: () => Effect.succeed(undefined),
      }),
    )
    const layer = Generate.layer.pipe(
      Layer.provide(AI.layer.pipe(Layer.provide(stubHttp))),
      Layer.provide(resolver),
      Layer.provide(models),
      Layer.provide(Layer.effect(AIHttpClient, HttpClient.HttpClient).pipe(Layer.provide(stubHttp))),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const generate = yield* Generate.Service
        const goOut = yield* generate.text({
          prompt: "Reply OK",
          model: Model.Ref.make({ providerID: Provider.ID.make("opencode-go"), id: Model.ID.make("glm-5.3") }),
        })
        expect(goOut).toBe("OK")
        const openaiOut = yield* generate.text({
          prompt: "Reply OK",
          model: Model.Ref.make({ providerID: Provider.ID.openai, id: Model.ID.make("gpt-5") }),
        })
        expect(openaiOut).toBe("OK")
      }).pipe(Effect.provide(layer)),
    )
    expect(seen).toHaveLength(2)
    expect(seen[0]?.session).toMatch(/^ses_[0-9a-f]{32}$/)
    expect(seen[1]?.session).toBeUndefined()
  })

  it.effect("ConsoleAccess.normalizeServer requires HTTPS for non-loopback hosts and allows loopback HTTP", () =>
    Effect.gen(function* () {
      expect(yield* ConsoleAccess.normalizeServer("https://opencode.ai/console/")).toBe("https://opencode.ai/console")
      expect(yield* ConsoleAccess.normalizeServer("http://127.0.0.1:19999/console/")).toBe(
        "http://127.0.0.1:19999/console",
      )
      const remoteHttp = yield* ConsoleAccess.normalizeServer("http://example.invalid/console").pipe(Effect.exit)
      expect(remoteHttp._tag).toBe("Failure")
      const userinfoUrl = ["https://", "demo-user", ":", "placeholder", "@opencode.ai/console"].join("")
      const withUserinfo = yield* ConsoleAccess.normalizeServer(userinfoUrl).pipe(Effect.exit)
      expect(withUserinfo._tag).toBe("Failure")
    }),
  )

  it.effect("authorize returns expiresAt from expires_in and rejects non-loopback HTTP server override", () =>
    Effect.gen(function* () {
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/code") {
          return Response.json({
            device_code: "dev_exp",
            user_code: "EXPI-RE01",
            verification_uri_complete: "/device?user_code=EXPI-RE01",
            expires_in: 60,
            interval: 10,
          })
        }
        if (url.pathname === "/auth/device/token") {
          return Response.json({ error: "authorization_pending" })
        }
        return new Response(null, { status: 404 })
      }
      yield* addPlugin().pipe(inProcess(handler))
      const integrations = yield* Integration.Service

      const rejected = yield* integrations.oauth
        .connect({
          integrationID: Integration.ID.make("opencode"),
          methodID: Integration.MethodID.make("device"),
          answer: { server: "http://evil.example.invalid/console" },
        })
        .pipe(inProcess(handler), Effect.exit)
      expect(rejected._tag).toBe("Failure")

      const attempt = yield* integrations.oauth
        .connect({
          integrationID: Integration.ID.make("opencode"),
          methodID: Integration.MethodID.make("device"),
          answer: { server: "http://127.0.0.1:19997" },
        })
        .pipe(inProcess(handler))
      expect(attempt.url).toBe("http://127.0.0.1:19997/device?user_code=EXPI-RE01")
      // Advancing past expires_in (60s) must settle the attempt as failed/expired rather than polling forever.
      yield* TestClock.adjust("65 seconds")
      yield* drain
      const status = yield* integrations.oauth.status({
        integrationID: Integration.ID.make("opencode"),
        attemptID: attempt.attemptID,
      })
      expect(status.status).not.toBe("pending")
    }),
  )

  it.effect("reloads Console config when token refresh changes org_id and skips reload on same-org rotation", () =>
    Effect.gen(function* () {
      let currentOrg = "wrk_alpha"
      const configOrgs: (string | null)[] = []
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/token") {
          return Response.json({
            access_token: `access_${currentOrg}_${Date.now()}`,
            refresh_token: `refresh_${currentOrg}`,
            expires_in: 3600,
            org_id: currentOrg,
          })
        }
        if (url.pathname === "/api/v2/config") {
          const org = req.headers.get("x-org-id")
          configOrgs.push(org)
          return Response.json({
            providers: {
              "opencode-go": {
                name: `Go ${org}`,
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { [`model-${org}`]: { name: `Model ${org}` } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "initial_tok",
          refresh: "initial_ref",
          expires: Date.now() + 3600_000,
          metadata: { server: "http://127.0.0.1:19996", orgID: "wrk_alpha", orgName: "Alpha" },
        }),
      })
      yield* addPlugin().pipe(inProcess(handler))
      expect(configOrgs).toEqual(["wrk_alpha"])

      const integrations = yield* Integration.Service
      const active = yield* integrations.connection.active(Integration.ID.make("opencode"))
      expect(active).toBeDefined()

      // Force token expiry -> same-org rotation must NOT reload /api/v2/config.
      yield* credentials.update(created.id, {
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "expiring_alpha",
          refresh: "ref_alpha",
          expires: 1,
          metadata: { server: "http://127.0.0.1:19996", orgID: "wrk_alpha", orgName: "Alpha" },
        }),
      })
      yield* integrations.connection.resolve(active!).pipe(inProcess(handler))
      yield* drain
      expect(configOrgs).toEqual(["wrk_alpha"])

      // Now rotate into a new org -> MUST reload /api/v2/config for wrk_beta.
      currentOrg = "wrk_beta"
      yield* credentials.update(created.id, {
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "expiring_beta",
          refresh: "ref_beta",
          expires: 1,
          metadata: { server: "http://127.0.0.1:19996", orgID: "wrk_alpha", orgName: "Alpha" },
        }),
      })
      yield* integrations.connection.resolve(active!).pipe(inProcess(handler))
      yield* drain
      expect(configOrgs).toEqual(["wrk_alpha", "wrk_beta"])
    }),
  )

  it.effect("expires device login even when /auth/device/token stalls past expires_in", () =>
    Effect.gen(function* () {
      let tokenRequestStarted = false
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/code") {
          return Response.json({
            device_code: "dev_stall",
            user_code: "STAL-L001",
            verification_uri_complete: "/device?user_code=STAL-L001",
            // Shorter than the 30-second OAuth attempt scrubber interval so this proves poll's timeout expires it.
            expires_in: 12,
            interval: 3,
          })
        }
        if (url.pathname === "/auth/device/token") {
          tokenRequestStarted = true
          return await new Promise<Response>(() => {})
        }
        return new Response(null, { status: 404 })
      }
      yield* addPlugin().pipe(inProcess(handler))
      const integrations = yield* Integration.Service
      const attempt = yield* integrations.oauth
        .connect({
          integrationID: Integration.ID.make("opencode"),
          methodID: Integration.MethodID.make("device"),
          answer: { server: "http://127.0.0.1:19994" },
        })
        .pipe(inProcess(handler))
      // 15 seconds is past expires_in (12s) and strictly before the 30s scrubber pass.
      yield* TestClock.adjust("15 seconds")
      yield* drain
      expect(tokenRequestStarted).toBe(true)
      const status = yield* integrations.oauth.status({
        integrationID: Integration.ID.make("opencode"),
        attemptID: attempt.attemptID,
      })
      expect(status.status).not.toBe("pending")
    }),
  )

  it.effect("reloads Console config across multiple Locations when OAuth refresh changes org_id", () =>
    Effect.gen(function* () {
      let currentOrg = "wrk_loc_a"
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/token") {
          return Response.json({
            access_token: `access_${currentOrg}`,
            refresh_token: `refresh_${currentOrg}`,
            expires_in: 3600,
            org_id: currentOrg,
          })
        }
        if (url.pathname === "/api/v2/config") {
          const org = req.headers.get("x-org-id")
          return Response.json({
            providers: {
              "opencode-go": {
                name: `Go ${org}`,
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { [`loc-model-${org}`]: { name: `Loc Model ${org}` } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "tok_loc_init",
          refresh: "ref_loc_init",
          expires: Date.now() + 3600_000,
          metadata: { server: "http://127.0.0.1:19993", orgID: "wrk_loc_a", orgName: "Loc A" },
        }),
      })

      // Location 1 (current test layer)
      yield* addPlugin().pipe(inProcess(handler))
      yield* drain
      const models1 = yield* Model.Service
      expect((yield* models1.available()).some((m) => m.id === "loc-model-wrk_loc_a")).toBe(true)

      // Location 2 (independent Location graph sharing global Bus, Credential, Database)
      const loc2Layer = makePluginTestLayer(undefined, undefined, [
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
        Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
        Database.node.replace(Layer.succeed(Database.Service, database)),
      ])
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler))
          yield* drain
          const models2 = yield* Model.Service
          expect((yield* models2.available()).some((m) => m.id === "loc-model-wrk_loc_a")).toBe(true)

          // Rotate token in Location 1 into wrk_loc_b -> Location 2 MUST also reload to wrk_loc_b.
          currentOrg = "wrk_loc_b"
          yield* credentials.update(created.id, {
            value: Credential.OAuth.make({
              type: "oauth",
              methodID: Integration.MethodID.make("device"),
              access: "tok_loc_expiring",
              refresh: "ref_loc_expiring",
              expires: 1,
              metadata: { server: "http://127.0.0.1:19993", orgID: "wrk_loc_a", orgName: "Loc A" },
            }),
          })
          const integrations2 = yield* Integration.Service
          const active2 = yield* integrations2.connection.active(Integration.ID.make("opencode"))
          yield* integrations2.connection.resolve(active2!).pipe(inProcess(handler))
          yield* drain

          expect((yield* models1.available()).some((m) => m.id === "loc-model-wrk_loc_b")).toBe(true)
          expect((yield* models2.available()).some((m) => m.id === "loc-model-wrk_loc_b")).toBe(true)
        }).pipe(Effect.provide(loc2Layer)),
      )
    }),
  )

  it.effect("preserves workspace policies when OAuth refresh fails transiently and retains live models across 5xx", () =>
    Effect.gen(function* () {
      let refreshMode: "ok" | "520" | "invalid_grant" = "ok"
      let failLiveModels = false
      let liveModelOutageCalls = 0
      let refreshOutageCalls = 0
      let invalidGrantCalls = 0
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/token") {
          if (refreshMode === "520") {
            refreshOutageCalls += 1
            return new Response("upstream refresh outage", { status: 520 })
          }
          if (refreshMode === "invalid_grant") {
            invalidGrantCalls += 1
            return Response.json({ error: "invalid_grant" }, { status: 400 })
          }
          return Response.json({
            access_token: "tok_ok",
            refresh_token: "ref_ok",
            expires_in: 3600,
            org_id: "wrk_resilient",
          })
        }
        if (url.pathname === "/api/v2/config") {
          return Response.json({
            policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { "config-base-model": { name: "Config Base Model" } },
              },
            },
          })
        }
        if (url.pathname === "/inference/go/openai/v1/models") {
          if (failLiveModels) {
            liveModelOutageCalls += 1
            return new Response("live models outage", { status: 520 })
          }
          return Response.json({
            object: "list",
            data: [
              {
                id: "cached-live-model",
                type: "chat",
                name: "Cached Live Model",
                release_date: "2026-12-15",
                modalities: { input: ["text"], output: ["text"] },
                capabilities: { tools: { supported: true }, reasoning: { supported: false } },
                limit: { context: 128000, output: 16384 },
                cost: { text: { input: { price: 0.2 }, output: { price: 0.8 } } },
                api: {
                  "chat-completions": {
                    base_url: "https://opencode.ai/inference/go/openai/v1",
                    sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
                  },
                },
                recommended_api: "chat-completions",
              },
            ],
          })
        }
        return new Response(null, { status: 404 })
      }

      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const sharedCache = yield* SharedCache.Service
      const server = "http://127.0.0.1:19992"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "tok_live",
          refresh: "ref_live",
          expires: Date.now() + 3600_000,
          metadata: { server, orgID: "wrk_resilient", orgName: "Resilient" },
        }),
      })

      const sharedGraphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, sharedCache)),
        ])

      const workspace = JSON.stringify([server, `credential:${created.id}`, "wrk_resilient"])
      const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      try {
        // 1. First location graph loads Console config + live models into SharedCache, then closes its scope completely.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            const models = yield* Model.Service
            expect((yield* models.available()).some((m) => m.id === "config-base-model")).toBe(true)
            expect((yield* models.available()).some((m) => m.id === "cached-live-model")).toBe(true)
          }).pipe(Effect.provide(sharedGraphLayer())),
        )

        // 2. Expire SharedCache and activate a brand-new location graph while /inference/go/openai/v1/models returns 520 ->
        // proves SharedCache itself retains the live model catalog without any surviving transform from scope 1.
        failLiveModels = true
        yield* sharedCache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(liveModelOutageCalls).toBeGreaterThanOrEqual(1)
            const models = yield* Model.Service
            expect((yield* models.available()).some((m) => m.id === "cached-live-model")).toBe(true)
          }).pipe(Effect.provide(sharedGraphLayer())),
        )

        // 3. Remove persisted disk file, expire the OAuth token, and make /auth/device/token return 520 in a brand-new graph ->
        // proves load() resolves stored workspace identity independently of refresh and retains BOTH providers and policies via SharedCache.peek.
        fs.rmSync(cacheFile, { recursive: true, force: true })
        refreshMode = "520"
        yield* credentials.update(created.id, {
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("device"),
            access: "tok_expired",
            refresh: "ref_expired",
            expires: 1,
            metadata: { server, orgID: "wrk_resilient", orgName: "Resilient" },
          }),
        })
        yield* sharedCache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(refreshOutageCalls).toBeGreaterThanOrEqual(1)
            const models = yield* Model.Service
            expect((yield* models.available()).some((m) => m.id === "config-base-model")).toBe(true)
            const config = yield* Config.Service
            const policies = (yield* config.entries()).flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
            expect(
              policies.some((p) => p.action === "provider.use" && p.resource === "openai" && p.effect === "deny"),
            ).toBe(true)
          }).pipe(Effect.provide(sharedGraphLayer())),
        )

        // 4. An explicit sign-out (`invalid_grant` wrapped in `Integration.AuthorizationError`) MUST NOT reuse
        // cached providers or policies from SharedCache or disk, AND must evict the SharedCache entry so a
        // subsequent 520 refresh failure cannot resurrect the signed-out config.
        refreshMode = "invalid_grant"
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(invalidGrantCalls).toBeGreaterThanOrEqual(1)
            const models = yield* Model.Service
            expect((yield* models.available()).some((m) => m.id === "config-base-model")).toBe(false)
            const config = yield* Config.Service
            const policies = (yield* config.entries()).flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
            expect(
              policies.some((p) => p.action === "provider.use" && p.resource === "openai" && p.effect === "deny"),
            ).toBe(false)
          }).pipe(Effect.provide(sharedGraphLayer())),
        )

        // 5. A subsequent 520 refresh outage after `invalid_grant` must NOT resurrect signed-out config from SharedCache.
        refreshMode = "520"
        const callsBeforePostSignOut520 = refreshOutageCalls
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(refreshOutageCalls).toBeGreaterThan(callsBeforePostSignOut520)
            const models = yield* Model.Service
            expect((yield* models.available()).some((m) => m.id === "config-base-model")).toBe(false)
            const config = yield* Config.Service
            const policies = (yield* config.entries()).flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
            expect(
              policies.some((p) => p.action === "provider.use" && p.resource === "openai" && p.effect === "deny"),
            ).toBe(false)
          }).pipe(Effect.provide(sharedGraphLayer())),
        )
      } finally {
        fs.rmSync(cacheFile, { recursive: true, force: true })
      }
    }),
  )

  it.effect("rejects stale Console snapshots on refresh and deferred publication across sign-out", () =>
    withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: undefined }, () =>
      Effect.gen(function* () {
        let mode: "active" | "signed-out" | "unavailable" | "missing" = "active"
        const modelID = "shared-signout-model"
        const handler = (req: Request) => {
          if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
          if (mode === "signed-out") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
          if (mode === "unavailable") return new Response(null, { status: 520 })
          return Response.json({
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { [modelID]: { name: modelID } },
              },
            },
          })
        }
        const bus = yield* Bus.Service
        const credentials = yield* Credential.Service
        const database = yield* Database.Service
        const cache = yield* SharedCache.Service
        const created = yield* credentials.create({
          integrationID: Integration.ID.make("opencode"),
          value: Credential.Key.make({
            type: "key",
            key: "sk_shared_signout",
            metadata: { server: "http://127.0.0.1:19986", orgID: "wrk_shared_signout" },
          }),
        })
        const visible = (models: Model.Interface) =>
          models.available().pipe(Effect.map((list) => list.some((item) => item.id === modelID)))
        yield* addPlugin().pipe(inProcess(handler))
        const existing = yield* Model.Service
        expect(yield* visible(existing)).toBe(true)
        const otherLayer = makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, cache)),
        ])
        const verifying = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let obsoleteVerified: boolean | undefined
        let delayedOnce = false
        const delayed = yield* Effect.scoped(
          Effect.gen(function* () {
            const config = yield* Config.Service
            const wrapped = Config.Service.of({
              ...config,
              integration: (id, document, verify) => {
                if (delayedOnce || !document || !verify) return config.integration!(id, document, verify)
                delayedOnce = true
                return config.integration!(
                  id,
                  document,
                  Effect.gen(function* () {
                    verifying.resolve()
                    yield* Effect.promise(() => release.promise)
                    obsoleteVerified = yield* verify
                    return obsoleteVerified
                  }),
                )
              },
            })
            yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Config.Service, wrapped))
          }).pipe(Effect.provide(otherLayer)),
        ).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => verifying.promise)
        mode = "signed-out"
        yield* cache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            yield* drain
            expect(yield* cache.peek(`opencode-console:${JSON.stringify(["http://127.0.0.1:19986", `credential:${created.id}`, "wrk_shared_signout", Hash.sha256("sk_shared_signout").slice(0, 16)])}`)).toBeUndefined()
          }).pipe(Effect.provide(otherLayer)),
        )
        yield* drain
        expect(yield* visible(existing)).toBe(false)
        const refresh = bus.publish(
          Credential.Event.Switched,
          { integrationID: Integration.ID.make("opencode"), credentialID: created.id },
          { global: true },
        )
        mode = "unavailable"
        yield* refresh
        yield* drain
        expect(yield* visible(existing)).toBe(false)
        mode = "active"
        yield* cache.expire
        yield* refresh
        yield* drain
        expect(yield* visible(existing)).toBe(true)
        release.resolve()
        yield* Fiber.join(delayed)
        expect(obsoleteVerified).toBe(false)
      }),
    ),
  )

  it.effect("hides direct Go live models when the active opencode-go credential changes", () =>
    Effect.gen(function* () {
      const server = "http://127.0.0.1:19981"
      const modelA = "direct-go-model-a"
      const modelB = "direct-go-model-b"
      const newRequestStarted = Promise.withResolvers<void>()
      const releaseNewRequest = Promise.withResolvers<void>()
      let blockedNewCredential = false
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname !== "/inference/go/openai/v1/models") return new Response(null, { status: 404 })
        const authorization = req.headers.get("authorization")
        if (authorization === "Bearer go_key_new" && !blockedNewCredential) {
          blockedNewCredential = true
          newRequestStarted.resolve()
          await releaseNewRequest.promise
          return new Response(null, { status: 401 })
        }
        const item = {
          id: authorization === "Bearer go_key_new" ? modelB : modelA,
          type: "chat",
          name: "Direct Go Model",
          release_date: "2026-12-15",
          modalities: { input: ["text"], output: ["text"] },
          capabilities: { tools: { supported: true }, reasoning: { supported: false } },
          limit: { context: 64000, output: 8192 },
          cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
          api: {
            "chat-completions": {
              base_url: "https://opencode.ai/inference/go/openai/v1",
              sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
            },
          },
          recommended_api: "chat-completions",
        }
        return Response.json({ object: "list", data: [item] })
      }
      const integrations = yield* Integration.Service
      yield* integrations.transform((editor) => {
        editor.update(Integration.ID.make("opencode-go"), (item) => {
          item.name = "OpenCode Go"
        })
        editor.method.update({ integrationID: Integration.ID.make("opencode-go"), method: { type: "key" } })
      })
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode-go"),
        value: Credential.Key.make({ type: "key", key: "go_key_old", metadata: { server } }),
      })
      yield* addPlugin().pipe(inProcess(handler))
      const models = yield* Model.Service
      const visible = (id: string) =>
        models.available().pipe(Effect.map((list) => list.some((item) => item.id === id && item.providerID === "opencode-go")))
      expect(yield* visible(modelA)).toBe(true)

      // Switching the active direct Go credential hides the previous connection's models immediately, before the new
      // connection's catalog request completes.
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode-go"),
        value: Credential.Key.make({ type: "key", key: "go_key_new", metadata: { server } }),
      })
      yield* Effect.promise(() => newRequestStarted.promise)
      expect(yield* visible(modelA)).toBe(false)
      releaseNewRequest.resolve()
      yield* drain
      yield* eventually(visible(modelA), (found) => !found)
      expect(yield* visible(modelB)).toBe(false)
    }),
  )

  it.effect("keeps direct Go live models when a sibling Location signs out of Console", () =>
    withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: undefined }, () =>
      Effect.gen(function* () {
        const directGoModel = "direct-go-sibling-model"
        const consoleLiveModel = "console-live-sibling-model"
        const consoleModel = "console-sibling-model"
        let mode: "active" | "signed-out" = "active"
        const server = "http://127.0.0.1:19981"
        const liveModel = (id: string, name: string) => ({
          id,
          type: "chat",
          name,
          release_date: "2026-12-15",
          modalities: { input: ["text"], output: ["text"] },
          capabilities: { tools: { supported: true }, reasoning: { supported: false } },
          limit: { context: 64000, output: 8192 },
          cost: { text: { input: { price: 0.1 }, output: { price: 0.4 } } },
          api: {
            "chat-completions": {
              base_url: "https://opencode.ai/inference/go/openai/v1",
              sdk: { opencodeai: "@opencode/ai/providers/openai-compatible" },
            },
          },
          recommended_api: "chat-completions",
        })
        const handler = (req: Request) => {
          const url = new URL(req.url)
          if (url.pathname === "/inference/go/openai/v1/models") {
            const authorization = req.headers.get("authorization")
            const item =
              authorization === "Bearer go_sibling_key"
                ? liveModel(directGoModel, "Direct Go Sibling Model")
                : liveModel(consoleLiveModel, "Console Live Sibling Model")
            return Response.json({ object: "list", data: [item] })
          }
          if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
          if (mode === "signed-out") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
          return Response.json({
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: `${server}/inference/go/openai/v1` },
                models: { [consoleModel]: { name: consoleModel } },
              },
            },
          })
        }
        const integrations = yield* Integration.Service
        yield* integrations.transform((editor) => {
          editor.update(Integration.ID.make("opencode-go"), (item) => {
            item.name = "OpenCode Go"
          })
          editor.method.update({ integrationID: Integration.ID.make("opencode-go"), method: { type: "key" } })
        })
        const bus = yield* Bus.Service
        const credentials = yield* Credential.Service
        const database = yield* Database.Service
        const cache = yield* SharedCache.Service
        yield* credentials.create({
          integrationID: Integration.ID.make("opencode"),
          value: Credential.Key.make({
            type: "key",
            key: "sk_sibling_console",
            metadata: { server, orgID: "wrk_sibling_go", orgName: "Sibling" },
          }),
        })
        yield* credentials.create({
          integrationID: Integration.ID.make("opencode-go"),
          value: Credential.Key.make({
            type: "key",
            key: "go_sibling_key",
            metadata: { server },
          }),
        })
        yield* addPlugin().pipe(inProcess(handler))
        const existing = yield* Model.Service
        const visible = (id: string, providerID?: string) =>
          existing.available().pipe(
            Effect.map((list) => list.some((item) => item.id === id && (providerID === undefined || item.providerID === providerID))),
          )
        expect(yield* visible(consoleModel)).toBe(true)
        expect(yield* visible(consoleLiveModel, "opencode-go")).toBe(true)
        expect(yield* visible(directGoModel, "opencode-go")).toBe(false)
        const otherLayer = makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, cache)),
        ])
        mode = "signed-out"
        yield* cache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            yield* drain
          }).pipe(Effect.provide(otherLayer)),
        )
        yield* drain
        expect(yield* visible(consoleModel)).toBe(false)
        expect(yield* visible(consoleLiveModel, "opencode-go")).toBe(false)
        expect(yield* visible(directGoModel, "opencode-go")).toBe(true)
      }),
    ),
  )

  it.effect("retries the same Console document after a verified publication fails", () =>
    Effect.gen(function* () {
      const initialID = "publication-initial"
      const candidateID = "publication-candidate"
      let modelID = initialID
      let candidateAttempts = 0
      let candidateVerified = false
      const handler = (req: Request) =>
        new URL(req.url).pathname === "/api/v2/config"
          ? Response.json({
              providers: {
                "opencode-go": {
                  name: "OpenCode Go",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                  models: { [modelID]: { name: modelID } },
                },
              },
            })
          : new Response(null, { status: 404 })
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_publication_retry",
          metadata: { server: "http://127.0.0.1:19987", orgID: "wrk_publication_retry", orgName: "Retry" },
        }),
      })
      const config = yield* Config.Service
      const publish = Config.Service.of({
        ...config,
        integration: (integrationID, document, verify) =>
          Effect.gen(function* () {
            if (document?.info.providers?.["opencode-go"]?.models?.[candidateID] && ++candidateAttempts === 1) {
              candidateVerified = verify ? yield* verify : false
              return { _tag: "Failed" as const }
            }
            return yield* config.integration!(integrationID, document, verify)
          }),
      })

      yield* withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: "1" }, () =>
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Config.Service, publish))
          const models = yield* Model.Service
          const visible = (id: string) =>
            models.available().pipe(Effect.map((list) => list.some((item) => item.id === id)))
          expect(yield* visible(initialID)).toBe(true)

          modelID = candidateID
          yield* TestClock.adjust("7 minutes")
          yield* drain
          expect(candidateAttempts).toBe(2)
          expect(candidateVerified).toBe(true)
          expect(yield* visible(candidateID)).toBe(true)
          expect(yield* visible(initialID)).toBe(false)
        }),
      )
    }),
  )

  it.effect("retries dependent adoption after interruption following snapshot assignment", () =>
    Effect.gen(function* () {
      const fetchConfig = () =>
        Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "adoption-pending-model": { name: "Adoption Pending Model" } },
            },
          },
        })
      const handler = (req: Request) =>
        new URL(req.url).pathname === "/api/v2/config" ? fetchConfig() : new Response(null, { status: 404 })
      const provider = yield* Provider.Service
      const interrupted = yield* Deferred.make<void>()
      let reloads = 0
      const controlled = Provider.Service.of({
        ...provider,
        reload: () =>
          Effect.suspend(() => {
            reloads += 1
            if (reloads === 2) {
              return Deferred.succeed(interrupted, undefined).pipe(Effect.andThen(Effect.interrupt))
            }
            return provider.reload()
          }),
      })
      yield* withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: "1" }, () =>
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          const created = yield* credentials.create({
            integrationID: Integration.ID.make("opencode"),
            value: Credential.Key.make({
              type: "key",
              key: "sk_adoption_pending",
              metadata: { server: "http://127.0.0.1:19990", orgID: "wrk_adoption", orgName: "Adoption" },
            }),
          })
          yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Provider.Service, controlled))
          yield* drain
          expect(reloads).toBe(0)
          const bus = yield* Bus.Service
          // The initial startup installs its transforms directly; a switch runs the first apply.
          yield* bus.publish(
            Credential.Event.Switched,
            { credentialID: created.id, integrationID: Integration.ID.make("opencode") },
            { global: true },
          )
          yield* drain
          expect(reloads).toBe(1)
          yield* bus.publish(
            Credential.Event.Switched,
            { credentialID: created.id, integrationID: Integration.ID.make("opencode") },
            { global: true },
          )
          yield* Deferred.await(interrupted)
          yield* drain
          expect(reloads).toBe(2)
          // The interrupted refresh already assigned the same snapshot. A later polled check with that equal
          // snapshot must still retry adoption of the dependent catalogs.
          yield* TestClock.adjust("7 minutes")
          yield* drain
          expect(reloads).toBeGreaterThanOrEqual(3)
          const models = yield* Model.Service
          expect((yield* models.available()).some((model) => model.id === "adoption-pending-model")).toBe(true)
        }),
      )
    }),
  )

  it.effect("retries publication after an initial Config.integration reload failure", () =>
    Effect.gen(function* () {
      let attempts = 0
      const handler = (req: Request) =>
        new URL(req.url).pathname === "/api/v2/config"
          ? Response.json({
              policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
              providers: {
                "opencode-go": {
                  name: "OpenCode Go",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                  models: { "retry-initial-model": { name: "Retry Initial Model" } },
                },
              },
            })
          : new Response(null, { status: 404 })
      yield* withEnv({ OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH: undefined }, () =>
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          yield* credentials.create({
            integrationID: Integration.ID.make("opencode"),
            value: Credential.Key.make({
              type: "key",
              key: "sk_retry_initial",
              metadata: { server: "http://127.0.0.1:19984", orgID: "wrk_retry_initial", orgName: "Retry Initial" },
            }),
          })
          const config = yield* Config.Service
          const flaky = Config.Service.of({
            ...config,
            integration: (integrationID, document, verify) => {
              if (++attempts === 1) return Effect.succeed({ _tag: "Failed" as const })
              return config.integration!(integrationID, document, verify)
            },
          })
          yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Config.Service, flaky))
          const models = yield* Model.Service
          expect((yield* models.available()).some((m) => m.id === "retry-initial-model")).toBe(false)
          yield* TestClock.adjust("1 second")
          yield* drain
          expect(attempts).toBe(2)
          expect((yield* models.available()).some((m) => m.id === "retry-initial-model")).toBe(true)
          const entries = yield* config.entries()
          expect(
            entries.flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : [])).some(
              (policy) => policy.action === "provider.use" && policy.resource === "openai" && policy.effect === "deny",
            ),
          ).toBe(true)
        }),
      )
    }),
  )

  it.effect("persists sign-out revocation across cold restarts and outages", () =>
    Effect.gen(function* () {
      let mode: "active" | "signed-out" | "unavailable" | "missing" = "active"
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "signed-out") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        if (mode === "missing") return new Response(null, { status: 404 })
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "revocation-model": { name: "Revocation Model" } },
            },
          },
        })
      }
      const credID = Credential.ID.create()
      const server = "http://127.0.0.1:19983"
      const orgID = "wrk_revocation"
      const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_revocation").slice(0, 16)])
      const cacheRoot = path.join(Global.Path.cache, "opencode-console")
      const remoteFile = path.join(cacheRoot, `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(cacheRoot, `${Hash.sha256(workspace)}.signed-out`)
      const freshGraph = () =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const credentials = yield* Credential.Service
              yield* credentials.create({
                id: credID,
                integrationID: Integration.ID.make("opencode"),
                value: Credential.Key.make({
                  type: "key",
                  key: "sk_revocation",
                  metadata: { server, orgID, orgName: "Revocation" },
                }),
              })
              yield* addPlugin().pipe(inProcess(handler))
              const models = yield* Model.Service
              return (yield* models.available()).some((m) => m.id === "revocation-model")
            }).pipe(Effect.provide(makePluginTestLayer())),
          ),
        )
      try {
        fs.rmSync(remoteFile, { force: true })
        fs.rmSync(markerFile, { force: true })
        expect(yield* Effect.promise(() => freshGraph())).toBe(true)
        expect(fs.existsSync(remoteFile)).toBe(true)
        mode = "signed-out"
        expect(yield* Effect.promise(() => freshGraph())).toBe(false)
        expect(fs.existsSync(markerFile)).toBe(true)
        expect(fs.existsSync(remoteFile)).toBe(false)
        // A cold start with a saved credential and a failed Console read must honor the persisted revocation.
        mode = "unavailable"
        expect(yield* Effect.promise(() => freshGraph())).toBe(false)
        // Successful reauthentication clears the revocation and restores access.
        mode = "active"
        expect(yield* Effect.promise(() => freshGraph())).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
      } finally {
        fs.rmSync(remoteFile, { force: true })
        fs.rmSync(markerFile, { force: true })
      }
    }),
  )

  it.effect("retries clearing the signed-out marker after a failed removal and survives an offline restart", () =>
    Effect.gen(function* () {
      let mode: "active" | "signed-out" | "unavailable" = "active"
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "signed-out") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "marker-retry-model": { name: "Marker Retry Model" } },
            },
          },
        })
      }
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const cache = yield* SharedCache.Service
      const server = "http://127.0.0.1:19979"
      const orgID = "wrk_marker_retry"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_marker_retry",
          metadata: { server, orgID, orgName: "Marker Retry" },
        }),
      })
      const workspace = JSON.stringify([
        server,
        `credential:${created.id}`,
        orgID,
        Hash.sha256("sk_marker_retry").slice(0, 16),
      ])
      const remoteFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.signed-out`)
      fs.rmSync(remoteFile, { recursive: true, force: true })
      fs.rmSync(markerFile, { force: true })
      const sharedLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, cache)),
        ])
      const freshLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
        ])
      const load = (layer: ReturnType<typeof sharedLayer>) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            const models = yield* Model.Service
            return (yield* models.available()).some((model) => model.id === "marker-retry-model")
          }).pipe(Effect.provide(layer)),
        )
      const originalRemove = fs.rmSync
      try {
        expect(yield* load(sharedLayer())).toBe(true)
        expect(fs.existsSync(remoteFile)).toBe(true)
        mode = "signed-out"
        yield* cache.expire
        expect(yield* load(sharedLayer())).toBe(false)
        expect(fs.existsSync(markerFile)).toBe(true)
        expect(typeof (yield* credentials.get(created.id))?.value.metadata?.consoleSignedOut).toBe("string")
        // Reauthenticate while marker removal is denied. Recovery succeeds, but cleanup must stay pending.
        mode = "active"
        yield* cache.expire
        const fsMutable = fs as unknown as { rmSync: typeof fs.rmSync }
        fsMutable.rmSync = ((...args: Parameters<typeof originalRemove>) => {
          const [target, options] = args
          if (target === markerFile) throw Object.assign(new Error("simulated unlink denial"), { code: "EACCES" })
          return originalRemove(target, options)
        }) as typeof fs.rmSync
        try {
          expect(yield* load(sharedLayer())).toBe(true)
        } finally {
          fsMutable.rmSync = originalRemove
        }
        expect(fs.existsSync(markerFile)).toBe(true)
        expect((yield* credentials.get(created.id))?.value.metadata?.consoleSignedOut).toBeUndefined()
        // A later successful load retries cleanup and removes the marker.
        yield* cache.expire
        expect(yield* load(sharedLayer())).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
        // A cold offline restart now restores the persisted policy instead of reading a stale sign-out marker.
        mode = "unavailable"
        expect(yield* load(freshLayer())).toBe(true)
      } finally {
        fs.rmSync(remoteFile, { recursive: true, force: true })
        fs.rmSync(markerFile, { force: true })
      }
    }),
  )

  it.effect("keeps credential revocation across outage even when cache markers cannot be written", () =>
    Effect.gen(function* () {
      let mode: "active" | "signed-out" | "unavailable" | "missing" = "active"
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "signed-out") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        if (mode === "missing") return new Response(null, { status: 404 })
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "durable-revocation-model": { name: "Durable Revocation Model" } },
            },
          },
        })
      }
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const cache = yield* SharedCache.Service
      const server = "http://127.0.0.1:19982"
      const orgID = "wrk_durable_revocation"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_durable_revocation",
          metadata: { server, orgID, orgName: "Durable Revocation" },
        }),
      })
      const workspace = JSON.stringify([
        server,
        `credential:${created.id}`,
        orgID,
        Hash.sha256("sk_durable_revocation").slice(0, 16),
      ])
      const remoteFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.signed-out`)
      const invalidFile = path.join(Global.Path.state, "opencode-console", `${Hash.sha256(workspace)}.invalid`)
      fs.rmSync(remoteFile, { recursive: true, force: true })
      fs.rmSync(markerFile, { force: true })
      fs.rmSync(invalidFile, { force: true })
      const sharedLayer = (sharedCache = cache) =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, sharedCache)),
        ])
      const visible = () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          return (yield* models.available()).some((model) => model.id === "durable-revocation-model")
        })
      const originalWrite = fs.writeFileSync
      const originalRemove = fs.rmSync
      const originalOpen = fs.openSync
      const originalMkdir = fs.mkdirSync
      const blocked = (target: unknown) => String(target).includes("opencode-console")
      const restoreFs = () => {
        const fsMutable = fs as unknown as {
          writeFileSync: typeof fs.writeFileSync
          rmSync: typeof fs.rmSync
          openSync: typeof fs.openSync
          mkdirSync: typeof fs.mkdirSync
        }
        fsMutable.writeFileSync = originalWrite
        fsMutable.rmSync = originalRemove
        fsMutable.openSync = originalOpen
        fsMutable.mkdirSync = originalMkdir
      }
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(true)
          }).pipe(Effect.provide(sharedLayer())),
        )
        expect(fs.existsSync(remoteFile)).toBe(true)
        // Block all policy-cache/state writes and deletes while Console revokes the credential and for the
        // offline restart checks below.
        const fsMutable = fs as unknown as {
          writeFileSync: typeof fs.writeFileSync
          rmSync: typeof fs.rmSync
          openSync: typeof fs.openSync
          mkdirSync: typeof fs.mkdirSync
        }
        fsMutable.writeFileSync = ((...args: Parameters<typeof originalWrite>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalWrite(...args)
        }) as typeof fs.writeFileSync
        fsMutable.rmSync = ((...args: Parameters<typeof originalRemove>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalRemove(...args)
        }) as typeof fs.rmSync
        fsMutable.openSync = ((...args: Parameters<typeof originalOpen>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalOpen(...args)
        }) as typeof fs.openSync
        fsMutable.mkdirSync = ((...args: Parameters<typeof originalMkdir>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalMkdir(...args)
        }) as typeof fs.mkdirSync
        mode = "signed-out"
        yield* cache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(false)
          }).pipe(Effect.provide(sharedLayer())),
        )
        expect(typeof (yield* credentials.get(created.id))?.value.metadata?.consoleSignedOut).toBe("string")
        expect(fs.existsSync(remoteFile)).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
        // A fresh process during an outage has a new SharedCache and a readable old remote file, but must honor
        // the durable credential revocation instead of restoring workspace providers while writes stay blocked.
        mode = "unavailable"
        const freshCacheLayer = () =>
          makePluginTestLayer(undefined, undefined, [
            Bus.node.replace(Layer.succeed(Bus.Service, bus)),
            Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
            Database.node.replace(Layer.succeed(Database.Service, database)),
          ])
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(false)
          }).pipe(Effect.provide(freshCacheLayer())),
        )
        expect(fs.existsSync(remoteFile)).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
        // A 404 (including a missing Console config) must not clear a durable revocation.
        mode = "missing"
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(false)
          }).pipe(Effect.provide(freshCacheLayer())),
        )
        const stored = yield* credentials.get(created.id)
        expect(typeof stored?.value.metadata?.consoleSignedOut).toBe("string")
        expect(fs.existsSync(remoteFile)).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
      } finally {
        restoreFs()
        fs.rmSync(remoteFile, { recursive: true, force: true })
        fs.rmSync(markerFile, { force: true })
        fs.rmSync(invalidFile, { force: true })
      }
    }),
  )

  it.effect("keeps expired OAuth workspace revocations fail-closed across a refresh outage with a readable policy cache", () =>
    Effect.gen(function* () {
      let mode: "active" | "unavailable" = "active"
      let refreshCalls = 0
      const handler = (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/auth/device/token") {
          refreshCalls += 1
          return new Response("refresh outage", { status: 520 })
        }
        if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        return Response.json({
          policies: [{ action: "provider.use", resource: "openai", effect: "allow" }],
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "oauth-revocation-model": { name: "OAuth Revocation Model" } },
            },
          },
        })
      }
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const server = "http://127.0.0.1:19986"
      const orgID = "wrk_oauth_revocation"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("device"),
          access: "tok_live",
          refresh: "ref_live",
          expires: Date.now() + 3600_000,
          metadata: { server, orgID, orgName: "OAuth Revocation" },
        }),
      })
      const workspace = JSON.stringify([server, `credential:${created.id}`, orgID])
      const remoteFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.signed-out`)
      fs.rmSync(remoteFile, { recursive: true, force: true })
      fs.rmSync(markerFile, { force: true })
      const graphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
        ])
      const visible = () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          return (yield* models.available()).some((model) => model.id === "oauth-revocation-model")
        })
      const allowPolicy = () =>
        Effect.gen(function* () {
          const config = yield* Config.Service
          const policies = (yield* config.entries()).flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
          return policies.some(
            (policy) => policy.action === "provider.use" && policy.resource === "openai" && policy.effect === "allow",
          )
        })
      const originalWrite = fs.writeFileSync
      const originalRemove = fs.rmSync
      const originalOpen = fs.openSync
      const originalMkdir = fs.mkdirSync
      const blocked = (target: unknown) => String(target).includes("opencode-console")
      const restoreFs = () => {
        const fsMutable = fs as unknown as {
          writeFileSync: typeof fs.writeFileSync
          rmSync: typeof fs.rmSync
          openSync: typeof fs.openSync
          mkdirSync: typeof fs.mkdirSync
        }
        fsMutable.writeFileSync = originalWrite
        fsMutable.rmSync = originalRemove
        fsMutable.openSync = originalOpen
        fsMutable.mkdirSync = originalMkdir
      }
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(true)
            expect(yield* allowPolicy()).toBe(true)
          }).pipe(Effect.provide(graphLayer())),
        )
        expect(fs.existsSync(remoteFile)).toBe(true)
        // Revoke the workspace on the stored credential and expire OAuth so a restart must refresh and cross
        // an outage before the Console policy loader runs.
        yield* credentials.update(created.id, {
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("device"),
            access: "tok_expired",
            refresh: "ref_expired",
            expires: 1,
            metadata: {
              server,
              orgID,
              orgName: "OAuth Revocation",
              consoleSignedOut: "revoked-token",
              consoleSignedOutWorkspace: workspace,
            },
          }),
        })
        mode = "unavailable"
        // Keep the stale policy cache readable and block marker writes/deletes.
        const fsMutable = fs as unknown as {
          writeFileSync: typeof fs.writeFileSync
          rmSync: typeof fs.rmSync
          openSync: typeof fs.openSync
          mkdirSync: typeof fs.mkdirSync
        }
        fsMutable.writeFileSync = ((...args: Parameters<typeof originalWrite>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalWrite(...args)
        }) as typeof fs.writeFileSync
        fsMutable.rmSync = ((...args: Parameters<typeof originalRemove>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalRemove(...args)
        }) as typeof fs.rmSync
        fsMutable.openSync = ((...args: Parameters<typeof originalOpen>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalOpen(...args)
        }) as typeof fs.openSync
        fsMutable.mkdirSync = ((...args: Parameters<typeof originalMkdir>) => {
          if (blocked(args[0])) throw Object.assign(new Error("blocked"), { code: "EACCES" })
          return originalMkdir(...args)
        }) as typeof fs.mkdirSync
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(refreshCalls).toBeGreaterThanOrEqual(1)
            expect(yield* visible()).toBe(false)
            expect(yield* allowPolicy()).toBe(false)
          }).pipe(Effect.provide(graphLayer())),
        )
        const stored = yield* credentials.get(created.id)
        expect(stored?.value.metadata?.consoleSignedOut).toBe("revoked-token")
        expect(stored?.value.metadata?.consoleSignedOutWorkspace).toBe(workspace)
        expect(fs.existsSync(remoteFile)).toBe(true)
        expect(fs.existsSync(markerFile)).toBe(false)
      } finally {
        restoreFs()
        fs.rmSync(remoteFile, { recursive: true, force: true })
        fs.rmSync(markerFile, { force: true })
      }
    }),
  )

  it.effect("ignores a durable revocation bound to a different workspace", () =>
    Effect.gen(function* () {
      let mode: "active" | "unavailable" = "active"
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "binding-model": { name: "Binding Model" } },
            },
          },
        })
      }
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const server = "http://127.0.0.1:19985"
      const orgID = "wrk_binding"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_binding",
          metadata: { server, orgID, orgName: "Binding" },
        }),
      })
      const workspace = JSON.stringify([
        server,
        `credential:${created.id}`,
        orgID,
        Hash.sha256("sk_binding").slice(0, 16),
      ])
      const remoteFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.signed-out`)
      fs.rmSync(remoteFile, { recursive: true, force: true })
      fs.rmSync(markerFile, { force: true })
      const graphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
        ])
      const visible = () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          return (yield* models.available()).some((model) => model.id === "binding-model")
        })
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(true)
          }).pipe(Effect.provide(graphLayer())),
        )
        expect(fs.existsSync(remoteFile)).toBe(true)
        yield* credentials.update(created.id, {
          value: Credential.Key.make({
            type: "key",
            key: "sk_binding",
            metadata: {
              server,
              orgID,
              orgName: "Binding",
              consoleSignedOut: "revoked-token",
              consoleSignedOutWorkspace: "a-different-workspace",
            },
          }),
        })
        mode = "unavailable"
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(true)
          }).pipe(Effect.provide(graphLayer())),
        )
      } finally {
        fs.rmSync(remoteFile, { recursive: true, force: true })
        fs.rmSync(markerFile, { force: true })
      }
    }),
  )

  it.effect("treats a token-only legacy revocation as requiring authenticated recovery", () =>
    Effect.gen(function* () {
      let mode: "active" | "unavailable" = "active"
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "unavailable") return new Response(null, { status: 520 })
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "legacy-binding-model": { name: "Legacy Binding Model" } },
            },
          },
        })
      }
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const server = "http://127.0.0.1:19987"
      const orgID = "wrk_legacy_binding"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_legacy_binding",
          metadata: { server, orgID, orgName: "Legacy Binding" },
        }),
      })
      const workspace = JSON.stringify([
        server,
        `credential:${created.id}`,
        orgID,
        Hash.sha256("sk_legacy_binding").slice(0, 16),
      ])
      const remoteFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      const markerFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.signed-out`)
      fs.rmSync(remoteFile, { recursive: true, force: true })
      fs.rmSync(markerFile, { force: true })
      const graphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
        ])
      const visible = () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          return (yield* models.available()).some((model) => model.id === "legacy-binding-model")
        })
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(true)
          }).pipe(Effect.provide(graphLayer())),
        )
        expect(fs.existsSync(remoteFile)).toBe(true)
        yield* credentials.update(created.id, {
          value: Credential.Key.make({
            type: "key",
            key: "sk_legacy_binding",
            metadata: {
              server,
              orgID,
              orgName: "Legacy Binding",
              consoleSignedOut: "legacy-revoked-token",
            },
          }),
        })
        mode = "unavailable"
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
            expect(yield* visible()).toBe(false)
          }).pipe(Effect.provide(graphLayer())),
        )
      } finally {
        fs.rmSync(remoteFile, { recursive: true, force: true })
        fs.rmSync(markerFile, { force: true })
      }
    }),
  )

  it.effect("does not follow a symlinked signed-out marker when recording a sign-out", () =>
    Effect.gen(function* () {
      let mode: "active" | "signed-out" = "active"
      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const cache = yield* SharedCache.Service
      const server = "http://127.0.0.1:19988"
      const orgID = "wrk_symlink_marker"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_symlink_marker",
          metadata: { server, orgID, orgName: "Symlink Marker" },
        }),
      })
      const workspace = JSON.stringify([
        server,
        `credential:${created.id}`,
        orgID,
        Hash.sha256("sk_symlink_marker").slice(0, 16),
      ])
      const cacheDir = path.join(Global.Path.cache, "opencode-console")
      const markerFile = path.join(cacheDir, `${Hash.sha256(workspace)}.signed-out`)
      const victimFile = path.join(Global.Path.cache, "symlink-marker-victim.txt")
      fs.mkdirSync(cacheDir, { recursive: true })
      fs.rmSync(markerFile, { force: true })
      fs.writeFileSync(victimFile, "do-not-overwrite", { encoding: "utf8" })
      const handler = (req: Request) => {
        if (new URL(req.url).pathname !== "/api/v2/config") return new Response(null, { status: 404 })
        if (mode === "signed-out") {
          if (!fs.existsSync(markerFile)) fs.symlinkSync(victimFile, markerFile)
          return Response.json({ _tag: "Unauthorized" }, { status: 401 })
        }
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "symlink-model": { name: "Symlink Model" } },
            },
          },
        })
      }
      const graphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, cache)),
        ])
      try {
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
          }).pipe(Effect.provide(graphLayer())),
        )
        mode = "signed-out"
        yield* cache.expire
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* addPlugin().pipe(inProcess(handler))
          }).pipe(Effect.provide(graphLayer())),
        )
        const stored = yield* credentials.get(created.id)
        expect(fs.lstatSync(markerFile).isSymbolicLink()).toBe(true)
        expect(fs.readFileSync(victimFile, "utf8")).toBe("do-not-overwrite")
        expect(typeof stored?.value.metadata?.consoleSignedOut).toBe("string")
      } finally {
        fs.rmSync(markerFile, { force: true })
        fs.rmSync(victimFile, { force: true })
      }
    }),
  )

  it.effect("direct 401 SignedOutError clears cached Console config and Config.integration Failed does not advance snapshot", () =>
    Effect.gen(function* () {
      let configMode: "ok" | "401" = "ok"
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/v2/config") {
          if (configMode === "401") return Response.json({ _tag: "Unauthorized" }, { status: 401 })
          return Response.json({
            policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { "signed-out-test-model": { name: "Signed Out Test Model" } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const bus = yield* Bus.Service
      const credentials = yield* Credential.Service
      const database = yield* Database.Service
      const sharedCache = yield* SharedCache.Service
      const server = "http://127.0.0.1:19988"
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_signout_direct",
          metadata: { server, orgID: "wrk_direct_401", orgName: "Direct 401" },
        }),
      })

      const sharedGraphLayer = () =>
        makePluginTestLayer(undefined, undefined, [
          Bus.node.replace(Layer.succeed(Bus.Service, bus)),
          Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
          Database.node.replace(Layer.succeed(Database.Service, database)),
          SharedCache.node.replace(Layer.succeed(SharedCache.Service, sharedCache)),
        ])

      // 1. If Config.integration returns Failed on startup, snapshot must NOT advance and no models/policies publish.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const innerConfig = yield* Config.Service
          const failingConfig = Config.Service.of({
            ...innerConfig,
            integration: () => Effect.succeed({ _tag: "Failed" as const }),
          })
          yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Config.Service, failingConfig))
          const models = yield* Model.Service
          expect((yield* models.available()).some((m) => m.id === "signed-out-test-model")).toBe(false)
        }).pipe(Effect.provide(sharedGraphLayer())),
      )

      // 2. Normal load populates SharedCache and disk, then direct 401 SignedOutError clears both.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler))
          const models = yield* Model.Service
          expect((yield* models.available()).some((m) => m.id === "signed-out-test-model")).toBe(true)
        }).pipe(Effect.provide(sharedGraphLayer())),
      )

      configMode = "401"
      yield* sharedCache.expire
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* addPlugin().pipe(inProcess(handler))
          const models = yield* Model.Service
          expect((yield* models.available()).some((m) => m.id === "signed-out-test-model")).toBe(false)
          const config = yield* Config.Service
          const policies = (yield* config.entries()).flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
          expect(
            policies.some((p) => p.action === "provider.use" && p.resource === "openai" && p.effect === "deny"),
          ).toBe(false)
          expect(yield* sharedCache.peek(`opencode-console:${JSON.stringify([server, `credential:${created.id}`, "wrk_direct_401", Hash.sha256("sk_signout_direct").slice(0, 16)])}`)).toBeUndefined()
        }).pipe(Effect.provide(sharedGraphLayer())),
      )
    }),
  )

  it.effect("drops an in-flight Console config response if org_id changed on the same credential before apply", () =>
    Effect.gen(function* () {
      let releaseAlpha: (() => void) | undefined
      const alphaStarted = new Promise<void>((resolve) => {
        releaseAlpha = resolve
      })
      let resolveAlphaConfig: ((res: Response) => void) | undefined
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/v2/config") {
          const org = req.headers.get("x-org-id")
          if (org === "wrk_race_a") {
            releaseAlpha?.()
            return await new Promise<Response>((resolve) => {
              resolveAlphaConfig = resolve
            })
          }
          return Response.json({
            providers: {
              "opencode-go": {
                name: `Go ${org}`,
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { [`race-model-${org}`]: { name: `Race ${org}` } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_race",
          metadata: { server: "http://127.0.0.1:19991", orgID: "wrk_race_a", orgName: "Race A" },
        }),
      })

      // Start plugin startup while wrk_race_a /api/v2/config hangs in flight.
      const startup = yield* addPlugin().pipe(inProcess(handler), Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => alphaStarted)

      // Change orgID on the SAME credential ID before the in-flight wrk_race_a response finishes.
      yield* credentials.update(created.id, {
        value: Credential.Key.make({
          type: "key",
          key: "sk_race",
          metadata: { server: "http://127.0.0.1:19991", orgID: "wrk_race_b", orgName: "Race B" },
        }),
      })
      resolveAlphaConfig?.(
        Response.json({
          providers: {
            "opencode-go": {
              name: "Go wrk_race_a",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "race-model-wrk_race_a": { name: "Race A" } },
            },
          },
        }),
      )
      yield* Fiber.await(startup)
      yield* drain

      const models = yield* Model.Service
      expect((yield* models.available()).some((m) => m.id === "race-model-wrk_race_a")).toBe(false)
      // Post-subscription reconciliation must immediately reload the new wrk_race_b workspace even with polling off.
      expect((yield* models.available()).some((m) => m.id === "race-model-wrk_race_b")).toBe(true)
    }),
  )

  it.effect("blocks stale Config.integration commit when org_id changes while waiting for config lock", () =>
    Effect.gen(function* () {
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/v2/config") {
          const org = req.headers.get("x-org-id")
          return Response.json({
            providers: {
              "opencode-go": {
                name: `Go ${org}`,
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { [`commit-model-${org}`]: { name: `Commit ${org}` } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const credentials = yield* Credential.Service
      const innerConfig = yield* Config.Service
      const created = yield* credentials.create({
        integrationID: Integration.ID.make("opencode"),
        value: Credential.Key.make({
          type: "key",
          key: "sk_commit_race",
          metadata: { server: "http://127.0.0.1:19990", orgID: "wrk_commit_a", orgName: "Commit A" },
        }),
      })

      let swappedBeforeCommit = false
      const raceConfig = Config.Service.of({
        ...innerConfig,
        integration: (integrationID, document, verify) =>
          Effect.gen(function* () {
            // Simulate an org change occurring AFTER load() returned and while waiting for Config's reload lock.
            if (!swappedBeforeCommit && document?.organization === "Commit A") {
              swappedBeforeCommit = true
              yield* credentials.update(created.id, {
                value: Credential.Key.make({
                  type: "key",
                  key: "sk_commit_race",
                  metadata: { server: "http://127.0.0.1:19990", orgID: "wrk_commit_b", orgName: "Commit B" },
                }),
              })
            }
            return yield* innerConfig.integration!(integrationID, document, verify)
          }),
      })

      yield* addPlugin().pipe(inProcess(handler), Effect.provideService(Config.Service, raceConfig))
      yield* drain

      expect(swappedBeforeCommit).toBe(true)
      const models = yield* Model.Service
      const available = yield* models.available()
      expect(available.some((m) => m.id === "commit-model-wrk_commit_a")).toBe(false)
      expect(available.some((m) => m.id === "commit-model-wrk_commit_b")).toBe(true)
    }),
  )

  test("SharedCache.expire preserves provider.use deny policies on reload outage even when disk persistence fails", async () => {
    const runScenario = async (blockDiskWrite: boolean) => {
      let outage = false
      let outageConfigCalls = 0
      const handler = async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/v2/config") {
          if (outage) {
            outageConfigCalls += 1
            return new Response("console outage", { status: 520 })
          }
          return Response.json({
            policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
            providers: {
              "opencode-go": {
                name: "OpenCode Go",
                package: "@opencode/ai/providers/openai-compatible",
                settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
                models: { "policy-go-model": { name: "Policy Go Model" } },
              },
            },
          })
        }
        return new Response(null, { status: 404 })
      }

      const credID = Credential.ID.create()
      const server = "http://127.0.0.1:19989"
      const orgID = blockDiskWrite ? "wrk_disk_fail" : "wrk_disk_ok"
      const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_policy_reload").slice(0, 16)])
      const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
      fs.rmSync(cacheFile, { recursive: true, force: true })
      if (blockDiskWrite) {
        // Place a directory at the exact target file path so persistRemote's atomic rename fails and is swallowed.
        fs.mkdirSync(cacheFile, { recursive: true })
      }

      try {
        return await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const bus = yield* Bus.Service
              const credentials = yield* Credential.Service
              const database = yield* Database.Service
              const sharedCache = yield* SharedCache.Service
              yield* credentials.create({
                id: credID,
                integrationID: Integration.ID.make("opencode"),
                value: Credential.Key.make({
                  type: "key",
                  key: "sk_policy_reload",
                  metadata: { server, orgID, orgName: orgID },
                }),
              })

              // 1. Initial location loads Console deny policy for openai.
              yield* addPlugin().pipe(inProcess(handler))
              const diskPresent = fs.existsSync(cacheFile) && fs.statSync(cacheFile).isFile()
              expect(diskPresent).toBe(!blockDiskWrite)

              // 2. Simulate location.reload: expire SharedCache (preserving last-known-good) + rebuild location during 520 outage.
              outage = true
              yield* sharedCache.expire
              const reloadedLayer = makePluginTestLayer(undefined, undefined, [
                Bus.node.replace(Layer.succeed(Bus.Service, bus)),
                Credential.node.replace(Layer.succeed(Credential.Service, credentials)),
                Database.node.replace(Layer.succeed(Database.Service, database)),
                SharedCache.node.replace(Layer.succeed(SharedCache.Service, sharedCache)),
              ])
              return yield* Effect.scoped(
                Effect.gen(function* () {
                  const catalog = yield* Provider.Service
                  yield* catalog.transform((c) => c.update(Provider.ID.openai, () => {}))
                  // Sanity check: openai is available before Console policy enforcement activates.
                  expect(yield* catalog.get(Provider.ID.openai)).toBeDefined()
                  const plugin = yield* Plugin.Service
                  const policyHost = yield* PluginHost.make(plugin, "policy-test")
                  yield* addPlugin().pipe(inProcess(handler))
                  yield* ConfigPolicyPlugin.Plugin.effect(policyHost)
                  const config = yield* Config.Service
                  const entries = yield* config.entries()
                  const policies = entries.flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : []))
                  const deniesOpenai = policies.some(
                    (p) => p.action === "provider.use" && p.resource === "openai" && p.effect === "deny",
                  )
                  const openaiProvider = yield* catalog.get(Provider.ID.openai)
                  return { deniesOpenai, openaiAvailable: openaiProvider !== undefined, outageConfigCalls }
                }).pipe(Effect.provide(reloadedLayer)),
              )
            }).pipe(Effect.provide(makePluginTestLayer())),
          ),
        )
      } finally {
        fs.rmSync(cacheFile, { recursive: true, force: true })
      }
    }

    // Successful-write control
    const okControl = await runScenario(false)
    expect(okControl.outageConfigCalls).toBeGreaterThanOrEqual(1)
    expect(okControl.deniesOpenai).toBe(true)
    expect(okControl.openaiAvailable).toBe(false)

    // Failed persistence write + SharedCache.expire + Console outage must still deny openai
    const failedDisk = await runScenario(true)
    expect(failedDisk.outageConfigCalls).toBeGreaterThanOrEqual(1)
    expect(failedDisk.deniesOpenai).toBe(true)
    expect(failedDisk.openaiAvailable).toBe(false)
  })

  test("cold restart during Console outage fails closed after a failed policy persistence write", async () => {
    let outage = false
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
      if (outage) return new Response("console outage", { status: 520 })
      return Response.json({
        policies: [{ action: "provider.use", resource: "openai", effect: "deny" }],
        providers: {
          "opencode-go": {
            name: "OpenCode Go",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
            models: { "policy-loss-model": { name: "Policy Loss Model" } },
          },
        },
      })
    }

    const credID = Credential.ID.create()
    const server = "http://127.0.0.1:19988"
    const orgID = "wrk_policy_loss"
    const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_policy_loss").slice(0, 16)])
    const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
    fs.rmSync(cacheFile, { recursive: true, force: true })
    // A directory at the target path makes persistRemote fail while the active session still gets its policy.
    fs.mkdirSync(cacheFile, { recursive: true })

    const runFreshGraph = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service
            yield* credentials.create({
              id: credID,
              integrationID: Integration.ID.make("opencode"),
              value: Credential.Key.make({
                type: "key",
                key: "sk_policy_loss",
                metadata: { server, orgID, orgName: "Policy Loss" },
              }),
            })
            yield* addPlugin().pipe(inProcess(handler))
            const config = yield* Config.Service
            const models = yield* Model.Service
            const policies = (yield* config.entries()).flatMap((entry) =>
              entry.type === "document" ? (entry.info.policies ?? []) : [],
            )
            const db = (yield* Database.Service).db
            const sessionID = Session.ID.make("ses_policy_loss")
            yield* db
              .insert(ProjectTable)
              .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
              .onConflictDoNothing()
              .run()
              .pipe(Effect.orDie)
            yield* db
              .insert(SessionTable)
              .values({
                id: sessionID,
                project_id: Project.ID.global,
                slug: "policy-loss",
                directory: "/project",
                title: "policy loss",
                version: "test",
                agent: Agent.ID.make("build"),
              })
              .onConflictDoNothing()
              .run()
              .pipe(Effect.orDie)
            const agents = yield* Agent.Service
            yield* agents.transform((editor) => {
              editor.update(Agent.defaultID, (agent) => {
                agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
              })
            })
            const permission = yield* Permission.Service
            const toolDenied = yield* permission
              .assertNotDenied({ sessionID, action: "read", resources: ["src/index.ts"] })
              .pipe(
                Effect.as(false),
                Effect.catchTag("Permission.BlockedError", () => Effect.succeed(true)),
              )
            return {
              policies,
              toolDenied,
              models: (yield* models.available()).map((model) => String(model.id)),
            }
          }).pipe(Effect.provide(makePluginTestLayer(Permission.node))),
        ),
      )

    try {
      const online = await runFreshGraph()
      expect(
        online.policies.some(
          (policy) => policy.action === "provider.use" && policy.resource === "openai" && policy.effect === "deny",
        ),
      ).toBe(true)
      expect(online.toolDenied).toBe(false)
      expect(online.models).toContain("policy-loss-model")
      expect(fs.statSync(cacheFile).isDirectory()).toBe(true)

      // Fresh process, Console unreachable, and no persisted policy: fail closed instead of starting unrestrained.
      outage = true
      const offline = await runFreshGraph()
      expect(offline.models).not.toContain("policy-loss-model")
      expect(offline.toolDenied).toBe(true)
      expect(ManagedPolicy.decision(offline.policies, "integration.connect", "opencode")).toBe("allow")
      expect(ManagedPolicy.decision(offline.policies, "integration.connect", "github")).toBe("deny")
      for (const action of [
        "provider.use",
        "tool.use",
        "experimental.tool.auto",
        "experimental.permission.save",
        "experimental.server.pair",
        "integration.use",
        "mcp.use",
        "skill.use",
        "plugin.use",
        "websearch.use",
      ]) {
        expect(
          offline.policies.some(
            (policy) => policy.action === action && policy.resource === "*" && policy.effect === "deny",
          ),
        ).toBe(true)
      }
    } finally {
      fs.rmSync(cacheFile, { recursive: true, force: true })
    }
  })

  test("locked-down startup retries Console policy after a connection update", async () => {
    let outage = true
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
      if (outage) return new Response("console outage", { status: 520 })
      return Response.json({ policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] })
    }
    const credID = Credential.ID.create()
    const server = "http://127.0.0.1:19987"
    const orgID = "wrk_recovery"
    const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_recovery").slice(0, 16)])
    const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
    const invalidFile = path.join(Global.Path.state, "opencode-console", `${Hash.sha256(workspace)}.invalid`)
    fs.rmSync(cacheFile, { recursive: true, force: true })
    fs.rmSync(invalidFile, { force: true })
    try {
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service
            yield* credentials.create({
              id: credID,
              integrationID: Integration.ID.make("opencode"),
              value: Credential.Key.make({
                type: "key",
                key: "sk_recovery",
                metadata: { server, orgID, orgName: "Recovery" },
              }),
            })
            yield* addPlugin().pipe(inProcess(handler))
            const config = yield* Config.Service
            const policies = () =>
              config
                .entries()
                .pipe(
                  Effect.map((entries) =>
                    entries.flatMap((entry) => (entry.type === "document" ? (entry.info.policies ?? []) : [])),
                  ),
                )
            const before = yield* policies()
            const beforeDenied =
              ManagedPolicy.toolPolicy(before, { action: "read", resources: ["src/index.ts"] })?.effect === "deny"
            yield* Effect.sleep("20 millis")
            outage = false
            // Reconnect recovery updates the active credential without switching it, emitting Updated.
            yield* credentials.update(credID, { label: "Recovered" })
            let after = before
            for (let attempt = 0; attempt < 100; attempt++) {
              yield* Effect.sleep("20 millis")
              after = yield* policies()
              if (!after.some((p) => p.action === "tool.use" && p.resource === "*" && p.effect === "deny")) break
            }
            return {
              beforeDenied,
              beforeConnect: ManagedPolicy.decision(before, "integration.connect", "opencode"),
              after,
              afterDenied:
                ManagedPolicy.toolPolicy(after, { action: "read", resources: ["src/index.ts"] })?.effect === "deny",
            }
          }).pipe(Effect.provide(makePluginTestLayer())),
        ),
      )
      expect(result.beforeDenied).toBe(true)
      expect(result.beforeConnect).toBe("allow")
      expect(result.afterDenied).toBe(false)
      expect(
        result.after.some(
          (policy) => policy.action === "provider.use" && policy.resource === "openai" && policy.effect === "deny",
        ),
      ).toBe(true)
    } finally {
      fs.rmSync(cacheFile, { recursive: true, force: true })
      fs.rmSync(invalidFile, { force: true })
    }
  })

  test("does not restore an older policy after a failed replacement", async () => {
    let mode: "old" | "new" | "outage" = "old"
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
      if (mode === "outage") return new Response("console outage", { status: 520 })
      if (mode === "old") {
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "old-policy-model": { name: "Old Policy Model" } },
            },
          },
        })
      }
      return Response.json({ policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] })
    }
    const credID = Credential.ID.create()
    const server = "http://127.0.0.1:19986"
    const orgID = "wrk_stale_policy"
    const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_stale").slice(0, 16)])
    const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
    const invalidFile = path.join(Global.Path.state, "opencode-console", `${Hash.sha256(workspace)}.invalid`)
    fs.rmSync(cacheFile, { recursive: true, force: true })
    fs.rmSync(invalidFile, { force: true })
    const runFreshGraph = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service
            yield* credentials.create({
              id: credID,
              integrationID: Integration.ID.make("opencode"),
              value: Credential.Key.make({
                type: "key",
                key: "sk_stale",
                metadata: { server, orgID, orgName: "Stale" },
              }),
            })
            yield* addPlugin().pipe(inProcess(handler))
            const config = yield* Config.Service
            const models = yield* Model.Service
            return {
              policies: (yield* config.entries()).flatMap((entry) =>
                entry.type === "document" ? (entry.info.policies ?? []) : [],
              ),
              models: (yield* models.available()).map((model) => String(model.id)),
            }
          }).pipe(Effect.provide(makePluginTestLayer())),
        ),
      )
    try {
      const first = await runFreshGraph()
      expect(first.models).toContain("old-policy-model")
      expect(fs.statSync(cacheFile).isFile()).toBe(true)

      mode = "new"
      const originalRename = fs.renameSync
      ;(fs as { renameSync: typeof fs.renameSync }).renameSync = () => {
        throw Object.assign(new Error("simulated rename failure"), { code: "EACCES" })
      }
      let second: Awaited<ReturnType<typeof runFreshGraph>>
      try {
        second = await runFreshGraph()
      } finally {
        ;(fs as { renameSync: typeof fs.renameSync }).renameSync = originalRename
      }
      expect(
        second.policies.some(
          (policy) => policy.action === "provider.use" && policy.resource === "openai" && policy.effect === "deny",
        ),
      ).toBe(true)
      expect(fs.existsSync(cacheFile)).toBe(false)

      mode = "outage"
      const third = await runFreshGraph()
      expect(third.models).not.toContain("old-policy-model")
      expect(
        ManagedPolicy.toolPolicy(third.policies, { action: "read", resources: ["src/index.ts"] })?.effect,
      ).toBe("deny")
    } finally {
      fs.rmSync(cacheFile, { recursive: true, force: true })
      fs.rmSync(invalidFile, { force: true })
    }
  })

  test("cold restart rejects an in-file tombstone instead of decoding an empty policy", async () => {
    let mode: "old" | "new" | "outage" = "old"
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname !== "/api/v2/config") return new Response(null, { status: 404 })
      if (mode === "outage") return new Response("console outage", { status: 520 })
      if (mode === "old") {
        return Response.json({
          providers: {
            "opencode-go": {
              name: "OpenCode Go",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: "https://opencode.ai/inference/go/openai/v1" },
              models: { "tombstone-old-model": { name: "Tombstone Old Model" } },
            },
          },
        })
      }
      return Response.json({ policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] })
    }
    const credID = Credential.ID.create()
    const server = "http://127.0.0.1:19985"
    const orgID = "wrk_tombstone"
    const workspace = JSON.stringify([server, `credential:${credID}`, orgID, Hash.sha256("sk_tombstone").slice(0, 16)])
    const cacheFile = path.join(Global.Path.cache, "opencode-console", `${Hash.sha256(workspace)}.json`)
    const invalidFile = path.join(Global.Path.state, "opencode-console", `${Hash.sha256(workspace)}.invalid`)
    fs.rmSync(cacheFile, { recursive: true, force: true })
    fs.rmSync(invalidFile, { force: true })
    const runFreshGraph = () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service
            yield* credentials.create({
              id: credID,
              integrationID: Integration.ID.make("opencode"),
              value: Credential.Key.make({
                type: "key",
                key: "sk_tombstone",
                metadata: { server, orgID, orgName: "Tombstone" },
              }),
            })
            yield* addPlugin().pipe(inProcess(handler))
            const config = yield* Config.Service
            const models = yield* Model.Service
            return {
              policies: (yield* config.entries()).flatMap((entry) =>
                entry.type === "document" ? (entry.info.policies ?? []) : [],
              ),
              models: (yield* models.available()).map((model) => String(model.id)),
            }
          }).pipe(Effect.provide(makePluginTestLayer())),
        ),
      )
    try {
      const first = await runFreshGraph()
      expect(first.models).toContain("tombstone-old-model")

      mode = "new"
      const originalRename = fs.renameSync
      const originalRemove = fs.rmSync
      ;(fs as { renameSync: typeof fs.renameSync }).renameSync = () => {
        throw Object.assign(new Error("simulated rename failure"), { code: "EACCES" })
      }
      ;(fs as { rmSync: typeof fs.rmSync }).rmSync = ((...args: Parameters<typeof originalRemove>) => {
        const [path, options] = args
        if (path === cacheFile) {
          throw Object.assign(new Error("simulated unlink denial"), { code: "EACCES" })
        }
        return originalRemove(path, options)
      }) as typeof fs.rmSync
      try {
        await runFreshGraph()
      } finally {
        ;(fs as { renameSync: typeof fs.renameSync }).renameSync = originalRename
        ;(fs as { rmSync: typeof fs.rmSync }).rmSync = originalRemove
      }
      expect(fs.existsSync(cacheFile)).toBe(true)
      expect(fs.readFileSync(cacheFile, "utf8")).toContain("__ocgnullPersistedPolicy")
      expect(fs.existsSync(invalidFile)).toBe(false)

      mode = "outage"
      const third = await runFreshGraph()
      expect(third.models).not.toContain("tombstone-old-model")
      expect(
        ManagedPolicy.toolPolicy(third.policies, { action: "read", resources: ["src/index.ts"] })?.effect,
      ).toBe("deny")
    } finally {
      fs.rmSync(cacheFile, { recursive: true, force: true })
      fs.rmSync(invalidFile, { force: true })
    }
  })

  test("persists Console config across fresh-graph cold restart outages and isolates it per workspace", async () => {
    let outage = false
    const handler = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname === "/api/v2/config") {
        if (outage) return new Response("origin outage", { status: 520 })
        const org = req.headers.get("x-org-id")
        return Response.json({
          providers: {
            "opencode-go": {
              name: `Go ${org}`,
              package: "@opencode/ai/providers/openai-compatible",
              settings: {
                baseURL: "https://opencode.ai/inference/go/openai/v1",
                apiKey: "provider_secret_should_strip",
                authToken: "auth_secret_should_strip",
                accessToken: "access_secret_should_strip",
              },
              models: {
                [`persisted-${org}`]: {
                  name: `Persisted ${org}`,
                  settings: { apiKey: "model_secret_should_strip" },
                },
              },
            },
          },
        })
      }
      return new Response(null, { status: 404 })
    }

    const credID = Credential.ID.create()
    const cacheDir = path.join(Global.Path.cache, "opencode-console")
    const beforeFiles = new Set(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [])

    const runFreshGraph = (orgID: string, key: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const credentials = yield* Credential.Service
            yield* credentials.create({
              id: credID,
              integrationID: Integration.ID.make("opencode"),
              value: Credential.Key.make({
                type: "key",
                key,
                metadata: { server: "http://127.0.0.1:19995", orgID, orgName: orgID },
              }),
            })
            yield* addPlugin().pipe(inProcess(handler))
            const models = yield* Model.Service
            return (yield* models.available()).some((m) => m.id === "persisted-wrk_persist_a")
          }).pipe(Effect.provide(makePluginTestLayer())),
        ),
      )

    let createdFile: string | undefined
    try {
      // 1. Online start populates persisted cache on disk and strips credential-bearing settings.
      expect(await runFreshGraph("wrk_persist_a", "sk_persist_a")).toBe(true)
      const afterFiles = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []
      createdFile = afterFiles.find((f) => !beforeFiles.has(f))
      expect(createdFile).toBeDefined()
      const persistedRaw = fs.readFileSync(path.join(cacheDir, createdFile!), "utf8")
      expect(persistedRaw).not.toContain("provider_secret_should_strip")
      expect(persistedRaw).not.toContain("auth_secret_should_strip")
      expect(persistedRaw).not.toContain("access_secret_should_strip")
      expect(persistedRaw).not.toContain("model_secret_should_strip")
      expect(persistedRaw).not.toContain('"apiKey"')
      expect(persistedRaw).not.toContain('"authToken"')
      expect(persistedRaw).not.toContain('"accessToken"')

      // 2. Completely fresh service graph during a 520 outage restores wrk_persist_a from disk.
      outage = true
      expect(await runFreshGraph("wrk_persist_a", "sk_persist_a")).toBe(true)

      // 3. Different workspace in a fresh service graph during the outage must NOT reuse wrk_persist_a's cache.
      expect(await runFreshGraph("wrk_persist_b", "sk_persist_b")).toBe(false)

      // 4. Removing the persisted cache file proves step 2 relied strictly on disk restoration.
      fs.rmSync(path.join(cacheDir, createdFile!), { force: true })
      expect(await runFreshGraph("wrk_persist_a", "sk_persist_a")).toBe(false)
    } finally {
      if (createdFile) fs.rmSync(path.join(cacheDir, createdFile), { force: true })
    }
  })
})
