import fs from "node:fs"
import path from "node:path"
import { Cause, Clock, Duration, Effect, Equal, FiberHandle, Option, Random, Schema, Scope, Semaphore, Stream } from "effect"
import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHttpResponse } from "@opencode/plugin/effect/session"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { isLoopbackHost } from "@opencode/util/security/egress-firewall"
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
  HttpMethod,
} from "effect/http"
import { App } from "../../app.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { ConfigIntegration } from "../../config/integration.js"
import { ConfigProviderPlugin } from "../../config/plugin/provider.js"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { SkillFile } from "../../config/plugin/skill-file.js"
import { ConsoleAccess } from "../../console-access.js"
import { Credential } from "../../credential.js"
import { Flag } from "../../flag.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Integration } from "../../integration.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Model } from "../../model.js"
import { ModelsDev } from "../../models-dev.js"
import { Provider } from "../../provider.js"
import { AbsolutePath } from "../../schema.js"
import { SharedCache } from "../../shared-cache.js"
import { Skill } from "../../skill.js"
import { SkillDiscovery } from "../../skill/discovery.js"
import { ProviderRefresh } from "./refresh.js"

const defaultClientID = "opencode-cli"
const clientID = () => process.env.OCGNULL_OPENCODE_OAUTH_CLIENT_ID?.trim() || defaultClientID
const methodID = Integration.MethodID.make("device")
const pollInterval = Duration.minutes(5)
const pollJitter = Duration.minutes(1)
const Device = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri_complete: Schema.String,
  expires_in: Schema.Number,
  interval: Schema.Number,
})
const Token = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  org_id: Schema.optional(Schema.NullOr(Schema.String)),
})
const TokenPending = Schema.Struct({ error: Schema.String })
const DeviceToken = Schema.Union([Token, TokenPending])
const User = Schema.Struct({ id: Schema.String, email: Schema.String })
const Org = Schema.Struct({ id: Schema.String, name: Schema.String })
// Console's 403 when the organization enforces SSO and the user's SSO proof is missing or expired.
const SsoRequired = Schema.Struct({
  _tag: Schema.Literal("SsoRequired"),
  orgId: Schema.String,
  connectionId: Schema.String,
})
const InvalidGrant = Schema.Struct({ error: Schema.Literal("invalid_grant") })
// Console's 401 when the session behind the access token was revoked or expired.
const Unauthorized = Schema.Struct({ _tag: Schema.Literal("Unauthorized") })
// The workspace's instructions arrive whole, its skills as versions whose files download separately.
const ConsoleInstructions = Schema.Struct({
  instructions: Schema.Array(Schema.Struct({ id: Schema.String, content: Schema.String })),
})
/** The `GET /api/v2/config` response header Console sends while the caller has workspace instructions and skills. */
const listsHeader = "x-opencode-instructions-skills"
const ConsoleSkills = Schema.Struct({
  skills: Schema.Array(Schema.Struct({ slug: Schema.String, version: Schema.String })),
})
const SkillBundle = Schema.Struct({
  slug: Schema.String,
  version: Schema.optional(Schema.String),
  files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
})
const LiveModelsResponse = Schema.Struct({
  data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
})
type DiscoveredCatalog = Readonly<Record<string, ModelsDev.Snapshot>>
type ConsoleSkill = { readonly slug: string; readonly skill: Skill.Info; readonly files: Record<string, string> }
type ConsoleConfig = NonNullable<Effect.Success<ReturnType<typeof fetchConfig>>> & {
  readonly instructions: (typeof ConsoleInstructions.Type)["instructions"]
  readonly skills: (typeof ConsoleSkills.Type)["skills"]
}
// Each Location has its own snapshot, but explicit sign-out is shared for that workspace.
type WorkspaceAuth = {
  readonly signedOut: boolean
  readonly revokedToken?: string
  readonly recoveredTokens?: readonly string[]
}
type ConsoleCacheResult =
  | { readonly remote: Effect.Success<ReturnType<typeof fetchConfig>>; readonly auth: WorkspaceAuth | undefined }
  | { readonly failed: unknown; readonly auth: WorkspaceAuth | undefined }
const workspaceAuth = new WeakMap<SharedCache.Interface, Map<string, WorkspaceAuth>>()
const pendingSignoutCleanup = new WeakSet<WorkspaceAuth>()
const workspaceAuthTokens = new WeakMap<WorkspaceAuth, number>()
let nextWorkspaceAuthToken = 0
const workspaceAuthToken = (value: WorkspaceAuth | undefined) => {
  if (!value) return "0"
  let token = workspaceAuthTokens.get(value)
  if (token === undefined) {
    token = ++nextWorkspaceAuthToken
    workspaceAuthTokens.set(value, token)
  }
  return String(token)
}
const staleConsoleConfig = Symbol("stale Console config")
type PublishOutcome = "published" | "stale" | "retry"
const ConsoleEvent = {
  SignedOut: Bus.ephemeral({ type: "opencode.console.signed-out", schema: { workspace: Schema.String } }),
}
// Scope of missing-Console-policy lockdown: a Console document can carry policies for every managed action
// below (providers, tools, MCP, skills, plugins, web search, integrations, remote pairing, saved approvals),
// so all of them are potentially Console-authorized and are withheld until a policy is established. Only
// operations outside those managed actions, plus an explicit OpenCode reconnect (still subject to real
// managed connect denials), remain available; a persisted policy or successful Console fetch lifts lockdown.
const consolePolicyUnavailableActions: readonly ConfigPolicy.Action[] = [
  "provider.use",
  "tool.use",
  "experimental.tool.auto",
  "experimental.permission.save",
  "experimental.server.pair",
  "integration.connect",
  "integration.use",
  "mcp.use",
  "skill.use",
  "plugin.use",
  "websearch.use",
]
const consolePolicyUnavailable: ConfigPolicy.Info[] = [
  ...consolePolicyUnavailableActions
    .filter((action) => action !== "integration.connect")
    .map((action): ConfigPolicy.Info => ({ action, resource: "*", effect: "deny" })),
  // Keep every other integration blocked, but allow a user-triggered reconnect to the Console so it can
  // establish the workspace policy again. A real managed deny still outranks this document.
  { action: "integration.connect", resource: "*", effect: "deny" },
  { action: "integration.connect", resource: "opencode", effect: "allow" },
]

const signedOutMessage = "Reconnect OpenCode Console to continue"
const ssoMessage = (organization: string | undefined) =>
  `Sign in with SSO again to use ${organization ?? "your OpenCode Console organization"}`

class SsoRequiredError extends Schema.TaggedError<SsoRequiredError>()("OpencodeConsole.SsoRequired", {
  organization: Schema.optional(Schema.String),
  url: Schema.String,
}) {
  override get message() {
    return `${ssoMessage(this.organization)}.`
  }
}

// The Console session or refresh token was revoked or expired; only a new device login recovers.
class SignedOutError extends Schema.TaggedError<SignedOutError>()("OpencodeConsole.SignedOut", {}) {
  override get message() {
    return `${signedOutMessage}.`
  }
}

function oauth(http: HttpClient.HttpClient) {
  return {
    integrationID: Integration.ID.make("opencode"),
    method: {
      id: methodID,
      type: "oauth",
      label: "OpenCode account",
      form: [
        {
          key: "server",
          type: "string",
          format: "uri",
          hidden: true,
          default: ConsoleAccess.defaultServer,
        },
      ],
    },
    authorize: (answer) =>
      Effect.gen(function* () {
        const server = yield* ConsoleAccess.normalizeServer(answer.server ?? ConsoleAccess.defaultServer)
        const activeClientID = clientID()
        const device = yield* post(
          http,
          `${server}/auth/device/code`,
          { client_id: activeClientID, supports_org_scope: true },
          Device,
        )
        const serverUrl = new URL(server)
        const verification = yield* redirectTarget(
          HttpClientRequest.get(`${server}/`),
          device.verification_uri_complete,
          {
            allowedOrigins: new Set(consoleOrigins(server)),
            allowLoopback: serverUrl.protocol === "http:" && isLoopbackHost(serverUrl.hostname),
          },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Error(`Invalid device verification URL: ${cause instanceof Error ? cause.message : String(cause)}`),
          ),
        )
        const now = yield* Clock.currentTimeMillis
        const expiresAt = now + Math.max(0, device.expires_in) * 1000
        return {
          mode: "auto" as const,
          url: verification.href,
          instructions: `Enter code: ${device.user_code}`,
          expiresAt,
          callback: poll(http, server, device.device_code, activeClientID, Duration.seconds(device.interval), expiresAt),
        }
      }),
    refresh: (credential) =>
      Effect.gen(function* () {
        const server = yield* ConsoleAccess.validatedServer(credential)
        const response = yield* send(http, `${server}/auth/device/token`, {
          grant_type: "refresh_token",
          refresh_token: credential.refresh,
          client_id: clientID(),
        })
        if (response.status === 400) {
          const body = yield* HttpClientResponse.schemaBodyJson(InvalidGrant)(response).pipe(Effect.option)
          if (Option.isSome(body)) return yield* new SignedOutError()
        }
        const token = yield* HttpClientResponse.filterStatusOk(response).pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Token)),
        )
        // Persist rotated tokens without depending on discovery requests.
        // Credential.Service.refresh persists the updated row and broadcasts global Credential.Event.Updated,
        // which reloads every active Location whose workspace identity changed.
        const nextMetadata =
          token.org_id == null
            ? credential.metadata
            : (() => {
                const metadata = credential.metadata
                const base =
                  metadata !== undefined && metadata.orgID !== token.org_id
                    ? Object.fromEntries(
                        Object.entries(metadata).filter(
                          ([key]) => key !== "consoleSignedOut" && key !== "consoleSignedOutWorkspace",
                        ),
                      )
                    : metadata
                return {
                  ...base,
                  orgID: token.org_id,
                  orgName:
                    credential.metadata?.orgID === token.org_id && typeof credential.metadata.orgName === "string"
                      ? credential.metadata.orgName
                      : token.org_id,
                }
              })()
        return {
          ...credential,
          access: token.access_token,
          refresh: token.refresh_token,
          expires: Date.now() + token.expires_in * 1000,
          metadata: nextMetadata,
        }
      }),
    label: (credential) => (typeof credential.metadata?.orgName === "string" ? credential.metadata.orgName : undefined),
  } satisfies IntegrationOAuthMethodRegistration
}

