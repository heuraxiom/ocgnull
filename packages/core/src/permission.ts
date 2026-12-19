export * as Permission from "./permission.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { isRecord } from "@opencode/util/record"
import path from "node:path"
import { Context, Deferred, Effect, Layer, Option, Schema, Scope, Stream } from "effect"
import { Permission } from "@opencode/schema/permission"
import type { Tool } from "@opencode/schema/tool"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { Machines } from "./machine/machines.js"
import { ManagedPolicy } from "./managed-policy.js"
import { Agent } from "./agent.js"
import { SessionErrors } from "./session/error.js"
import { SessionEvent } from "./session/event.js"
import { InteractionSettlement } from "./session/interaction-settlement.js"
import { SessionSchema } from "./session/schema.js"
import { SessionStore } from "./session/store.js"
import { PermissionPolicy } from "./permission/policy.js"
import { PermissionSaved } from "./permission/saved.js"
import { PluginHooks } from "./plugin/hooks.js"

export * as Policy from "./permission/policy.js"
const PermissionEffect = Permission.Effect
export { PermissionEffect as Effect }
export { Rule, Ruleset } from "@opencode/schema/permission"
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]

export const ID = Permission.ID
export type ID = typeof ID.Type

export const Source = Permission.Source
export type Source = typeof Source.Type

export const Request = Permission.Request
export type Request = typeof Request.Type

export const Reply = Permission.Reply
export type Reply = typeof Reply.Type

export interface AssertInput extends Omit<Request, "id" | "message"> {
  readonly id?: ID
  readonly agent?: Agent.ID
}

/** The requester fields of a permission request made by a tool call. */
export const invocation = (context: Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">) => ({
  sessionID: context.sessionID,
  agent: context.agent,
  source: { type: "tool" as const, messageID: context.messageID, id: context.id },
})

export interface ReplyInput {
  readonly requestID: ID
  readonly reply: Reply
  readonly message?: string
}

export interface AskResult {
  readonly id: ID
  readonly effect: Permission.Effect
}

export { Event } from "@opencode/schema/permission"

/**
 * Rules that settle a request which would otherwise ask, for work nobody is present to answer, such as a schedule's
 * check. A request they do not allow is denied. Configured denies still win, as they are evaluated first.
 */
export const Unattended = Context.Reference<Permission.Ruleset | undefined>("@opencode/Permission/Unattended", {
  defaultValue: () => undefined,
})

export class DeclinedError extends Schema.TaggedError<DeclinedError>()("Permission.DeclinedError", {}) {}

export class CorrectedError extends Schema.TaggedError<CorrectedError>()("Permission.CorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return this.feedback
  }
}

