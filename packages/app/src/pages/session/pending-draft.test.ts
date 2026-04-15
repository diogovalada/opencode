import { describe, expect, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import { buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { fromRequestParts } from "./pending-draft"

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
        comment: "look here",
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
    expect(restored.context).toEqual(
      expect.arrayContaining([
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
          comment: "look here",
          commentID: "comment-1",
          commentOrigin: "review",
          preview: "preview lines",
        },
      ]),
    )
    expect(restored.comments).toEqual([
      {
        id: "comment-1",
        file: "src/review.ts",
        selection: { start: 10, end: 12 },
        comment: "look here",
        time: 42,
      },
    ])
  })
})