/**
 * Authenticated OpenCode account & subscription provider plugin for ocgnull.
 *
 * Security & privacy invariants:
 * - Zero unauthenticated free-tier activation (`apiKey: "public"` is never set).
 * - Zero network requests or timers when no OpenCode connection is configured.
 * - Periodic background config polling is disabled unless OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH=1.
 * - Remote workspace instructions/skills are disabled unless OCGNULL_ALLOW_REMOTE_CONFIG_URLS=1.
 * - Background event watches, cloud artifact uploads, and hosted Console websearch remain disabled.
 */
export const OpencodePlugin = define<
  | HttpClient.HttpClient
  | Bus.Service
  | Config.Service
  | Credential.Service
  | InstructionDiscovery.Service
  | SharedCache.Service
  | Skill.Service
  | Scope.Scope
>({
  id: "opencode.provider.opencode",
  effect: Effect.fn(function* (ctx) {
    const client = yield* HttpClient.HttpClient
    const http = HttpClient.mapRequest(client, HttpClientRequest.setHeader("User-Agent", App.useragent(ctx.app)))
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const credentials = yield* Credential.Service
    const flags = yield* Effect.serviceOption(Flag.Service)
    const discovery = yield* InstructionDiscovery.Service
    const skills = yield* Skill.Service
    const cache = yield* SharedCache.Service
    const auth = workspaceAuth.get(cache) ?? new Map<string, WorkspaceAuth>()
    workspaceAuth.set(cache, auth)
    const warnClearFailure = (outcome: PersistOutcome) =>
      !outcome.persisted && !outcome.staleInvalidated
        ? Effect.logWarning(
            "failed to clear persisted OpenCode Console policy; offline restarts cannot enforce workspace restrictions until Console is reachable",
            { operation: outcome.operation, ...(outcome.code ? { code: outcome.code } : {}) },
          )
        : Effect.void
    // Clear the stored revocation token only when it is still the exact revocation this loader observed.
    const clearStoredConsoleSignedOut = (workspace: string, connection: ActiveConnection, tokens: readonly string[]) =>
      Effect.gen(function* () {
        if (!connection || connection.type !== "credential" || tokens.length === 0) return true
        const stored = yield* credentials.get(connection.id)
        if (!stored || stored.value.type === "external") return true
        if (workspaceKey(connection, stored.value) !== workspace) return false
        const storedToken = stored.value.metadata?.consoleSignedOut
        const storedWorkspace = stored.value.metadata?.consoleSignedOutWorkspace
        if (typeof storedToken !== "string") return true
        if (!tokens.includes(storedToken)) return false
        if (storedWorkspace !== undefined && storedWorkspace !== workspace) return false
        const ifEquals =
          storedWorkspace === undefined
            ? { consoleSignedOut: storedToken }
            : { consoleSignedOut: storedToken, consoleSignedOutWorkspace: workspace }
        return yield* credentials
          .patchMetadata(stored.id, {
            remove: ["consoleSignedOut", "consoleSignedOutWorkspace"],
            ifEquals,
          })
          .pipe(
            Effect.catchCause(() =>
              Effect.logWarning("failed to clear durable OpenCode Console revocation", {
                operation: "credential.patchMetadata",
              }).pipe(Effect.as(false)),
            ),
          )
      })
    const storedCredentialForWorkspace = (workspace: string, connection: ActiveConnection) =>
      Effect.gen(function* () {
        if (!connection || connection.type !== "credential") return undefined
        const stored = yield* credentials.get(Credential.ID.make(connection.id))
        if (!stored || stored.value.type === "external") return undefined
        if (workspaceKey(connection, stored.value) !== workspace) return undefined
        return stored
      })
    const stalePolicyMarker = (value: unknown) =>
      (typeof value === "string" && value.length > 0) || value === 1 || value === true
    const isStoredPolicyStale = (workspace: string, connection: ActiveConnection) =>
      storedCredentialForWorkspace(workspace, connection).pipe(
        Effect.map((stored) => stalePolicyMarker(stored?.value.metadata?.consolePolicyStale)),
        Effect.catchCause(() => Effect.succeed(true)),
      )
    const setStoredPolicyStale = (workspace: string, connection: ActiveConnection) =>
      Effect.gen(function* () {
        const stored = yield* storedCredentialForWorkspace(workspace, connection)
        if (!stored) return
        yield* credentials.patchMetadata(stored.id, {
          set: {
            consolePolicyStale: "stale",
            consolePolicyStaleToken: globalThis.crypto.randomUUID(),
          },
          }).pipe(
            Effect.catchCause(() =>
              Effect.logWarning("failed to record durable stale OpenCode Console policy state", {
                operation: "credential.patchMetadata",
              }).pipe(Effect.asVoid),
            ),
          )
      })
    const clearStoredPolicyStale = (observed: Credential.Info | undefined) =>
      Effect.gen(function* () {
        if (!observed) return
        const marker = observed.value.metadata?.consolePolicyStale
        if (!stalePolicyMarker(marker)) return
        const staleToken = observed.value.metadata?.consolePolicyStaleToken
        const server = observed.value.metadata?.server
        const orgID = observed.value.metadata?.orgID
        const generation = typeof staleToken === "string" && staleToken.length > 0 ? staleToken : undefined
        const ifEquals: Record<string, unknown> = {
          server: typeof server === "string" ? server : undefined,
          orgID: typeof orgID === "string" ? orgID : undefined,
        }
        if (generation !== undefined) ifEquals.consolePolicyStaleToken = generation
        else {
          ifEquals.consolePolicyStale = marker
          ifEquals.consolePolicyStaleToken = undefined
        }
        yield* credentials
          .patchMetadata(observed.id, {
            remove: ["consolePolicyStale", "consolePolicyStaleToken"],
            ifEquals,
          })
          .pipe(
            Effect.catchCause(() =>
              Effect.logWarning("failed to clear durable stale OpenCode Console policy state", {
                operation: "credential.patchMetadata",
              }).pipe(Effect.asVoid),
            ),
          )
      })
    const markSignedOut = Effect.fnUntraced(function* (workspace: string, previous: WorkspaceAuth | undefined) {
      if (auth.get(workspace) !== previous || previous?.signedOut) return
      const revokedToken = globalThis.crypto.randomUUID()
      const recoveredTokens = previous?.recoveredTokens
      auth.set(workspace, {
        signedOut: true,
        revokedToken,
        ...(recoveredTokens?.length ? { recoveredTokens } : {}),
      })
      // Keep the revocation independently of the policy cache with an atomic metadata-only SQL patch so a
      // concurrent OAuth refresh's rotated tokens or organization metadata can never be overwritten.
      const active = yield* ctx.integration.connection.active("opencode")
      if (active?.type === "credential") {
        const stored = yield* credentials.get(active.id)
        if (stored && stored.value.type !== "external" && workspaceKey(active, stored.value) === workspace) {
          yield* credentials
            .patchMetadata(stored.id, {
              set: { consoleSignedOut: revokedToken, consoleSignedOutWorkspace: workspace },
            })
            .pipe(
              Effect.catchCause(() =>
                Effect.logWarning("failed to persist durable OpenCode Console revocation", {
                  operation: "credential.patchMetadata",
                }).pipe(Effect.as(false)),
              ),
            )
        }
      }
      persistSignedOut(workspace)
      yield* warnClearFailure(clearPersistedRemote(workspace))
      yield* cache.evict(`opencode-console:${workspace}`)
      yield* bus.publish(ConsoleEvent.SignedOut, { workspace }, { global: true })
    })
    const scope = yield* Scope.Scope
    const loading = Semaphore.makeUnsafe(1)
    type ActiveConnection = Effect.Success<ReturnType<typeof ctx.integration.connection.active>>
    type DirectGoCatalog = { readonly connection: NonNullable<ActiveConnection>; readonly snapshot: ModelsDev.Snapshot }
    let snapshot: {
      // The Console's regular OpenCode config, merged as an integration config layer.
      remote: ConsoleConfig | undefined
      connection: ActiveConnection
      organization: string | undefined
      workspace: string | undefined
      auth?: WorkspaceAuth
      // Live v2 model definitions fetched from authenticated opencode.ai/inference/{go/,}openai/v1/models
      // so newly released OpenCode & OpenCode Go models appear without querying models.dev.
      catalog: DiscoveredCatalog
      // Connection that supplied each catalog provider's definitions, so switches hide stale endpoints immediately.
      catalogSources?: Readonly<Record<string, ActiveConnection>>
      directGoConnection?: ActiveConnection
      // Connected Console workspace whose policy could not be established on startup; applies fail-closed policies.
      policyUnavailable?: boolean
    } = { remote: undefined, connection: undefined, organization: undefined, workspace: undefined, catalog: {} }
    let instructions: InstructionDiscovery.File[] = []
    // Tagged with the account and workspace they were downloaded for, so a switch hides them right away.
    let consoleSkills: { owner: string; items: ConsoleSkill[] } = { owner: "", items: [] }
    let skillRetry: { readonly owner: string; readonly slugs: ReadonlySet<string> } | undefined
    // Set between publishing a snapshot and finishing every dependent reload. A fiber interrupted after snapshot
    // assignment leaves this set so the next equal refresh retries adoption instead of skipping it.
    let adoptionPending = false
    let directGoInspected = false
    let directGoConnectionInspected: ActiveConnection = undefined
    const owner = (from: typeof snapshot) => from.workspace ?? ""
    // A newer config's skill download replaces one still in flight.
    const skillDownload = yield* FiberHandle.make<void, never>()
    // Status last reported, scoped to its connection key so switching connections never leaks a prior SSO error.
    let reported: { readonly key: string; readonly status: IntegrationConnection.Status } | undefined
    // When the last Go-active refusal forced a config refresh; later refusals inside the window reuse its answer.
    let goActiveCheck: number | undefined
    let explainers: Effect.Success<ReturnType<typeof ctx.session.hook>>[] = []
    // Deferred refresh triggered when a workspace identity changes (e.g. OAuth rotation into a new org
    // or a credential switch during an in-flight Config reload).
    const orgRefresh = yield* FiberHandle.make<void, never>()
    const integrationRetry = yield* FiberHandle.make<void, never>()
    let integrationRetryAttempt = 0
    let scheduleWorkspaceRefresh: (force?: boolean) => Effect.Effect<void> = () => Effect.void
    let scheduleIntegrationRetry: () => Effect.Effect<void> = () => Effect.void

    // Reads the stored workspace identity (server, connection key, orgID) without triggering OAuth token refresh.
    const storedWorkspace = Effect.fnUntraced(function* (connection: ActiveConnection) {
      if (!connection) return undefined
      if (connection.type === "credential") {
        const stored = yield* credentials.get(connection.id)
        if (!stored || stored.value.type === "external") return undefined
        const workspace = workspaceKey(connection, stored.value)
        const token = stored.value.metadata?.consoleSignedOut
        const tokenWorkspace = stored.value.metadata?.consoleSignedOutWorkspace
        // Token-only records from before workspace binding upgrade are legacy revocations for this
        // credential; an explicit different workspace binding is ignored.
        const revoked =
          typeof token === "string" && (tokenWorkspace === undefined || tokenWorkspace === workspace)
        return {
          workspace,
          organization: organizationName(stored.value),
          revoked,
          revokedToken: revoked ? token : undefined,
        }
      }
      const envKey = process.env[connection.name]
      if (!envKey) return undefined
      const envCred = Credential.Key.make({ type: "key", key: envKey })
      return {
        workspace: workspaceKey(connection, envCred),
        organization: undefined,
        revoked: false,
        revokedToken: undefined,
      }
    })

    const matchesActive = Effect.fnUntraced(function* (next: typeof snapshot) {
      const currentActive = yield* ctx.integration.connection.active("opencode")
      if (IntegrationConnection.key(currentActive) !== IntegrationConnection.key(next.connection)) return false
      if (!currentActive) {
        if (next.workspace !== undefined) return false
      } else {
        const current = yield* storedWorkspace(currentActive)
        if (current?.workspace !== next.workspace) return false
      }
      if (next.directGoConnection) {
        const currentGo = yield* ctx.integration.connection.active("opencode-go")
        if (IntegrationConnection.key(currentGo) !== IntegrationConnection.key(next.directGoConnection)) return false
      }
      return true
    })

    const loadDirectGoCatalog = Effect.fnUntraced(function* (
      maxAge: Duration.Input,
      force: boolean,
    ): Effect.fn.Return<DirectGoCatalog | undefined> {
      const goConnection = yield* ctx.integration.connection.active("opencode-go")
      directGoInspected = true
      directGoConnectionInspected = goConnection
      if (!goConnection) return undefined
      const goCredential = yield* ctx.integration.connection
        .resolve(goConnection)
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!goCredential || goCredential.type === "external") return undefined
      const secret = goCredential.type === "oauth" ? goCredential.access : goCredential.key
      const origin = inferenceOrigin(ConsoleAccess.server(goCredential))
      if (!origin) return undefined
      const snapshot = yield* cache
        .get({
          key: `opencode-models:opencode-go:direct:${origin}:${SharedCache.fingerprint(secret)}`,
          interval: maxAge,
          force,
          load: fetchLiveModels(http, origin, "opencode-go", goCredential),
        })
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!snapshot) return undefined
      return { connection: goConnection, snapshot }
    })
    const directGoFields = (directGo: DirectGoCatalog | undefined) => ({
      catalog: (directGo ? { "opencode-go": directGo.snapshot } : {}) as DiscoveredCatalog,
      catalogSources: (directGo ? { "opencode-go": directGo.connection } : {}) as Readonly<
        Record<string, ActiveConnection>
      >,
      directGoConnection: directGo?.connection,
    })

    // Every project signed in to the same workspace shares one fetch, reused while it is younger than `maxAge`.
    const load = Effect.fn("OpencodePlugin.load")(function* (maxAge: Duration.Input = pollInterval, force = false) {
      const connection = yield* ctx.integration.connection.active("opencode")
      if (!connection) {
        if (snapshot.workspace) yield* warnClearFailure(clearPersistedRemote(snapshot.workspace))
        reported = undefined
        const directGo = yield* loadDirectGoCatalog(maxAge, force)
        return {
          remote: undefined,
          connection,
          organization: undefined,
          workspace: undefined,
          ...directGoFields(directGo),
        }
      }
      const connKey = IntegrationConnection.key(connection) ?? ""
      const status = (status: IntegrationConnection.Status | undefined) => {
        reported = status ? { key: connKey, status } : undefined
        return ctx.integration.connection.status({ integrationID: "opencode", connection, status })
      }
      const allowRemoteLists = process.env.OCGNULL_ALLOW_REMOTE_CONFIG_URLS === "1"
      // Determine stored workspace identity before token refresh so a transient refresh transport error
      // still preserves same-workspace policies (never falling back to connection-only matching).
      const preResolved = yield* storedWorkspace(connection)
      if (preResolved?.revoked) {
        const current = auth.get(preResolved.workspace)
        if (
          preResolved.revokedToken !== undefined &&
          current?.recoveredTokens?.includes(preResolved.revokedToken) === true
        ) {
          // This shared Cache already recovered the observed revocation; do not re-seed from a stale read.
        } else if (!current?.signedOut) {
          auth.set(preResolved.workspace, { signedOut: true, revokedToken: preResolved.revokedToken })
        } else if (current.revokedToken === undefined && preResolved.revokedToken !== undefined) {
          auth.set(preResolved.workspace, { ...current, revokedToken: preResolved.revokedToken })
        }
      }
      const authAtCredentialResolution = preResolved ? auth.get(preResolved.workspace) : undefined
      let startupClearFailure: PersistOutcome | undefined
      let resolvedWorkspace: string | undefined = preResolved?.workspace
      let resolvedOrg: string | undefined = preResolved?.organization
      const loaded = yield* ctx.integration.connection.resolve(connection).pipe(
        Effect.flatMap((credential): Effect.Effect<typeof snapshot, unknown> => {
          if (!credential || credential.type === "external")
            return loadDirectGoCatalog(maxAge, force).pipe(
              Effect.map((directGo) => ({
                remote: undefined,
                connection,
                organization: undefined,
                workspace: undefined,
                ...directGoFields(directGo),
              })),
            )
          const workspace = workspaceKey(connection, credential)
          resolvedWorkspace = workspace
          resolvedOrg = organizationName(credential)
          let configAuth = auth.get(workspace)
          const durableRevoked = preResolved?.revoked === true && preResolved.workspace === workspace
          if (!configAuth && (isPersistedSignedOut(workspace) || durableRevoked)) {
            configAuth = {
              signedOut: true,
              ...(durableRevoked && preResolved?.revokedToken ? { revokedToken: preResolved.revokedToken } : {}),
            }
            auth.set(workspace, configAuth)
            const cleared = clearPersistedRemote(workspace)
            if (!cleared.persisted && !cleared.staleInvalidated) startupClearFailure = cleared
          }
          // Each list has its own cache entry, so a failing or malformed one keeps its last copy, or none, and never
          // holds back the config and its policies. `SharedCache` already logs the failure.
          const list = <A>(name: string, load: Effect.Effect<ReadonlyArray<A>, unknown>) =>
            cache
              .get({
                key: `opencode-console-${name}:${workspace}:${workspaceAuthToken(configAuth)}`,
                interval: maxAge,
                load,
              })
              .pipe(Effect.orElseSucceed((): ReadonlyArray<A> => []))
          return cache
            .get({
              key: `opencode-console:${workspace}`,
              interval: maxAge,
              force,
              // A sign-in error is Console's answer for this sign-in, so it is shared like a config rather than
              // replaced by the last config, as a network failure is.
              load: Effect.suspend(() => {
                const atStart = auth.get(workspace)
                return fetchConfig(http, credential).pipe(
                  Effect.flatMap((remote) =>
                    Effect.gen(function* () {
                      // A request started before a sign-out cannot republish its result.
                      if (auth.get(workspace) !== atStart) return { failed: staleConsoleConfig }
                      // Only an authenticated config response recovers a sign-out; a 404 (undefined) does not.
                      if (atStart?.signedOut && remote !== undefined) {
                        const recoveredToken = atStart.revokedToken
                        const priorRecovered = atStart.recoveredTokens ?? []
                        const recoveredTokens =
                          recoveredToken !== undefined && !priorRecovered.includes(recoveredToken)
                            ? [...priorRecovered, recoveredToken]
                            : priorRecovered
                        const recoveredAuth: WorkspaceAuth = {
                          signedOut: false,
                          ...(recoveredTokens.length ? { recoveredTokens } : {}),
                        }
                        auth.set(workspace, recoveredAuth)
                        // Keep durable revocation markers until replacement persistence succeeds.
                        pendingSignoutCleanup.add(recoveredAuth)
                        return { remote, auth: recoveredAuth }
                      }
                      return { remote, auth: auth.get(workspace) }
                    }),
                  ),
                  Effect.catch((cause): Effect.Effect<ConsoleCacheResult, unknown> => {
                    if (auth.get(workspace) !== atStart) return Effect.fail(staleConsoleConfig)
                    if (isSignedOutCause(cause))
                      return markSignedOut(workspace, atStart).pipe(
                        Effect.map(() => ({ failed: cause, auth: auth.get(workspace) })),
                      )
                    return connectionStatus(cause)
                      ? Effect.succeed({ failed: cause, auth: atStart })
                      : Effect.fail(cause)
                  }),
                )
              }),
            })
            .pipe(
              Effect.flatMap((result) => {
                if (auth.get(workspace) !== result.auth) return Effect.fail(staleConsoleConfig)
                if ("failed" in result) return Effect.fail(result.failed)
                if (result.auth?.signedOut) return Effect.fail(staleConsoleConfig)
                configAuth = result.auth
                return Effect.succeed(result.remote)
              }),
              Effect.flatMap((remote) =>
                Effect.gen(function* () {
                  const observedPolicyState = yield* storedCredentialForWorkspace(workspace, connection)
                  // Re-check the authorization generation synchronously at the disk write itself so a sign-out
                  // cannot delete the cache and then let a waiter that passed an earlier check restore it.
                  const outcome = yield* Effect.sync(() => {
                    if (auth.get(workspace) !== configAuth) return undefined
                    return remote ? persistRemote(workspace, remote) : clearPersistedRemote(workspace)
                  })
                  if (outcome === undefined) return yield* Effect.fail(staleConsoleConfig)
                  if (!outcome.persisted) {
                    const warning = Effect.logWarning(
                      outcome.operation === "persistRemote"
                        ? "failed to persist OpenCode Console policy; offline restarts cannot enforce workspace restrictions until Console is reachable"
                        : "failed to clear persisted OpenCode Console policy; offline restarts cannot enforce workspace restrictions until Console is reachable",
                      { operation: outcome.operation, ...(outcome.code ? { code: outcome.code } : {}) },
                    )
                    const invalidation = outcome.staleInvalidated
                      ? Effect.void
                      : Effect.logWarning(
                          "failed to invalidate stale OpenCode Console policy after persistence failure",
                          { operation: "invalidatePersistedRemote" },
                        )
                    const staleState = outcome.staleInvalidated
                      ? clearStoredPolicyStale(observedPolicyState)
                      : setStoredPolicyStale(workspace, connection)
                    yield* warning.pipe(Effect.andThen(invalidation), Effect.andThen(staleState))
                    return remote
                  }
                  yield* clearStoredPolicyStale(observedPolicyState)
                  if (
                    configAuth?.signedOut === false &&
                    auth.get(workspace) === configAuth &&
                    pendingSignoutCleanup.has(configAuth)
                  ) {
                    const tokens = configAuth.recoveredTokens ?? []
                    const cleared =
                      tokens.length === 0 ? true : yield* clearStoredConsoleSignedOut(workspace, connection, tokens)
                    if (cleared && clearPersistedSignedOut(workspace)) {
                      pendingSignoutCleanup.delete(configAuth)
                    }
                  }
                  return remote
                }),
              ),
              Effect.flatMap((remote) =>
                remote?.lists && allowRemoteLists
                  ? Effect.all(
                      {
                        instructions: list(
                          "instructions",
                          fetchList(http, credential, "/api/v2/instructions", ConsoleInstructions).pipe(
                            Effect.map((body) => body?.instructions ?? []),
                          ),
                        ),
                        skills: list(
                          "skills",
                          fetchList(http, credential, "/api/v2/skills", ConsoleSkills).pipe(
                            Effect.map((body) => body?.skills ?? []),
                          ),
                        ),
                      },
                      { concurrency: 2 },
                    ).pipe(Effect.map((lists): ConsoleConfig => ({ ...remote, ...lists })))
                  : Effect.succeed(remote && { ...remote, instructions: [], skills: [] }),
              ),
              Effect.flatMap((remote) =>
                Effect.gen(function* () {
                  const catalog: Record<string, ModelsDev.Snapshot> = {}
                  const catalogSources: Record<string, ActiveConnection> = {}
                  let directGoConnection: ActiveConnection
                  const origin = inferenceOrigin(ConsoleAccess.server(credential))
                  const targets = origin
                    ? (["opencode-go", "opencode"] as const).filter((id) => Boolean(remote?.providers?.[id]))
                    : []
                  if (origin && targets.length > 0) {
                    const loaded = yield* Effect.forEach(
                      targets,
                      (providerID) =>
                        cache
                          .get({
                            key: `opencode-models:${providerID}:${workspace}:${workspaceAuthToken(configAuth)}`,
                            interval: maxAge,
                            force,
                            load: fetchLiveModels(http, origin, providerID, credential),
                          })
                          .pipe(
                            Effect.orElseSucceed(() => undefined),
                            Effect.map((snap) => [providerID, snap] as const),
                          ),
                      { concurrency: 2 },
                    )
                    for (const [providerID, snap] of loaded) {
                      if (snap) {
                        catalog[providerID] = snap
                        catalogSources[providerID] = connection
                      }
                    }
                  }
                  if (!catalog["opencode-go"] && !remote?.providers?.["opencode-go"]) {
                    const directGo = yield* loadDirectGoCatalog(maxAge, force)
                    if (directGo) {
                      catalog["opencode-go"] = directGo.snapshot
                      catalogSources["opencode-go"] = directGo.connection
                      directGoConnection = directGo.connection
                    }
                  }
                  if (auth.get(workspace) !== configAuth) return yield* Effect.fail(staleConsoleConfig)
                  return {
                    remote,
                    auth: configAuth,
                    connection,
                    organization: organizationName(credential),
                    workspace,
                    catalog,
                    catalogSources,
                    directGoConnection,
                  }
                }),
              ),
            )
        }),
        Effect.tap(() => status(undefined)),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            // Only well-formed Console errors change the connection status; anything else may be transient.
            const explicitSignOut = isSignedOutCause(cause)
            // OAuth refresh can fail before the Console config loader runs. Config HTTP sign-out is
            // recorded once by the loader itself, not by each of its shared-cache callers.
            if (explicitSignOut && cause instanceof Integration.AuthorizationError && resolvedWorkspace)
              yield* markSignedOut(resolvedWorkspace, authAtCredentialResolution)
            const currentAuth = resolvedWorkspace ? auth.get(resolvedWorkspace) : undefined
            const workspaceSignedOut = currentAuth?.signedOut === true
            if (!workspaceSignedOut && (explicitSignOut || cause === staleConsoleConfig)) return snapshot
            const next = workspaceSignedOut ? connectionStatus(new SignedOutError()) : connectionStatus(cause)
            if (next) yield* status(next)
            yield* Effect.logWarning("failed to load OpenCode provider config", { cause })
            // Never reuse cached/snapshot Console config or policies after an explicit sign-out (including
            // `invalid_grant` refresh errors wrapped in `Integration.AuthorizationError`).
            if (workspaceSignedOut) {
              const directGo = yield* loadDirectGoCatalog(maxAge, force)
              return {
                remote: undefined,
                connection,
                organization: undefined,
                workspace: resolvedWorkspace,
                auth: currentAuth,
                ...directGoFields(directGo),
              }
            }
            // A load that fails for the exact same workspace keeps its last config (in memory, in SharedCache,
            // or persisted across restarts) so a transient outage cannot silently drop organization policies.
            // Never reuse a different workspace's Console document after an account or org switch.
            const sameWorkspace =
              IntegrationConnection.key(connection) === IntegrationConnection.key(snapshot.connection) &&
              resolvedWorkspace !== undefined &&
              resolvedWorkspace === snapshot.workspace &&
              currentAuth === snapshot.auth
            if (sameWorkspace && !snapshot.policyUnavailable) {
              const catalog = { ...snapshot.catalog }
              const catalogSources = { ...(snapshot.catalogSources ?? {}) }
              let directGoConnection = snapshot.directGoConnection
              if (snapshot.remote?.providers?.["opencode-go"]) {
                // The Console document owns the opencode-go provider; never merge a direct Go catalog into it.
                if (directGoConnection) {
                  delete catalog["opencode-go"]
                  delete catalogSources["opencode-go"]
                  directGoConnection = undefined
                }
              } else {
                const directGo = yield* loadDirectGoCatalog(maxAge, force)
                if (directGo) {
                  catalog["opencode-go"] = directGo.snapshot
                  catalogSources["opencode-go"] = directGo.connection
                  directGoConnection = directGo.connection
                } else {
                  delete catalog["opencode-go"]
                  delete catalogSources["opencode-go"]
                  directGoConnection = undefined
                }
              }
              return {
                remote: snapshot.remote,
                connection,
                organization: snapshot.organization,
                workspace: snapshot.workspace,
                auth: snapshot.auth,
                catalog,
                catalogSources,
                directGoConnection,
              }
            }
            if (resolvedWorkspace) {
              const policyStale = yield* isStoredPolicyStale(resolvedWorkspace, connection)
              // First check SharedCache for the exact stored workspace (covers transient OAuth refresh failures
              // in a fresh location graph even when disk persistence is unavailable), then fall back to disk.
              // If persistence failed and stale invalidation also failed, do not resurrect the old document.
              const cached = yield* cache.peek<
                { readonly remote: (ConfigIntegration.Remote & { readonly lists: boolean }) | undefined; readonly auth?: WorkspaceAuth } | { readonly failed: unknown }
              >(`opencode-console:${resolvedWorkspace}`)
              if (cached && "remote" in cached && cached.remote && cached.auth === currentAuth) {
                let directGo: DirectGoCatalog | undefined
                if (!cached.remote.providers?.["opencode-go"]) directGo = yield* loadDirectGoCatalog(maxAge, force)
                return {
                  remote: { ...cached.remote, instructions: [], skills: [] },
                  connection,
                  organization: resolvedOrg,
                  workspace: resolvedWorkspace,
                  auth: currentAuth,
                  ...directGoFields(directGo),
                }
              }
              const persisted = policyStale ? undefined : yield* loadPersistedRemote(resolvedWorkspace)
              if (persisted) {
                let directGo: DirectGoCatalog | undefined
                if (!persisted.providers?.["opencode-go"]) directGo = yield* loadDirectGoCatalog(maxAge, force)
                return {
                  remote: persisted,
                  connection,
                  organization: resolvedOrg,
                  workspace: resolvedWorkspace,
                  auth: currentAuth,
                  ...directGoFields(directGo),
                }
              }
              // A connected workspace with neither memory nor disk policy established on startup cannot be
              // authorized safely. Withhold providers and publish fail-closed policies until Console answers.
              return {
                remote: undefined,
                connection,
                organization: resolvedOrg,
                workspace: resolvedWorkspace,
                auth: currentAuth,
                policyUnavailable: true,
                ...directGoFields(undefined),
              }
            }
            {
              const directGo = yield* loadDirectGoCatalog(maxAge, force)
              return {
                remote: undefined,
                connection,
                organization: undefined,
                workspace: resolvedWorkspace,
                auth: currentAuth,
                ...directGoFields(directGo),
              }
            }
          }),
        ),
      )
      if (startupClearFailure) yield* warnClearFailure(startupClearFailure)
      return loaded
    })
    // The Console document as config layered it. Its providers apply at this plugin's position in the provider chain,
    // while the rest of the document merges through config.
    let integrated: ConfigIntegration.Document | undefined
    const integrate = Effect.fnUntraced(function* (
      document: ConfigIntegration.Document | undefined,
      verify: Effect.Effect<boolean>,
    ) {
      let committed = false
      const checked = verify.pipe(
        Effect.tap((ok) =>
          Effect.sync(() => {
            committed = ok
          }),
        ),
      )
      const result = config.integration
        ? yield* config.integration(Integration.ID.make("opencode"), document, checked)
        : (yield* checked)
          ? ({ _tag: "Cleared" as const })
          : ({ _tag: "Failed" as const })
      if (!committed || result._tag === "Failed") return { committed: false as const, result }
      integrated = result._tag === "Cleared" ? undefined : result.document
      return { committed: true as const, result }
    })
    const owns = (next: typeof snapshot) =>
      matchesActive(next).pipe(
        Effect.map((active) => {
          if (!active || !next.workspace) return active
          const currentAuth = auth.get(next.workspace)
          return currentAuth === next.auth && !(next.remote && currentAuth?.signedOut)
        }),
      )
    // Policies and providers ride on the snapshot, so a credential switch, disconnect, or 404 replaces them too.
    const publish = Effect.fnUntraced(function* (next: typeof snapshot): Effect.fn.Return<PublishOutcome> {
      // The config merges as one integration document, which config loads right after managed policies.
      const connection =
        next.connection?.type === "credential"
          ? { ...next.connection, id: Credential.ID.make(next.connection.id) }
          : next.connection
      const document =
        next.policyUnavailable && connection
          ? ConfigIntegration.make({
              integrationID: Integration.ID.make("opencode"),
              connection,
              organization: next.organization,
              allowedOrigins: consoleOrigins(next.workspace ?? ""),
              info: {
                providers: undefined,
                mcp: undefined,
                policies: [...consolePolicyUnavailable],
                websearch: undefined,
              },
            })
          : next.remote &&
            connection &&
            ConfigIntegration.make({
              integrationID: Integration.ID.make("opencode"),
              connection,
              organization: next.organization,
              allowedOrigins: consoleOrigins(next.workspace ?? ""),
              // Keep hosted Console websearch disabled in ocgnull; instructions and skills stay gated here.
              info: { ...next.remote, websearch: undefined },
            })
      const { committed, result } = yield* integrate(document, owns(next))
      if (!committed || result._tag === "Failed") {
        // A superseded workspace or authorization generation should reload the active state; a reload failure
        // while this snapshot is still current is retried so newly fetched policies cannot remain unapplied.
        return (yield* owns(next)) ? "retry" : "stale"
      }
      integrationRetryAttempt = 0
      const allowed = result._tag === "Applied"
      yield* syncInstructionsAndSkills(next, allowed)
      return "published"
    })
    const syncInstructionsAndSkills = (next: typeof snapshot, allowed: boolean) => {
      const remote = allowed && process.env.OCGNULL_ALLOW_REMOTE_CONFIG_URLS === "1" ? next.remote : undefined
      instructions = (remote?.instructions ?? []).map(
        (item) =>
          new InstructionDiscovery.File({ path: `OpenCode Console instruction ${item.id}`, content: item.content }),
      )
      if (!remote) consoleSkills = { owner: "", items: [] }
      const skillOwner = owner(next)
      const previousSkills =
        consoleSkills.owner === skillOwner
          ? new Map(consoleSkills.items.map((item) => [item.slug, item]))
          : new Map<string, ConsoleSkill>()
      // Skills download in the background, so startup and config changes never wait on them. The current ones stay
      // until the download replaces them.
      return FiberHandle.run(
        skillDownload,
        loadSkills(next.connection, remote?.skills ?? [], next.workspace).pipe(
          Effect.flatMap((loaded) => {
            // A failed or superseded workspace load keeps the skills already shown (hidden by owner mismatch).
            if (!loaded) return Effect.void
            const items = loaded.flatMap((entry) => {
              if (entry.skill) return [entry.skill]
              const previous = previousSkills.get(entry.slug)
              return previous ? [previous] : []
            })
            const failedSlugs = loaded.flatMap((entry) => (entry.skill ? [] : [entry.slug]))
            skillRetry = failedSlugs.length > 0 ? { owner: skillOwner, slugs: new Set(failedSlugs) } : undefined
            consoleSkills = { owner: skillOwner, items }
            return skills.reload()
          }),
        ),
      )
    }
    const loadSkills = Effect.fnUntraced(
      function* (
        connection: ActiveConnection,
        listed: ReadonlyArray<{ readonly slug: string; readonly version: string }>,
        expectedWorkspace: string | undefined,
      ) {
        if (listed.length === 0 || !connection) return []
        const retryEntries = () =>
          listed.map((item) => ({ slug: item.slug, skill: undefined as ConsoleSkill | undefined }))
        const credential = yield* ctx.integration.connection
          .resolve(connection)
          .pipe(Effect.orElseSucceed(() => undefined))
        if (!credential) {
          const stored = yield* storedWorkspace(connection)
          if (!expectedWorkspace || stored?.workspace !== expectedWorkspace) return undefined
          return retryEntries()
        }
        if (credential.type === "external") return []
        const workspace = workspaceKey(connection, credential)
        // Bind downloads and cache entries to the same workspace and version as the listing.
        if (!expectedWorkspace || workspace !== expectedWorkspace) return undefined
        const server = yield* ConsoleAccess.validatedServer(credential).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        if (!server) return retryEntries()
        const authToken = workspaceAuthToken(workspaceAuth.get(cache)?.get(workspace))
        const loaded = yield* Effect.forEach(
          listed,
          (item) => {
            const input = {
              key: `opencode-console-skill:${workspace}:${authToken}:${item.slug}:${item.version}`,
              interval: Duration.infinity,
              load: downloadSkill(
                http,
                server,
                item.slug,
                item.version,
                ConsoleAccess.headers(credential),
              ).pipe(Effect.map((skill) => ({ version: item.version, skill }))),
            }
            // Every project shares one download per skill. Any other version, or a failure, downloads again; a failed
            // download keeps the last copy that loaded.
            return cache.get(input).pipe(
              Effect.filterOrFail((cached) => cached.version === item.version),
              Effect.catch(() => cache.get({ ...input, force: true })),
              Effect.map((cached) => ({ slug: item.slug, skill: cached.skill as ConsoleSkill | undefined })),
              Effect.catch((cause) =>
                Effect.logWarning("failed to load Console skill", { slug: item.slug, cause }).pipe(
                  Effect.as({ slug: item.slug, skill: undefined as ConsoleSkill | undefined }),
                ),
              ),
            )
          },
          { concurrency: 8 },
        )
        return loaded
      },
      Effect.catch((cause) => Effect.logWarning("failed to load Console skills", { cause }).pipe(Effect.as(undefined))),
    )

    yield* ctx.integration.transform((editor) => {
      editor.update("opencode", (integration) => {
        integration.name = "OpenCode"
      })
      editor.method.update(oauth(http))
      editor.method.update({ integrationID: "opencode", method: { type: "key", label: "API key (service account)" } })
    })

    const initial = yield* load()
    const initialOutcome = yield* publish(initial)
    if (initialOutcome === "published") {
      snapshot = initial
    }
    yield* ctx.provider.transform((providers) => {
      const speeds = Option.isSome(flags) ? flags.value.current().model_speeds.enabled : false
      const promotions = Option.isSome(flags) ? flags.value.current().model_promotions.enabled : false
      for (const [providerID, discovered] of Object.entries(snapshot.catalog)) {
        const viewed = ModelsDev.view([discovered], speeds, promotions)[0]
        if (!viewed) continue
        const models = viewed.models.filter(
          (model) => model.status !== "deprecated" && ((model.type ?? "chat") !== "chat" || Model.supportsText(model)),
        )
        if (!providers.get(providerID)) {
          const sourceConnection = snapshot.catalogSources?.[providerID]
          providers.add({
            info: { ...viewed.info, integrationID: Integration.ID.make(providerID) },
            models,
            ...(sourceConnection ? { sourceConnection } : {}),
          })
          continue
        }
        for (const model of models) {
          providers.models.update(providerID, model.id, (target) => {
            Object.assign(target, structuredClone(model))
          })
        }
      }
      if (integrated) ConfigProviderPlugin.integrate(providers, integrated)
    })
    yield* discovery.transform((editor) => instructions.forEach((file) => editor.add(file)))
    yield* skills.transform((editor) => {
      if (consoleSkills.owner !== owner(snapshot)) return
      consoleSkills.items.forEach((item) => editor.add(item.skill, item.files))
    })

    const apply = Effect.fn("OpencodePlugin.apply")(function* (next: typeof snapshot) {
      // Coordinate workspace identity validation with Config.integration's reload lock so a completed load
      // for a previous account or org can never commit stale policies or providers.
      const outcome = yield* publish(next)
      if (outcome === "stale") {
        yield* scheduleWorkspaceRefresh()
        return outcome
      }
      if (outcome === "retry") {
        yield* scheduleIntegrationRetry()
        return outcome
      }
      adoptionPending = true
      snapshot = next
      yield* guard(next)
      yield* Effect.all(
        [ctx.provider.reload(), ctx.mcp.reload(), discovery.reload(), skills.reload()],
        { concurrency: 4, discard: true },
      )
      // If the active connection or org changed while downstream reloads ran, immediately queue a fresh load
      // so the newly active workspace's policies replace the superseded state.
      if (!(yield* matchesActive(next))) {
        yield* scheduleWorkspaceRefresh()
      }
      adoptionPending = false
      return outcome
    })
    const refresh = (force = false) =>
      loading.withPermit((force ? load(pollInterval, true) : load()).pipe(Effect.andThen(apply)))
    const needsSkillRetry = (next: typeof snapshot) =>
      skillRetry !== undefined &&
      skillRetry.owner === owner(next) &&
      (next.remote?.skills ?? []).some((item) => skillRetry!.slugs.has(item.slug))
    const needsApply = (next: typeof snapshot) =>
      adoptionPending || snapshot.auth !== next.auth || !Equal.equals(snapshot, next) || needsSkillRetry(next)
    // Annotated: `apply` re-registers the hooks that call `check`, which would otherwise make inference circular.
    const check = (maxAge?: Duration.Input): Effect.Effect<void> =>
      loading.withPermit(
        Effect.gen(function* () {
          const next = yield* load(maxAge)
          if (needsApply(next)) yield* apply(next)
        }),
      )
    // Annotated for the same reason `check` is: `apply` re-registers the hooks that call this.
    const refreshGoActive = (): Effect.Effect<void, unknown> =>
      loading.withPermit(
        Effect.gen(function* () {
          const next = yield* load(Duration.seconds(30), true).pipe(Effect.timeout(Duration.seconds(8)))
          if (needsApply(next)) yield* apply(next)
        }),
      )
    scheduleIntegrationRetry = () =>
      FiberHandle.run(
        integrationRetry,
        Effect.gen(function* () {
          while (true) {
            const attempt = integrationRetryAttempt
            integrationRetryAttempt += 1
            const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6))
            yield* Effect.sleep(Duration.millis(delay))
            const done = yield* loading.withPermit(
              Effect.gen(function* () {
                const next = yield* load()
                if (!adoptionPending && snapshot.auth === next.auth && Equal.equals(snapshot, next)) return true
                return (yield* apply(next)) !== "retry"
              }),
            )
            if (done) return
          }
        }),
        { onlyIfMissing: true },
      ).pipe(Effect.asVoid)

    // Console inference rejects a missing SSO sign-in with a generic 401/403. Re-check the Console config, which
    // reports the reason, and replace the response with instructions when the connection needs the user.
    const explain = Effect.fnUntraced(function* (event: SessionHttpResponse) {
      if (event.response.status === 429) {
        const body = yield* Effect.tryPromise({
          try: () => event.response.clone().text(),
          catch: () => "",
        }).pipe(
          Effect.timeout(Duration.seconds(2)),
          Effect.orElseSucceed(() => ""),
        )
        if (!body.includes("FreeLimitGoActiveError")) return
        const now = yield* Clock.currentTimeMillis
        if (goActiveCheck !== undefined && now - goActiveCheck < Duration.toMillis(Duration.seconds(30))) return
        goActiveCheck = now
        yield* refreshGoActive().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to refresh Console config after a Go-active refusal", { cause }),
          ),
        )
        return
      }
      if (event.response.status !== 401 && event.response.status !== 403) return
      yield* check(Duration.seconds(30))
      const activeKey = IntegrationConnection.key(snapshot.connection) ?? ""
      const status = reported && reported.key === activeKey ? reported.status : undefined
      if (!status) return
      void event.response.body?.cancel()
      event.response = Response.json(
        {
          error: {
            type: "authentication_error",
            message: `${status.message}.`,
          },
        },
        { status: event.response.status },
      )
    })
    // Hooks are scoped per provider so requests to unrelated providers skip the HTTP hook path.
    const guard = Effect.fn("OpencodePlugin.guard")(function* (next: typeof snapshot) {
      yield* Effect.forEach(explainers, (registration) => registration.dispose, { discard: true })
      explainers = yield* Effect.forEach(
        next.connection ? new Set([Provider.ID.opencode, ...Object.keys(next.remote?.providers ?? {})]) : [],
        (providerID) => ctx.session.hook("http.response", explain, { providerID }).pipe(Scope.provide(scope)),
      )
    })
    yield* guard(snapshot)

    // Periodic Console config polling is disabled by default in ocgnull so idle sessions remain quiet;
    // set OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH=1 to opt into periodic polling while connected.
    const polling = yield* FiberHandle.make<void, never>()
    const nextPoll = Effect.gen(function* () {
      const jitter = yield* Random.nextIntBetween(0, Duration.toMillis(pollJitter))
      return Duration.millis(Duration.toMillis(pollInterval) + jitter)
    })
    const poll = Effect.fnUntraced(function* () {
      if (!snapshot.connection || process.env.OCGNULL_ALLOW_BACKGROUND_PROVIDER_REFRESH !== "1")
        return yield* FiberHandle.clear(polling)
      yield* FiberHandle.run(
        polling,
        nextPoll.pipe(Effect.flatMap(Effect.sleep), Effect.andThen(check()), Effect.forever),
        { onlyIfMissing: true },
      )
    })
    scheduleWorkspaceRefresh = (force = false) =>
      FiberHandle.run(orgRefresh, refresh(force).pipe(Effect.andThen(poll()))).pipe(Effect.asVoid)
    if (initialOutcome === "retry") {
      yield* scheduleIntegrationRetry()
    } else if (initialOutcome === "stale") {
      yield* scheduleWorkspaceRefresh()
    }
    yield* bus.subscribe(ConsoleEvent.SignedOut).pipe(
      Stream.filter((event) => event.data.workspace === snapshot.workspace),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const workspace = event.data.workspace
          const signedOutAuth = auth.get(workspace)
          if (!signedOutAuth?.signedOut || snapshot.workspace !== workspace || snapshot.auth === signedOutAuth) return
          yield* loading.withPermit(
            Effect.gen(function* () {
              const connection = yield* ctx.integration.connection.active("opencode")
              const stored = yield* storedWorkspace(connection)
              if (!stored || stored.workspace !== workspace || auth.get(workspace) !== signedOutAuth) return
              const directGo = yield* loadDirectGoCatalog(pollInterval, false)
              yield* apply({
                remote: undefined,
                connection,
                organization: undefined,
                workspace,
                auth: signedOutAuth,
                ...directGoFields(directGo),
              })
            }),
          )
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* bus.subscribe(Credential.Event.Updated).pipe(
      Stream.filter((event) => event.data.integrationID === "opencode"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          const active = yield* ctx.integration.connection.active("opencode")
          const current = yield* storedWorkspace(active)
          // Reload when the full workspace identity changed (e.g. OAuth refresh moved the credential to another
          // org), or when a locked-down startup is retrying after a connection update establishes its policy.
          // A forced refresh bypasses a cached failure while still joining an in-flight fetch.
          if (current?.workspace !== snapshot.workspace || snapshot.policyUnavailable) {
            yield* scheduleWorkspaceRefresh(snapshot.policyUnavailable)
          }
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ProviderRefresh.onSwitch("opencode", refresh().pipe(Effect.andThen(poll())))
    yield* ProviderRefresh.onSwitch("opencode-go", refresh().pipe(Effect.andThen(poll())))
    // Reconcile once after subscriptions start in case another Location rotated org_id, switched credentials
    // or recorded a sign-out between initial load()/publish() and subscribing (critical when polling is disabled).
    const postSubscribe = yield* storedWorkspace(yield* ctx.integration.connection.active("opencode"))
    const postAuth = postSubscribe ? auth.get(postSubscribe.workspace) : undefined
    if (postSubscribe?.workspace !== snapshot.workspace || postAuth !== snapshot.auth) {
      yield* scheduleWorkspaceRefresh()
    }
    if (directGoInspected) {
      const activeGo = yield* ctx.integration.connection.active("opencode-go")
      if (IntegrationConnection.key(activeGo) !== IntegrationConnection.key(directGoConnectionInspected)) {
        yield* scheduleWorkspaceRefresh()
      }
    }
    yield* poll()
  }),
})

