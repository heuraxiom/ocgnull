import { describe, expect, test } from "bun:test"
import type { FormField, FormInfo } from "@opencode/client/promise"
import {
  createFormBodyState,
  formAcknowledge,
  formActiveFields,
  formAnswer,
  formConfirm,
  formCommitInput,
  formCurrent,
  formInput,
  formPick,
  formReply,
  formSetExternalReady,
  formSetDraft,
  formSetField,
  formSetSelected,
  formUnsupported,
  formValidate,
} from "../../src/mini/form.shared"

function request(fields: FormField[]): FormInfo {
  return { id: "frm_1", sessionID: "ses_1", title: "Input", fields: fields as FormInfo["fields"] }
}

describe("Mini form state", () => {
  test("builds every supported answer and preserves owner location", () => {
    const form = request([
      { key: "choice", type: "string", options: [{ value: "fast", label: "Fast" }], default: "fast" },
      { key: "count", type: "number" },
      { key: "whole", type: "integer", default: 2 },
      { key: "enabled", type: "boolean", default: false },
      { key: "tags", type: "multiselect", options: [], custom: true },
      { key: "external", type: "external", url: "https://example.com/action" },
    ])
    let state = formSetField(createFormBodyState(form), form, 1)
    state = formCommitInput(state, form, "1.5")
    state = formSetField(state, form, 4)
    state = formSetSelected(state, 0)
    state = formPick(state, form)
    state = formCommitInput(state, form, "custom")
    state = formSetField(state, form, 5)
    state = formAcknowledge(formSetExternalReady(state, "external"), form)

    const answer = { choice: "fast", count: 1.5, whole: 2, enabled: false, tags: ["custom"], external: true }
    expect(formAnswer(form, state)).toEqual(answer)
    expect(formReply({ ...form, location: { directory: "/tmp", workspaceID: "wrk_1" } }, state)).toEqual({
      sessionID: "ses_1",
      formID: "frm_1",
      answer,
      location: { directory: "/tmp", workspaceID: "wrk_1" },
    })
  })

  test("rejects invalid and deliberately unsupported shapes", () => {
    const invalid = request([
      { key: "required", type: "string", required: true },
      { key: "external", type: "external", url: "https://example.com" },
    ])
    expect(formValidate(invalid, createFormBodyState(invalid))).toContain("Answer required")
    expect(formUnsupported(request([{ key: "value", type: "string", pattern: "^a" }]))).toBeUndefined()
    expect(
      formUnsupported(
        request([
          { key: "toggle", type: "boolean" },
          { key: "value", type: "string", when: [{ key: "toggle", op: "eq", value: true }] },
        ]),
      ),
    ).toBeUndefined()
  })

  test("evaluates conditional fields and pattern constraints in the shared validator", () => {
    const form = request([
      { key: "toggle", type: "boolean", default: false },
      { key: "value", type: "string", pattern: "^a$", required: true, when: [{ key: "toggle", op: "eq", value: true }] },
      { key: "fallback", type: "string", default: "ok", required: true, when: [{ key: "toggle", op: "neq", value: true }] },
    ])
    let state = createFormBodyState(form)
    expect(formValidate(form, state)).toBeUndefined()
    expect(formAnswer(form, state)).toEqual({ toggle: false, fallback: "ok" })
    state = { ...state, answers: { ...state.answers, toggle: true } }
    state = formSetField(state, form, 1)
    state = formSetSelected(state, 0)
    state = formPick(state, form)
    state = formCommitInput(state, form, "abc")
    expect(state.error).toContain("pattern")
    state = { ...state, answers: { ...state.answers, value: "a" } }
    expect(formValidate(form, state)).toBeUndefined()
    expect(formAnswer(form, state)).toEqual({ toggle: true, value: "a" })
  })

  test("omits inactive conditional fields and does not reuse stale answers", () => {
    const form = request([
      { key: "toggle", type: "boolean", default: true },
      { key: "first", type: "string", default: "x", when: [{ key: "toggle", op: "eq", value: true }] },
      { key: "second", type: "string", default: "y", required: true, when: [{ key: "first", op: "eq", value: "x" }] },
    ])
    let state = createFormBodyState(form)
    expect(formAnswer(form, state)).toEqual({ toggle: true, first: "x", second: "y" })
    state = { ...state, answers: { ...state.answers, toggle: false } }
    expect(formActiveFields(form, state.answers).map((field) => field.key)).toEqual(["toggle"])
    expect(formValidate(form, state)).toBeUndefined()
    expect(formAnswer(form, state)).toEqual({ toggle: false })
  })

  test("keeps hidden field defaults out of interactive fields and includes them in answers", () => {
    const form = request([
      { key: "secret", type: "string", hidden: true, default: "token" },
      { key: "visible", type: "string", required: true },
    ])
    let state = createFormBodyState(form)
    expect(formActiveFields(form, state.answers).map((field) => field.key)).toEqual(["visible"])
    state = formCommitInput(state, form, "answer")
    expect(formValidate(form, state)).toBeUndefined()
    expect(formAnswer(form, state)).toEqual({ secret: "token", visible: "answer" })
  })

  test("multiselect custom editing starts empty and does not commit option labels", () => {
    const form = request([
      { key: "tags", type: "multiselect", options: [{ value: "a", label: "Alpha" }], custom: true, default: ["a"] },
    ])
    let state = createFormBodyState(form)
    state = formSetSelected(state, 1)
    state = formPick(state, form)
    expect(state.editing).toBe(true)
    expect(formInput(state, formCurrent(form, state))).toBe("")
    const committed = formCommitInput(state, form, "")
    expect(committed.editing).toBe(false)
    expect(formAnswer(form, committed)).toEqual({ tags: ["a"] })
  })

  test("reads a prototype-named conditional field draft as an own value", () => {
    const form = request([
      { key: "toggle", type: "boolean", default: true },
      { key: "constructor", type: "string", when: [{ key: "toggle", op: "eq", value: true }] },
    ])
    let state = createFormBodyState(form)
    state = formSetField(state, form, 1)
    state = formSetDraft(state, formCurrent(form, state), "")
    expect(formInput(state, formCurrent(form, state))).toBe("")
  })

  test("retains prototype-named keys and evaluates their dependent conditions", () => {
    const form = request([
      { key: "__proto__", type: "boolean", default: true },
      { key: "dependent", type: "string", default: "yes", when: [{ key: "__proto__", op: "eq", value: true }] },
    ])
    const state = createFormBodyState(form)
    expect(formActiveFields(form, state.answers).map((field) => field.key)).toEqual(["__proto__", "dependent"])
    expect(state.answers["__proto__"]).toBe(true)
    expect(state.answers.dependent).toBe("yes")
    expect(formAnswer(form, state)).toEqual({ ["__proto__"]: true, dependent: "yes" })
    expect(formValidate(form, state)).toBeUndefined()
  })

  test("treats inherited names on plain answer objects as unanswered", () => {
    const form = request([
      { key: "constructor", type: "boolean", hidden: true },
      { key: "dependent", type: "string", required: true, when: [{ key: "constructor", op: "neq", value: true }] },
    ])
    const state = createFormBodyState(form)
    expect(formActiveFields(form, state.answers).map((field) => field.key)).toEqual([])
    expect(formValidate(form, state)).toBeUndefined()
    expect(formAnswer(form, state)).toEqual({})
    expect(formActiveFields(form, {} as Record<string, never>).map((field) => field.key)).toEqual([])
    expect(formAnswer(form, { ...state, answers: {} as Record<string, never> })).toEqual({})
  })
})

test("hidden-only forms start with confirmation instead of an imagined text field", () => {
  const form = request([{ key: "secret", type: "string", hidden: true, default: "token" }])
  const state = createFormBodyState(form)
  expect(formActiveFields(form, state.answers)).toEqual([])
  expect(state.editing).toBe(false)
  expect(formConfirm(form, state)).toBe(true)
  expect(formAnswer(form, state)).toEqual({ secret: "token" })
})
