import { describe, expect, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { fromRequestParts, toPendingDraft } from "./pending-draft"

describe("fromRequestParts", () => {
  test("restores prompt, context files, and structured comments from request parts", () => {
    const prompt: Prompt = [{ type: "text", content: "please review this", start: 0, end: 18 }]
    const context = [
      {
        key: "ctx:file",
        type: "file" as const,
        path: "src/app.ts",
        selection: {
          startLine: 3,
          endLine: 6,
          startChar: 0,
          endChar: 0,
        },
      },
      {
        key: "ctx:comment",
        type: "file" as const,
        path: "src/review.ts",
        selection: {
          startLine: 10,
          endLine: 12,
          startChar: 0,
          endChar: 0,
        },
        comment: "look here @src/other.ts",
        commentID: "comment-1",
        commentOrigin: "review" as const,
        preview: "preview lines",
      },
    ]

    const { requestParts } = buildRequestParts({
      prompt,
      context,
      images: [],
      text: "please review this",
      messageID: "message-1",
      sessionID: "session-1",
      sessionDirectory: "/repo",
    })

    const restored = fromRequestParts({
      parts: requestParts,
      directory: "/repo",
      attachmentName: "attachment",
      existingComments: [
        {
          id: "comment-1",
          file: "src/review.ts",
          selection: { start: 10, end: 12 },
          time: 42,
        },
      ],
    })

    expect(restored.prompt).toEqual(prompt)
    expect(restored.context).toEqual([
      {
        key: expect.any(String),
        type: "file",
        path: "/repo/src/app.ts",
        selection: {
          startLine: 3,
          endLine: 6,
          startChar: 0,
          endChar: 0,
        },
      },
      {
        key: expect.any(String),
        type: "file",
        path: "src/review.ts",
        selection: {
          startLine: 10,
          endLine: 12,
          startChar: 0,
          endChar: 0,
        },
        comment: "look here @src/other.ts",
        commentID: "comment-1",
        commentOrigin: "review",
        preview: "preview lines",
      },
    ])
    expect(restored.comments).toEqual([
      {
        id: "comment-1",
        file: "src/review.ts",
        selection: { start: 10, end: 12 },
        comment: "look here @src/other.ts",
        time: 42,
      },
    ])
  })

  test("preserves a separate context selection on the same file as a comment", () => {
    const prompt: Prompt = [{ type: "text", content: "check both ranges", start: 0, end: 17 }]
    const context = [
      {
        key: "ctx:comment",
        type: "file" as const,
        path: "src/review.ts",
        selection: {
          startLine: 10,
          endLine: 12,
          startChar: 0,
          endChar: 0,
        },
        comment: "review this range",
        commentID: "comment-2",
        commentOrigin: "review" as const,
        preview: "comment range",
      },
      {
        key: "ctx:selection",
        type: "file" as const,
        path: "src/review.ts",
        selection: {
          startLine: 20,
          endLine: 24,
          startChar: 0,
          endChar: 0,
        },
      },
    ]

    const { requestParts } = buildRequestParts({
      prompt,
      context,
      images: [],
      text: "check both ranges",
      messageID: "message-2",
      sessionID: "session-2",
      sessionDirectory: "/repo",
    })

    const restored = fromRequestParts({
      parts: requestParts,
      directory: "/repo",
      attachmentName: "attachment",
      existingComments: [
        {
          id: "comment-2",
          file: "src/review.ts",
          selection: { start: 10, end: 12 },
          time: 84,
        },
      ],
    })

    expect(restored.context).toEqual([
      {
        key: expect.any(String),
        type: "file",
        path: "src/review.ts",
        selection: {
          startLine: 10,
          endLine: 12,
          startChar: 0,
          endChar: 0,
        },
        comment: "review this range",
        commentID: "comment-2",
        commentOrigin: "review",
        preview: "comment range",
      },
      {
        key: expect.any(String),
        type: "file",
        path: "/repo/src/review.ts",
        selection: {
          startLine: 20,
          endLine: 24,
          startChar: 0,
          endChar: 0,
        },
      },
    ])
  })

  test("preserves command drafts while editing even if command names are not hydrated", () => {
    const draft = toPendingDraft({
      attachmentName: "attachment",
      commandNames: [],
      draft: {
        sessionID: "session-3",
        sessionDirectory: "/repo",
        prompt: [{ type: "text", content: "/review --fast", start: 0, end: 14 }],
        context: [],
        agent: "build",
        model: { providerID: "provider", modelID: "model" },
        pendingBaseDraft: {
          kind: "command",
          preview: "/review --fast",
          composer: {
            prompt: [{ type: "text", content: "/review --fast", start: 0, end: 14 }],
            context: [],
          },
          request: {
            command: "review",
            arguments: "--fast",
            parts: [],
          },
        },
      },
    })

    expect(draft.kind).toBe("command")
    if (draft.kind === "command") {
      expect(draft.request.command).toBe("review")
      expect(draft.request.arguments).toBe("--fast")
    }
  })
})