function inferenceOrigin(server: string): string | undefined {
  try {
    const parsed = new URL(server)
    if (parsed.username !== "" || parsed.password !== "") return undefined
    if (parsed.protocol === "https:") return parsed.origin
    if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) return parsed.origin
    return undefined
  } catch {
    return undefined
  }
}

function fetchLiveModels(
  http: HttpClient.HttpClient,
  origin: string,
  providerID: "opencode" | "opencode-go",
  value: Credential.Key | Credential.OAuth,
): Effect.Effect<ModelsDev.Snapshot | undefined, unknown> {
  const path = providerID === "opencode-go" ? "/inference/go/openai/v1/models" : "/inference/openai/v1/models"
  const orgID = value.metadata?.orgID
  const headers: Record<string, string> = {
    authorization: `Bearer ${value.type === "oauth" ? value.access : value.key}`,
    ...(typeof orgID === "string" ? { "x-opencode-org-id": orgID } : {}),
  }
  return ConsoleAccess.request(http, {
    url: `${origin}${path}`,
    headers,
  }).pipe(
    Effect.flatMap((response) => {
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        return Effect.succeed(undefined)
      }
      return HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(LiveModelsResponse)),
        Effect.flatMap((body) => {
          const allowedOrigins = new Set(consoleOrigins(origin))
          const models: Record<string, unknown> = {}
          for (const item of body.data) {
            if (typeof item.id !== "string" || item.id.length === 0) continue
            const sanitized = sanitizeLiveModelItem(item, providerID, allowedOrigins)
            if (sanitized) models[item.id] = sanitized
          }
          if (Object.keys(models).length === 0) return Effect.succeed(undefined)
          return ModelsDev.decodeCatalogObject({
            [providerID]: {
              id: providerID,
              name: providerID === "opencode-go" ? "OpenCode Go" : "OpenCode",
              env: ["OPENCODE_API_KEY"],
              models,
            },
          }).pipe(Effect.map((snapshots) => snapshots[0]))
        }),
      )
    }),
    Effect.scoped,
    Effect.timeout(Duration.seconds(5)),
  )
}

