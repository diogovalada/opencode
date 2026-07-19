import { describe, expect, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import { composerHasDraft, dispatchComposerEditLoad, sessionEditActive } from "@/components/prompt-input"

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
})