export class BlockedError extends Schema.TaggedError<BlockedError>()("Permission.BlockedError", {
  rules: Permission.Ruleset,
  permission: Schema.String,
  resources: Schema.Array(Schema.String),
  reason: Schema.String.pipe(Schema.optional),
}) {
  override get message() {
    return this.reason ?? `Permission denied: ${this.permission}`
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

export class AlreadyExistsError extends Schema.TaggedError<AlreadyExistsError>()("Permission.AlreadyExistsError", {
  requestID: ID,
}) {
  override get message() {
    return `Permission request already pending: ${this.requestID}`
  }
}

export type Error = BlockedError | CorrectedError

export { type EvaluateOptions, ignoresCase, pathActions } from "./permission/policy.js"

/** Path case-sensitivity options for the enclosing Location and any paired machines. */
export const evaluateOptions = Effect.gen(function* () {
  const environment = Option.getOrUndefined(yield* Effect.serviceOption(Environment.Service))
  const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  const machines = Option.getOrUndefined(yield* Effect.serviceOption(Machines.Service))
  const isServerLocation =
    (!environment || environment.id === Environment.localID) && location?.workspaceID === undefined
  const caseInsensitive = locationCaseInsensitive(environment, location)
  const machineCaseInsensitive =
    isServerLocation && machines
      ? (machine: string) => machines.caseInsensitive(Environment.ID.make(machine))
      : undefined
  if (caseInsensitive === undefined && machineCaseInsensitive === undefined) return undefined
  return {
    ...(caseInsensitive !== undefined ? { caseInsensitive } : {}),
    ...(machineCaseInsensitive ? { machineCaseInsensitive } : {}),
  } satisfies PermissionPolicy.EvaluateOptions
})

function locationCaseInsensitive(environment?: Environment.Interface, location?: Location.Interface) {
  if (environment && !environment.local) return environment.caseInsensitive ?? environment.path === path.win32
  if (location?.workspaceID !== undefined) return false
  return environment?.caseInsensitive
}

/**
 * What "Allow always" saves for a web URL: its site, so approving one page doesn't allow every URL. Rules match the URL
 * as written, so the site is kept as written, with and without a path. The site ends where URL parsing ends it,
 * including at `\`, which parsers treat as `/`. A URL with credentials or whitespace in its site
 * (`https://opencode.ai@evil.com` goes to evil.com) saves only itself. Rules treat `*` and `?` as wildcards, so a site
 * with either, such as `https://*`, gets no pattern, and neither does an unusual URL with either: no "Allow always".
 */
export function site(url: string) {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return PermissionPolicy.evaluate(PermissionPolicy.fromRules(...rulesets), action, resource)
}

/** True when every resource for `action` is denied; trailing narrow denies preserve a blanket deny while any `allow` or `ask` keeps the action reachable. */
export function isActionDenied(action: string, ...rulesets: Permission.Ruleset[]): boolean {
  return PermissionPolicy.isActionDenied(PermissionPolicy.fromRules(...rulesets), action)
}

export interface Interface {
  readonly close: Effect.Effect<void>
  readonly ask: (input: AssertInput) => Effect.Effect<AskResult, SessionErrors.NotFoundError | AlreadyExistsError>
  readonly assert: (input: AssertInput) => Effect.Effect<void, Error | SessionErrors.NotFoundError>
  /** Fails only when the rules deny the request; never asks the user. */
  readonly assertNotDenied: (input: AssertInput) => Effect.Effect<void, BlockedError | SessionErrors.NotFoundError>
  /** True only when the rules already allow the request; never asks the user. */
  readonly allows: (input: AssertInput) => Effect.Effect<boolean, SessionErrors.NotFoundError>
  /** Reports the effective decision: an Always approval that cannot be saved still approves once. */
  readonly reply: (input: ReplyInput) => Effect.Effect<Reply, NotFoundError>
  readonly rejectSession: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly get: (id: ID) => Effect.Effect<Request | undefined>
  readonly forSession: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Request>>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
  /**
   * Marks `call` as made by `parent`, such as a call inside a Code Mode program. It has an ID of its own but no row,
   * so until the scope closes, requests naming it as their source show on `parent`'s row.
   */
  readonly nested: (call: Tool.CallID, parent: Tool.CallID) => Effect.Effect<void, never, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

interface Pending {
  readonly request: Request
  readonly agent?: Agent.ID
  readonly deferred: Deferred.Deferred<void, DeclinedError | CorrectedError>
  claim?: symbol
  claimReleased?: Deferred.Deferred<void>
  settled?: boolean
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const serviceScope = yield* Effect.scope
    const config = yield* Config.Service
    const location = yield* Location.Service
    const agents = yield* Agent.Service
    const sessions = yield* SessionStore.Service
    const saved = yield* PermissionSaved.Service
    const hooks = yield* PluginHooks.Service
    const options = yield* evaluateOptions
    const pending = new Map<ID, Pending>()
    const parents = new Map<string, Tool.CallID>()
    let closed = false

    const releaseClaim = Effect.fnUntraced(function* (item: Pending) {
      const released = item.claimReleased
      item.claim = undefined
      item.claimReleased = undefined
      if (released) yield* Deferred.succeed(released, undefined).pipe(Effect.asVoid)
    })
    const close = Effect.gen(function* () {
      closed = true
      // Let an in-flight reply commit and report its outcome before shutdown settles its waiter,
      // but bound the wait so a stuck save cannot hang teardown.
      const claimed = Array.from(pending.values()).filter((item) => item.claim !== undefined && !item.settled)
      if (claimed.length > 0) {
        yield* Effect.forEach(
          claimed,
          (item) => {
            const released = item.claimReleased
            return released
              ? Deferred.await(released).pipe(
                  Effect.timeoutOption("5 seconds"),
                  Effect.flatMap((result) =>
                    Option.isSome(result)
                      ? Effect.void
                      : Effect.logWarning("permission shutdown timed out waiting for an in-flight reply", {
                          requestID: item.request.id,
                        }),
                  ),
                )
              : Effect.void
          },
          { concurrency: "unbounded" },
        )
      }
      // A waiter whose Always save is still running keeps its own reply outcome; close settles only
      // unclaimed waiters and leaves claimed entries for the claiming reply to settle.
      const items = Array.from(pending.values()).filter((item) => item.claim === undefined && !item.settled)
      for (const item of items) {
        pending.delete(item.request.id)
        item.settled = true
      }
      yield* Effect.forEach(items, (item) => Deferred.fail(item.deferred, new DeclinedError()), {
        concurrency: "unbounded",
      })
      yield* Effect.forEach(items, (item) =>
        bus.publish(Permission.Event.Replied, {
          sessionID: item.request.sessionID,
          requestID: item.request.id,
          reply: "reject",
        }),
      ).pipe(Effect.ensuring(Effect.forEach(items, (item) => releaseClaim(item))))
    }).pipe(Effect.uninterruptible)
    yield* Effect.addFinalizer(() => close)

    const savedPolicy = Effect.fnUntraced(function* () {
      return PermissionPolicy.fromRules(
        (yield* saved.list({ projectID: location.project.id })).map(
          (item): Permission.Rule => ({
            action: item.action,
            resource: item.resource,
            effect: "allow",
          }),
        ),
      )
    })

    const configured = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
      const session = yield* sessions.get(sessionID)
      if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
      const agent = yield* agents.resolve(agentID ?? session.agent)
      return PermissionPolicy.fromRules(agent?.permissions ?? missingAgentPermissions, session.permissions ?? [])
    })

    const nested: Interface["nested"] = (call, parent) =>
      Effect.acquireRelease(
        // A call nested in a nested call shows on the row the outer one shows on.
        Effect.sync(() => void parents.set(call, parents.get(parent) ?? parent)),
        () => Effect.sync(() => void parents.delete(call)),
      )

    function row(source: AssertInput["source"]) {
      const parent = source && parents.get(source.id)
      return parent ? { ...source, id: parent } : source
    }

    // Reads the current hard deny and save policy without running the evaluate hook again.
    const policySnapshot = Effect.fnUntraced(function* (input: AssertInput) {
      const statements = ManagedPolicy.statements(yield* config.entries())
      const base = yield* configured(input.sessionID, input.agent)
      if (PermissionPolicy.evaluateAll(base, input.action, input.resources, options) === "deny")
        return { denied: true, saveDenied: true, asked: false }
      const policy = ManagedPolicy.toolPolicy(statements, input, options)
      return {
        denied: policy?.effect === "deny",
        saveDenied: ManagedPolicy.saveDenied(statements, input, options),
        asked: policy?.effect === "ask",
      }
    })

    const evaluateInput = Effect.fnUntraced(function* (input: AssertInput) {
      const statements = ManagedPolicy.statements(yield* config.entries())
      const base = yield* configured(input.sessionID, input.agent)
      if (PermissionPolicy.evaluateAll(base, input.action, input.resources, options) === "deny")
        return { effect: "deny" as const, policy: base }
      const policy = ManagedPolicy.toolPolicy(statements, input, options)
      if (policy?.effect === "deny") return { effect: "deny" as const, message: policy.message, policy: base }
      const saveDenied = ManagedPolicy.saveDenied(statements, input, options)
      const effective = saveDenied ? base : PermissionPolicy.fallback(base, yield* savedPolicy())
      const effect = PermissionPolicy.evaluateAll(effective, input.action, input.resources, options)
      const event = yield* hooks.trigger("permission", "evaluate", {
        sessionID: input.sessionID,
        agent: input.agent,
        action: input.action,
        resources: input.resources,
        metadata: input.metadata,
        source: row(input.source),
        effect,
      })
      const unattended = yield* Unattended
      if (event.effect !== "deny" && policy?.effect === "ask") {
        if (unattended === undefined)
          return { effect: "ask" as const, message: event.message, policy: effective, required: true }
        return {
          effect: "deny" as const,
          message: `Permission ${input.action} needs approval, and nobody is present to give it`,
          policy: effective,
        }
      }
      const save = saveDenied ? undefined : input.save
      if (event.effect !== "ask" || unattended === undefined)
        return { effect: event.effect, message: event.message, policy: effective, save }
      // When an evaluate hook downgraded `allow` to `ask`, unattended rules must explicitly allow the request
      // rather than inheriting the pre-hook `allow` from `effective`.
      const settled =
        effect === "ask" ? PermissionPolicy.override(effective, unattended) : PermissionPolicy.fromRules(unattended)
      if (
        (effect === "ask" || input.resources.length > 0) &&
        PermissionPolicy.evaluateAll(settled, input.action, input.resources, options) === "allow"
      )
        return { effect: "allow" as const, policy: effective }
      return {
        effect: "deny" as const,
        message: `Permission ${input.action} needs approval, and nobody is present to give it`,
        policy: effective,
      }
    })

    const blocked = (
      input: AssertInput,
      result: { readonly policy: PermissionPolicy.Policy; readonly message?: string },
    ) =>
      new BlockedError({
        rules: PermissionPolicy.relevant(result.policy, input.action),
        permission: input.action,
        resources: input.resources,
        reason: result.message,
      })

    function request(
      input: AssertInput,
      result: { readonly message?: string; readonly required?: boolean; readonly save?: readonly string[] },
    ): Request {
      const base = input.metadata && withoutUndefined(input.metadata)
      const metadata = result.required ? { ...base, required: true } : base
      return {
        id: input.id ?? ID.create(),
        sessionID: input.sessionID,
        action: input.action,
        resources: input.resources,
        save: result.save,
        metadata,
        source: row(input.source),
        message: result.message,
      }
    }

    const create = (request: Request, agent?: Agent.ID) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<void, DeclinedError | CorrectedError>()
          const item: Pending = { request, agent, deferred }
          if (closed) {
            yield* Deferred.fail(deferred, new DeclinedError())
            return item
          }
          if (pending.has(request.id)) return yield* new AlreadyExistsError({ requestID: request.id })
          pending.set(request.id, item)
          yield* bus.publish(Permission.Event.Asked, request).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                if (pending.get(request.id) === item) pending.delete(request.id)
                yield* releaseClaim(item)
              }),
            ),
          )
          return item
        }),
      )

    const ask = Effect.fn("Permission.ask")(function* (input: AssertInput) {
      if (closed) return { id: input.id ?? ID.create(), effect: "deny" as const }
      const result = yield* evaluateInput(input)
      const value = request(input, result)
      if (result.effect === "ask") yield* create(value, input.agent)
      return { id: value.id, effect: result.effect }
    })

    const assert = Effect.fn("Permission.assert")((input: AssertInput) =>
      Effect.gen(function* () {
        if (closed) return yield* Effect.die(new DeclinedError())
        const result = yield* evaluateInput(input)
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (result.effect === "deny") return yield* blocked(input, result)
            if (result.effect === "allow") return
            const item = yield* create(request(input, result), input.agent).pipe(
              // Internal callers never supply a request ID, so a duplicate is a defect here, not caller input.
              Effect.catchTag("Permission.AlreadyExistsError", (error) => Effect.die(error)),
            )
            return yield* restore(Deferred.await(item.deferred)).pipe(
              // Deliberate defect tunnel: leaves wrap execution in blanket `mapError`, which
              // must not convert a user's decline into model-facing tool output. The decline
              // resurfaces as a typed failure at SessionModelRequest.executeTool. A decline
              // WITH feedback (CorrectedError) intentionally stays typed so the leaf can turn
              // it into ToolFailure and the model continues.
              Effect.catchTag("Permission.DeclinedError", (error) => Effect.die(error)),
              Effect.ensuring(
                Effect.gen(function* () {
                  if (pending.get(item.request.id) !== item) return
                  // A claimed item stays owned by its approval reply, which sends the single terminal
                  // notification after the durable outcome is known.
                  if (item.claim !== undefined && !item.settled) return
                  pending.delete(item.request.id)
                  yield* releaseClaim(item)
                }),
              ),
            )
          }),
        )
      }),
    )

    const assertNotDenied = Effect.fn("Permission.assertNotDenied")(function* (input: AssertInput) {
      const result = yield* evaluateInput(input)
      if (result.effect !== "deny") return
      return yield* blocked(input, result)
    })

    const allows = Effect.fn("Permission.allows")(function* (input: AssertInput) {
      if (closed) return false
      return (yield* evaluateInput(input)).effect === "allow"
    })

    const claimPending = Effect.fnUntraced(function* (item: Pending) {
      const released = yield* Deferred.make<void>()
      return yield* Effect.sync(() => {
        if (pending.get(item.request.id) !== item || item.claim !== undefined || item.settled) return undefined
        item.claim = Symbol()
        item.claimReleased = released
        return released
      })
    })

    const takeSettled = (item: Pending, allowClaimed = false) =>
      Effect.gen(function* () {
        const taken = yield* Effect.sync(() => {
          if (pending.get(item.request.id) !== item || item.settled) return false
          if (!allowClaimed && item.claim !== undefined) return false
          item.settled = true
          pending.delete(item.request.id)
          item.claim = undefined
          return true
        })
        if (!taken) return false
        const released = item.claimReleased
        item.claimReleased = undefined
        if (released) yield* Deferred.succeed(released, undefined).pipe(Effect.asVoid)
        return true
      })

    const rejectClaimedLater = Effect.fnUntraced(function* (item: Pending, message?: string) {
      yield* Effect.gen(function* () {
        const released = item.claimReleased
        if (released) yield* Deferred.await(released)
        yield* rejectItem(item, message)
      }).pipe(Effect.forkIn(serviceScope))
    })
    const rejectItem = (item: Pending, message?: string, ownClaim = false) =>
      Effect.gen(function* () {
        // Wait for an in-flight approval's claim so a rejection never settles while the Always grant is
        // being written; once rejection returns success, no late approval can release that waiter.
        if (!ownClaim && pending.get(item.request.id) === item && !item.settled && item.claim !== undefined) {
          const released = item.claimReleased
          if (released) yield* Deferred.await(released)
        }
        if (!(yield* takeSettled(item, ownClaim))) return false
        yield* Deferred.fail(
          item.deferred,
          message ? new CorrectedError({ feedback: message }) : new DeclinedError(),
        )
        yield* bus.publish(Permission.Event.Replied, {
          sessionID: item.request.sessionID,
          requestID: item.request.id,
          reply: "reject",
        })
        return true
      })

    const reply = Effect.fn("Permission.reply")((input: ReplyInput) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const existing = pending.get(input.requestID)
          if (!existing) return yield* new NotFoundError({ requestID: input.requestID })

          if (input.reply === "reject") {
            if (!(yield* rejectItem(existing, input.message))) {
              return yield* new NotFoundError({ requestID: input.requestID })
            }
            for (const [, item] of pending) {
              if (item.request.sessionID !== existing.request.sessionID) continue
              if (item.request.source?.messageID !== existing.request.source?.messageID) continue
              // Feedback applies to the whole batch, so parallel asks don't end the step. Unclaimed
              // siblings reject immediately; claimed siblings are retired after their owning reply exits
              // so a save that can still commit is not reported as rejected.
              if (item.claim !== undefined && !item.settled) {
                yield* rejectClaimedLater(item, input.message)
              } else {
                yield* rejectItem(item, input.message)
              }
            }
            return "reject" as const
          }

          // Policy can change while a prompt is pending (for example, a Console deny rule arrives).
          // Recheck this exact request before claiming its single settlement; a rejection or newer prompt
          // using the same ID means this reply no longer owns the waiter.
          const current = yield* evaluateInput({ ...existing.request, agent: existing.agent }).pipe(
            Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
          )
          const claim = yield* claimPending(existing)
          if (claim === undefined) return yield* new NotFoundError({ requestID: input.requestID })
          let outcome: Reply = input.reply
          yield* Effect.gen(function* () {
            const latest = yield* policySnapshot({ ...existing.request, agent: existing.agent }).pipe(
              Effect.catchTag("Session.NotFoundError", () => Effect.succeed({ denied: true, saveDenied: true, asked: false })),
              Effect.catchCause(() => Effect.succeed({ denied: true, saveDenied: true, asked: false })),
            )
            if (!current || current.effect === "deny" || latest.denied) {
              outcome = "reject"
              yield* rejectItem(existing, undefined, true)
              return
            }

            const savedResources =
              input.reply === "always" &&
              existing.request.save?.length &&
              current.save !== undefined &&
              !latest.saveDenied
                ? existing.request.save
                : undefined
            outcome = input.reply === "always" && !savedResources?.length ? "once" : input.reply
            if (savedResources?.length) {
              yield* saved.add({
                projectID: location.project.id,
                action: existing.request.action,
                resources: savedResources,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    if (yield* takeSettled(existing, true)) {
                      yield* Deferred.failCause(existing.deferred, cause)
                      yield* bus.publish(Permission.Event.Replied, {
                        sessionID: existing.request.sessionID,
                        requestID: existing.request.id,
                        reply: "reject",
                      })
                    }
                    return yield* Effect.failCause(cause)
                  }),
                ),
              )
            }
            if (!(yield* takeSettled(existing, true))) {
              // A cleanup may have retired the waiter while its durable grant was committing. Report
              // the committed grant outcome to the approval caller instead of a misleading NotFound.
              if (!savedResources?.length) return yield* new NotFoundError({ requestID: input.requestID })
            } else {
              yield* Deferred.succeed(existing.deferred, undefined)
              yield* bus.publish(Permission.Event.Replied, {
                sessionID: existing.request.sessionID,
                requestID: existing.request.id,
                reply: outcome,
              })
            }
            if (!savedResources?.length) return

            for (const item of Array.from(pending.values())) {
              if (item.request.metadata?.required === true) continue
              const result = yield* evaluateInput({ ...item.request, agent: item.agent }).pipe(
                Effect.catchTag("Session.NotFoundError", () => Effect.undefined),
              )
              const latest = yield* policySnapshot({ ...item.request, agent: item.agent }).pipe(
                Effect.catchTag("Session.NotFoundError", () => Effect.succeed({ denied: true, saveDenied: true, asked: false })),
                Effect.catchCause(() => Effect.succeed({ denied: true, saveDenied: true, asked: false })),
              )
              if (result?.effect !== "allow" || latest.denied || latest.saveDenied || latest.asked) continue
              if (!(yield* takeSettled(item))) continue
              yield* Deferred.succeed(item.deferred, undefined)
              yield* bus.publish(Permission.Event.Replied, {
                sessionID: item.request.sessionID,
                requestID: item.request.id,
                reply: "always",
              })
            }
          }).pipe(Effect.ensuring(releaseClaim(existing)))
          return outcome
        }),
      ),
    )

    const list = Effect.fn("Permission.list")(function* () {
      return Array.from(pending.values(), (item) => item.request)
    })

    const get = Effect.fn("Permission.get")(function* (id: ID) {
      return pending.get(id)?.request
    })

    const forSession = Effect.fn("Permission.forSession")(function* (sessionID: SessionSchema.ID) {
      return Array.from(pending.values(), (item) => item.request).filter((request) => request.sessionID === sessionID)
    })

    // Standalone asks have no awaiting fiber, so a Session delete must reject them at the owner.
    yield* bus.subscribe(SessionEvent.Deleted).pipe(
      Stream.runForEach((event) =>
        InteractionSettlement.settle({ sessionID: event.data.sessionID, permission: { forSession, reply, rejectSession } }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    const rejectSession = Effect.fn("Permission.rejectSession")((sessionID: SessionSchema.ID) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const items = Array.from(pending.values()).filter((item) => item.request.sessionID === sessionID)
          for (const item of items) {
            if (item.claim !== undefined && !item.settled) {
              yield* rejectClaimedLater(item)
            } else {
              yield* rejectItem(item)
            }
          }
        }),
      ),
    )
    return Service.of({ ask, assert, assertNotDenied, allows, reply, rejectSession, get, forSession, list, nested, close })
  }),
)

// Tools copy optional inputs straight into metadata, nested objects included; undefined values are not JSON
// and would fail the HttpApi response encoder when clients list pending requests.
function withoutUndefined(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, isRecord(value) ? withoutUndefined(value) : value]),
  )
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Bus.node,
    Config.node,
    Environment.node,
    Location.node,
    Machines.node,
    Agent.node,
    SessionStore.node,
    PermissionSaved.node,
    PluginHooks.node,
  ],
})