function fetchConfig(http: HttpClient.HttpClient, value: Credential.Key | Credential.OAuth) {
  return ConsoleAccess.validatedServer(value).pipe(
    Effect.flatMap((server) =>
      ConsoleAccess.request(http, {
        url: `${server}/api/v2/config`,
        headers: ConsoleAccess.headers(value),
      }).pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status === 404) return undefined
            if (response.status === 401) {
              const body = yield* HttpClientResponse.schemaBodyJson(Unauthorized)(response).pipe(Effect.option)
              if (Option.isSome(body)) return yield* new SignedOutError()
            }
            if (response.status === 403) {
              const body = yield* HttpClientResponse.schemaBodyJson(SsoRequired)(response).pipe(Effect.option)
              if (Option.isSome(body))
                return yield* new SsoRequiredError({
                  organization: organizationName(value),
                  url: yield* ssoUrl(server, body.value.connectionId),
                })
            }
            const lists = response.headers[listsHeader] !== undefined
            const body = yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.json))
            const decoded = yield* Schema.decodeUnknownEffect(ConfigIntegration.Remote)(body)
            return { ...ConfigIntegration.sanitizeRemote(decoded, { allowedOrigins: consoleOrigins(server) }), lists }
          }),
        ),
        Effect.scoped,
        Effect.timeout(Duration.seconds(5)),
      ),
    ),
  )
}

