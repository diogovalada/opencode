import { describe, expect, test } from "bun:test"
import { createPromptState, type Prompt } from "@/context/prompt"
import {
  composerEditAllowsAction,
  composerHasDraft,
  dispatchComposerEditLoad,
  enforceTextOnlyComposerEdit,
  releaseComposerEditDraft,
  sessionEditActive,
  type ComposerEditAction,
} from "@/components/prompt-input"
import { sessionEditMovedAway } from "@/pages/session/session-v2-edit"

describe("pending follow-up edit", () => {
  test("allows editing when the composer is empty", () => {
    expect(
      composerHasDraft({
        prompt: [{ type: "text", content: "", start: 0, end: 0 }],
        contextCount: 0,
      }),
    ).toBe(false)
  })

  test("preserves text and attachment drafts", () => {
    const prompts: Prompt[] = [
      [{ type: "text", content: "existing draft", start: 0, end: 14 }],
      [
        { type: "text", content: "", start: 0, end: 0 },
        { type: "image", id: "image-1", filename: "draft.png", mime: "image/png", dataUrl: "data:image/png;base64," },
      ],
    ]

    for (const prompt of prompts) {
      expect(composerHasDraft({ prompt, contextCount: 0 })).toBe(true)
    }
  })

  test("preserves context-only drafts", () => {
    expect(
      composerHasDraft({
        prompt: [{ type: "text", content: "", start: 0, end: 0 }],
        contextCount: 1,
      }),
    ).toBe(true)
  })

  test("keeps a legacy queued item when edit loading is blocked", () => {
    const calls: string[] = []
    const queued = ["legacy-1"]

    dispatchComposerEditLoad({
      blocked: true,
      onLoaded: () => {
        queued.splice(0)
        calls.push("loaded")
      },
      onCancel: () => calls.push("cancelled"),
    })

    expect(calls).toEqual(["cancelled"])
    expect(queued).toEqual(["legacy-1"])
  })

  test("removes a legacy queued item after edit loading succeeds", () => {
    const calls: string[] = []
    const queued = ["legacy-1"]

    dispatchComposerEditLoad({
      blocked: false,
      onLoaded: () => {
        queued.splice(0)
        calls.push("loaded")
      },
      onCancel: () => calls.push("cancelled"),
    })

    expect(calls).toEqual(["loaded"])
    expect(queued).toEqual([])
  })

  test("scopes active edit state to its session", () => {
    const edit = { sessionID: "session-a", id: "pending-1" }

    expect(sessionEditActive(edit, "session-a")).toBe(true)
    expect(sessionEditActive(edit, "session-b")).toBe(false)
    expect(sessionEditActive(edit, undefined)).toBe(false)
  })

  test("ends a pending edit after navigating away from its session", () => {
    const edit = { sessionID: "session-a", id: "pending-1" }

    expect(sessionEditMovedAway(edit, "session-a")).toBe(false)
    expect(sessionEditMovedAway(edit, "session-b")).toBe(true)
    expect(sessionEditMovedAway(edit, undefined)).toBe(true)
    expect(sessionEditMovedAway({}, "session-b")).toBe(false)
  })

  test("allows only text mutations while a pending item is being edited", () => {
    const nonText: ComposerEditAction[] = ["attachment", "reference", "command", "shell", "history"]

    expect(composerEditAllowsAction(true, "text")).toBe(true)
    for (const action of nonText) expect(composerEditAllowsAction(true, action)).toBe(false)
    for (const action of ["text", ...nonText]) expect(composerEditAllowsAction(false, action)).toBe(true)
  })

  test("normalizes structured parts and context to the persisted text-only edit shape", () => {
    const source = createPromptState()
    source.set([
      { type: "text", content: "check ", start: 0, end: 6 },
      { type: "file", path: "source.ts", content: "@source.ts", start: 6, end: 16 },
      { type: "image", id: "image-1", filename: "draft.png", mime: "image/png", dataUrl: "data:image/png;base64," },
    ])
    source.context.add({ type: "file", path: "context.ts" })

    expect(enforceTextOnlyComposerEdit(source.capture())).toBe(true)
    expect(source.current()).toEqual([{ type: "text", content: "check @source.ts", start: 0, end: 16 }])
    expect(source.context.items()).toEqual([])
    expect(enforceTextOnlyComposerEdit(source.capture())).toBe(false)
  })

  test("clears the captured edit draft on navigation without touching the destination draft", () => {
    const source = createPromptState()
    const destination = createPromptState()
    const pending = ["pending-1"]
    source.set([{ type: "text", content: "edited pending text", start: 0, end: 19 }])
    source.context.add({ type: "file", path: "source.ts" })
    destination.set([{ type: "text", content: "session B draft", start: 0, end: 15 }])

    expect(
      releaseComposerEditDraft({
        target: source.capture(),
        preserveDraft: false,
      }),
    ).toBe("cleared")

    expect(source.dirty()).toBe(false)
    expect(source.context.items()).toEqual([])
    expect(destination.current().map((part) => ("content" in part ? part.content : "")).join("")).toBe(
      "session B draft",
    )
    expect(pending).toEqual(["pending-1"])
  })

  test("preserves an edit draft when the pending item was consumed externally", () => {
    const source = createPromptState()
    let preserved = 0
    source.set([{ type: "text", content: "unfinished edit", start: 0, end: 15 }])

    expect(
      releaseComposerEditDraft({
        target: source.capture(),
        preserveDraft: true,
        onPreserved: () => preserved++,
      }),
    ).toBe("preserved")

    expect(source.current().map((part) => ("content" in part ? part.content : "")).join("")).toBe("unfinished edit")
    expect(preserved).toBe(1)
  })
})