// A 404 (none in the workspace) or a 403 other than SSO (the sign-in may not read them) is an empty list. Any other
// error, including a malformed body, fails so the caller keeps the last list.
function fetchList<A>(
  http: HttpClient.HttpClient,
  value: Credential.Key | Credential.OAuth,
  path: string,
  schema: Schema.Decoder<A>,
) {
  return ConsoleAccess.validatedServer(value).pipe(
    Effect.flatMap((server) =>
      ConsoleAccess.request(http, {
        url: `${server}${path}`,
        headers: ConsoleAccess.headers(value),
      }).pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status === 404) return undefined
            if (
              response.status === 403 &&
              Option.isNone(yield* HttpClientResponse.schemaBodyJson(SsoRequired)(response).pipe(Effect.option))
            )
              return undefined
            return yield* HttpClientResponse.schemaBodyJson(schema)(yield* HttpClientResponse.filterStatusOk(response))
          }),
        ),
        Effect.scoped,
        Effect.timeout(Duration.seconds(5)),
      ),
    ),
  )
}

function ssoUrl(server: string, connectionID: string) {
  return ConsoleAccess.normalizeServer(server).pipe(
    Effect.map((base) => {
      // Console only redirects to paths under its own base path after SSO.
      const redirectTo = `${new URL(base).pathname.replace(/\/+$/, "")}/`
      return `${base}/auth/sso/${encodeURIComponent(connectionID)}/start?redirectTo=${encodeURIComponent(redirectTo)}`
    }),
  )
}

function isSignedOutCause(cause: unknown): boolean {
  return (
    cause instanceof SignedOutError ||
    (cause instanceof Integration.AuthorizationError && cause.cause instanceof SignedOutError)
  )
}

function connectionStatus(cause: unknown): IntegrationConnection.Status | undefined {
  if (cause instanceof SsoRequiredError)
    return {
      status: "needs_auth",
      message: ssoMessage(cause.organization),
      url: cause.url,
    }
  if (isSignedOutCause(cause)) return { status: "needs_auth", message: signedOutMessage }
  return undefined
}

// API keys carry no account or org, so the sign-in itself identifies the workspace.
function workspaceKey(
  connection: NonNullable<Parameters<typeof IntegrationConnection.key>[0]>,
  credential: Credential.Key | Credential.OAuth,
) {
  const parts: Array<string | undefined> = [
    ConsoleAccess.server(credential),
    IntegrationConnection.key(connection),
    credential.metadata?.orgID,
  ]
  if (credential.type === "key") parts.push(SharedCache.fingerprint(credential.key))
  return JSON.stringify(parts)
}

function consoleOrigins(serverOrWorkspace: string): string[] {
  const origins = new Set<string>(["https://opencode.ai"])
  let server = serverOrWorkspace
  try {
    const parsed: unknown = JSON.parse(serverOrWorkspace)
    if (Array.isArray(parsed) && typeof parsed[0] === "string") server = parsed[0]
  } catch {
    // Not a workspace JSON key; treat the input as a server URL directly.
  }
  try {
    const url = new URL(server)
    if (url.username === "" && url.password === "") {
      if (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))) origins.add(url.origin)
    }
  } catch {
    // Invalid server URL grants no extra provider redirect target.
  }
  return [...origins]
}

const isLiveRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const sanitizeLiveHeaders = (headers: unknown) => {
  if (!isLiveRecord(headers)) return undefined
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([, value]) => typeof value === "string" && !/\{identity:/i.test(value),
    ),
  )
}

function sanitizeLiveModelItem(
  item: Record<string, unknown>,
  providerID: "opencode" | "opencode-go",
  allowedOrigins: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const modelID = typeof item.id === "string" ? item.id : undefined
  const api: Record<string, unknown> = {}
  if (isLiveRecord(item.api)) {
    for (const [protocol, raw] of Object.entries(item.api)) {
      if (!isLiveRecord(raw)) continue
      const entry = { ...raw }
      if (typeof entry.base_url !== "string" || entry.base_url === "") continue
      if (!ConfigIntegration.baseUrlAllowed(entry.base_url, allowedOrigins)) continue
      if (entry.sdk !== undefined) {
        if (!isLiveRecord(entry.sdk)) continue
        const sdk = { ...entry.sdk }
        if (sdk.opencodeai !== undefined) {
          if (typeof sdk.opencodeai !== "string") continue
          if (!ConfigIntegration.sanitizePackage(sdk.opencodeai, providerID, modelID)) continue
        }
        if (sdk.aisdk !== undefined) {
          if (typeof sdk.aisdk !== "string") continue
          if (!ConfigIntegration.sanitizePackage(`aisdk:${sdk.aisdk}`, providerID, modelID)) continue
        }
        entry.sdk = sdk
      }
      api[protocol] = entry
    }
  }
  const sanitized: Record<string, unknown> = isLiveRecord(item.api) ? { ...item, api } : { ...item }
  if (isLiveRecord(item.experimental)) {
    const experimental = { ...item.experimental }
    if (isLiveRecord(experimental.modes)) {
      experimental.modes = Object.fromEntries(
        Object.entries(experimental.modes).map(([mode, options]) => {
          if (!isLiveRecord(options) || options.headers === undefined) return [mode, options]
          return [mode, { ...options, headers: sanitizeLiveHeaders(options.headers) }]
        }),
      )
    }
    sanitized.experimental = experimental
  }
  return sanitized
}

function organizationName(credential: Credential.Value) {
  return typeof credential.metadata?.orgName === "string" ? credential.metadata.orgName : undefined
}

const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
// Headers that name or authenticate the caller. They stay with the Console's origin when a redirect leaves it.
const CREDENTIAL_HEADERS = new Set(["authorization", "cookie", "proxy-authorization", "x-org-id"])

type RedirectPolicy = {
  readonly allowedOrigins: ReadonlySet<string>
  readonly allowLoopback: boolean
}

function follow(
  http: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  policy: RedirectPolicy,
  redirects = 0,
): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError | Error, Scope.Scope> {
  return HttpClient.withScope(http)
    .execute(request)
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.flatMap((response) => {
        const location = response.headers.location
        if (!REDIRECT_STATUSES.has(response.status) || !location) return HttpClientResponse.filterStatusOk(response)
        if (redirects >= MAX_REDIRECTS) return Effect.fail(new Error(`Too many redirects (more than ${MAX_REDIRECTS})`))
        return Effect.flatMap(redirectTarget(request, location, policy), (target) =>
          HttpClientResponse.stream(Effect.succeed(response)).pipe(
            Stream.runDrain,
            Effect.ignore,
            Effect.andThen(follow(http, redirected(request, target, response.status), policy, redirects + 1)),
          ),
        )
      }),
    )
}

function redirectTarget(request: HttpClientRequest.HttpClientRequest, location: string, policy: RedirectPolicy) {
  return Effect.try({
    try: () => {
      const target = new URL(location, request.url)
      const loopback = policy.allowLoopback && isLoopbackHost(target.hostname)
      if (target.protocol !== "https:" && !(target.protocol === "http:" && loopback))
        throw new Error(`redirect to unsupported protocol ${target.protocol}`)
      if (target.username !== "" || target.password !== "")
        throw new Error("redirect to a URL with credentials")
      if (!policy.allowedOrigins.has(target.origin) && !loopback)
        throw new Error(`redirect to unapproved origin ${target.origin}`)
      return target
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
}

function redirected(request: HttpClientRequest.HttpClientRequest, target: URL, status: number) {
  const get = status === 303 || ((status === 301 || status === 302) && request.method === "POST")
  const headers =
    target.origin === new URL(request.url).origin
      ? request.headers
      : Object.fromEntries(Object.entries(request.headers).filter(([name]) => !CREDENTIAL_HEADERS.has(name)))
  return HttpClientRequest.make(get ? "GET" : (request.method as HttpMethod.HttpMethod))(target.href, {
    headers,
    body: get ? HttpBody.empty : request.body,
  })
}

function downloadSkill(
  http: HttpClient.HttpClient,
  server: string,
  slug: string,
  version: string,
  headers: Record<string, string>,
) {
  return Effect.gen(function* () {
    if (!SkillDiscovery.isSafeSegment(slug)) return yield* Effect.fail(new Error(`unsafe skill slug: ${slug}`))
    const serverUrl = new URL(server)
    const redirectPolicy: RedirectPolicy = {
      allowedOrigins: new Set(consoleOrigins(server)),
      allowLoopback: serverUrl.protocol === "http:" && isLoopbackHost(serverUrl.hostname),
    }
    const bundle = yield* follow(
      http,
      HttpClientRequest.get(
        `${server}/api/v2/skills/${encodeURIComponent(slug)}?version=${encodeURIComponent(version)}`,
      ).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.setHeaders(headers),
      ),
      redirectPolicy,
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(SkillBundle)), Effect.scoped, Effect.timeout("30 seconds"))
    if (bundle.slug !== slug) return yield* Effect.fail(new Error(`expected skill ${slug}, received ${bundle.slug}`))
    if (bundle.version !== undefined && bundle.version !== version)
      return yield* Effect.fail(new Error(`expected skill ${slug}@${version}, received ${bundle.slug}@${bundle.version}`))
    const unsafe = bundle.files.find((file) => !SkillDiscovery.isSafeRelativePath(file.path))
    if (unsafe) return yield* Effect.fail(new Error(`unsafe skill file path: ${unsafe.path}`))
    const main = bundle.files.find((file) => file.path === "SKILL.md")
    if (!main) return yield* Effect.fail(new Error(`skill ${slug} has no SKILL.md`))
    const parsed = SkillFile.parse(`/${slug}`, `/${slug}/SKILL.md`, main.content)
    if (parsed._tag !== "Parsed") return yield* Effect.fail(new Error(`skill ${slug} has an invalid SKILL.md`))
    return {
      slug,
      skill: { ...parsed.skill, path: AbsolutePath.make(Skill.uri(slug, "SKILL.md")) },
      files: Object.fromEntries(
        bundle.files.filter((file) => file.path !== "SKILL.md").map((file) => [file.path, file.content]),
      ),
    } satisfies ConsoleSkill
  })
}

function persistedRemotePath(workspace: string): string {
  const cacheRoot = path.resolve(Global.Path.cache, "opencode-console")
  const digest = Hash.sha256(workspace)
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error("Invalid workspace cache digest")
  }
  const file = path.resolve(cacheRoot, `${digest}.json`)
  if (path.dirname(file) !== cacheRoot) {
    throw new Error("Persisted cache path escapes cache directory")
  }
  return file
}

type PersistOutcome =
  | { readonly persisted: true }
  | {
      readonly persisted: false
      readonly operation: "persistRemote" | "clearPersistedRemote"
      readonly staleInvalidated: boolean
      readonly code?: string
    }

const PERSISTED_TOMBSTONE = JSON.stringify({ __ocgnullPersistedPolicy: "invalidated" })
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,64}$/
type PathState = "absent" | "present" | "unknown"

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === "string" && SAFE_ERROR_CODE.test(code) ? code : undefined
}

function pathState(file: string): PathState {
  try {
    fs.lstatSync(file)
    return "present"
  } catch (error) {
    const code = errorCode(error)
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unknown"
  }
}

function persistedInvalidatedPath(workspace: string): string {
  const cacheRoot = path.resolve(Global.Path.state, "opencode-console")
  const digest = Hash.sha256(workspace)
  const file = path.resolve(cacheRoot, `${digest}.invalid`)
  if (path.dirname(file) !== cacheRoot) {
    throw new Error("Persisted cache invalidation path escapes state directory")
  }
  return file
}

function clearPersistedInvalidated(workspace: string): { readonly ok: true } | { readonly ok: false; readonly code?: string } {
  try {
    fs.rmSync(persistedInvalidatedPath(workspace), { force: true })
    return { ok: true }
  } catch (error) {
    const code = errorCode(error)
    return { ok: false, ...(code ? { code } : {}) }
  }
}

function isPersistedInvalidated(workspace: string): boolean {
  return pathState(persistedInvalidatedPath(workspace)) !== "absent"
}

function writeExclusiveMarker(marker: string, content: string = PERSISTED_TOMBSTONE): boolean {
  fs.mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 })
  try {
    // Create exclusively so an existing marker or a planted symlink is never followed or replaced.
    const fd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    try {
      fs.writeFileSync(fd, content, { encoding: "utf8" })
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch (error) {
    // Any existing entry (including a link) already makes offline readers fail closed; keep it in place.
    if (pathState(marker) !== "absent") return true
    throw error
  }
}

function invalidatePersistedRemote(workspace: string): boolean {
  const file = persistedRemotePath(workspace)
  try {
    fs.rmSync(file, { force: true })
  } catch {
    // fall through to other invalidation forms
  }
  if (pathState(file) === "absent") return true
  // Tombstone a readable regular file in place when the directory is read-only but the file is writable.
  try {
    const info = fs.lstatSync(file)
    if (info.isFile()) {
      const fd = fs.openSync(
        file,
        fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0),
      )
      try {
        fs.writeFileSync(fd, PERSISTED_TOMBSTONE, { encoding: "utf8" })
      } finally {
        fs.closeSync(fd)
      }
      return true
    }
  } catch {
    // fall through to the external marker
  }
  try {
    return writeExclusiveMarker(persistedInvalidatedPath(workspace))
  } catch {
    return false
  }
}

function persistRemote(workspace: string, remote: ConfigIntegration.Remote): PersistOutcome {
  const file = persistedRemotePath(workspace)
  const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const sanitized = ConfigIntegration.sanitizeRemote(
      {
        providers: remote.providers,
        mcp: remote.mcp,
        policies: remote.policies,
        websearch: remote.websearch,
      },
      { allowedOrigins: consoleOrigins(workspace) },
    )
    const encoded = Schema.encodeSync(ConfigIntegration.Remote)(sanitized)
    fs.writeFileSync(tmp, JSON.stringify(encoded), { encoding: "utf8", mode: 0o600 })
    fs.renameSync(tmp, file)
    const cleared = clearPersistedInvalidated(workspace)
    if (!cleared.ok) {
      return {
        persisted: false,
        operation: "persistRemote",
        staleInvalidated: true,
        ...(cleared.code ? { code: cleared.code } : {}),
      }
    }
    return { persisted: true }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // ignore
    }
    const code = errorCode(error)
    // Tolerate a read-only cache for the active session, but invalidate any older readable policy so a
    // later cold start cannot restore weaker restrictions, and report the lost durable protection.
    const invalidated = invalidatePersistedRemote(workspace)
    return {
      persisted: false,
      operation: "persistRemote",
      staleInvalidated: invalidated,
      ...(code ? { code } : {}),
    }
  }
}

function persistedSignedOutPath(workspace: string): string {
  const file = persistedRemotePath(workspace)
  return file.slice(0, -".json".length) + ".signed-out"
}

function persistSignedOut(workspace: string): void {
  try {
    writeExclusiveMarker(persistedSignedOutPath(workspace), JSON.stringify({ signedOut: true }))
  } catch {
    // Best-effort durable revocation; in-process generation checks still block stale writes.
  }
}

function clearPersistedSignedOut(workspace: string): boolean {
  try {
    fs.rmSync(persistedSignedOutPath(workspace), { force: true })
  } catch {
    // Confirm absence below; a remaining marker must keep cleanup pending.
  }
  return pathState(persistedSignedOutPath(workspace)) === "absent"
}

function isPersistedSignedOut(workspace: string): boolean {
  return pathState(persistedSignedOutPath(workspace)) !== "absent"
}

function clearPersistedRemote(workspace: string): PersistOutcome {
  const file = persistedRemotePath(workspace)
  let removalCode: string | undefined
  try {
    fs.rmSync(file, { force: true })
  } catch (error) {
    removalCode = errorCode(error)
  }
  if (pathState(file) !== "absent") {
    const invalidated = invalidatePersistedRemote(workspace)
    return {
      persisted: false,
      operation: "clearPersistedRemote",
      staleInvalidated: invalidated,
      ...(removalCode ? { code: removalCode } : {}),
    }
  }
  // Remove the marker only after the stale policy file is confirmed gone.
  const cleared = clearPersistedInvalidated(workspace)
  if (!cleared.ok) {
    return {
      persisted: false,
      operation: "clearPersistedRemote",
      staleInvalidated: true,
      ...(cleared.code ? { code: cleared.code } : {}),
    }
  }
  return { persisted: true }
}

function isTombstone(raw: unknown): boolean {
  return (
    raw !== null &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).__ocgnullPersistedPolicy === "invalidated"
  )
}

function loadPersistedRemote(workspace: string): Effect.Effect<ConsoleConfig | undefined> {
  if (isPersistedSignedOut(workspace) || isPersistedInvalidated(workspace)) return Effect.succeed(undefined)
  return Effect.try({
    try: () => JSON.parse(fs.readFileSync(persistedRemotePath(workspace), "utf8")),
    catch: () => undefined,
  }).pipe(
    Effect.flatMap((raw) =>
      raw === undefined || isTombstone(raw)
        ? Effect.succeed(undefined)
        : Schema.decodeUnknownEffect(ConfigIntegration.Remote)(raw).pipe(
            Effect.map((remote): ConsoleConfig => ({ ...remote, lists: false, instructions: [], skills: [] })),
            Effect.orElseSucceed(() => undefined),
          ),
    ),
    Effect.orElseSucceed(() => undefined),
  )
}

function poll(
  http: HttpClient.HttpClient,
  server: string,
  deviceCode: string,
  activeClientID: string,
  interval: Duration.Duration,
  expiresAt: number,
) {
  const loop = (wait: Duration.Duration): Effect.Effect<Credential.OAuth, unknown> =>
    Effect.gen(function* () {
      const beforeSleep = yield* Clock.currentTimeMillis
      if (beforeSleep >= expiresAt) {
        return yield* Effect.fail(new Error("Device authorization expired"))
      }
      const waitMs = Math.min(Duration.toMillis(wait), Math.max(0, expiresAt - beforeSleep))
      yield* Effect.sleep(Duration.millis(waitMs))
      const afterSleep = yield* Clock.currentTimeMillis
      if (afterSleep >= expiresAt) {
        return yield* Effect.fail(new Error("Device authorization expired"))
      }
      const remainingMs = Math.max(1, expiresAt - afterSleep)
      const result = yield* post(
        http,
        `${server}/auth/device/token`,
        {
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: activeClientID,
        },
        DeviceToken,
        false,
      ).pipe(
        Effect.timeout(Duration.millis(remainingMs)),
        Effect.mapError((cause) =>
          Cause.isTimeoutError(cause) ? new Error("Device authorization expired") : cause,
        ),
      )
      if ("access_token" in result) return yield* credential(http, server, result)
      if (result.error === "authorization_pending") return yield* loop(wait)
      if (result.error === "slow_down") {
        return yield* loop(Duration.sum(wait, Duration.seconds(5)))
      }
      return yield* Effect.fail(new Error(`Device authorization failed: ${result.error}`))
    })
  return loop(interval)
}

function credential(http: HttpClient.HttpClient, server: string, token: typeof Token.Type) {
  return Effect.gen(function* () {
    const [user, orgs] = yield* Effect.all(
      [
        get(http, `${server}/api/user`, token.access_token, User),
        get(http, `${server}/api/orgs`, token.access_token, Schema.Array(Org)),
      ],
      { concurrency: 2 },
    )
    const org =
      token.org_id == null
        ? orgs.toSorted((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))[0]
        : orgs.find((org) => org.id === token.org_id)
    if (token.org_id != null && !org) {
      return yield* Effect.fail(new Error(`OpenCode organization not found: ${token.org_id}`))
    }
    return Credential.OAuth.make({
      type: "oauth" as const,
      methodID,
      access: token.access_token,
      refresh: token.refresh_token,
      expires: Date.now() + token.expires_in * 1000,
      metadata: {
        server,
        accountID: user.id,
        email: user.email,
        orgID: org?.id,
        orgName: org?.name,
      },
    })
  })
}

function get<S extends Schema.Top>(http: HttpClient.HttpClient, url: string, token: string, schema: S) {
  return HttpClient.filterStatusOk(http)
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(token)))
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)))
}

function post<S extends Schema.Top>(
  http: HttpClient.HttpClient,
  url: string,
  body: Record<string, string | boolean>,
  schema: S,
  statusOk = true,
) {
  return send(http, url, body).pipe(
    Effect.flatMap((response) => (statusOk ? HttpClientResponse.filterStatusOk(response) : Effect.succeed(response))),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
  )
}

function send(http: HttpClient.HttpClient, url: string, body: Record<string, string | boolean>) {
  return HttpClientRequest.post(url).pipe(
    HttpClientRequest.acceptJson,
    HttpClientRequest.schemaBodyJson(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])))(body),
    Effect.flatMap((request) => http.execute(request)),
  )
}
