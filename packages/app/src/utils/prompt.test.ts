import { describe, expect, test } from "bun:test"
import type { Part, PromptInput } from "@opencode-ai/sdk/v2"
import { buildPromptInput } from "@/components/prompt-input/build-request-parts"
import { extractPromptFromParts, extractPromptFromPromptInput } from "./prompt"

describe("extractPromptFromParts", () => {
  test("restores multiple uploaded attachments", () => {
    const parts = [
      {
        id: "text_1",
        type: "text",
        text: "check these",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
      {
        id: "file_1",
        type: "file",
        mime: "image/png",
        url: "data:image/png;base64,AAA",
        filename: "a.png",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
      {
        id: "file_2",
        type: "file",
        mime: "application/pdf",
        url: "data:application/pdf;base64,BBB",
        filename: "b.pdf",
        sessionID: "ses_1",
        messageID: "msg_1",
      },
    ] satisfies Part[]

    const result = extractPromptFromParts(parts)

    expect(result).toHaveLength(3)
    expect(result[0]).toMatchObject({ type: "text", content: "check these" })
    expect(result.slice(1)).toMatchObject([
      { type: "image", filename: "a.png", mime: "image/png", dataUrl: "data:image/png;base64,AAA" },
      { type: "image", filename: "b.pdf", mime: "application/pdf", dataUrl: "data:application/pdf;base64,BBB" },
    ])
  })
})

describe("extractPromptFromPromptInput", () => {
  test("round-trips inline file and agent mentions without duplicating text", () => {
    const input: PromptInput = {
      text: "review @src/foo.ts with @planner",
      files: [
        {
          uri: "file:///repo/src/foo.ts",
          name: "foo.ts",
          source: { text: "@src/foo.ts", start: 7, end: 18 },
        },
      ],
      agents: [{ name: "planner", source: { text: "@planner", start: 24, end: 32 } }],
    }

    const result = extractPromptFromPromptInput(input)

    expect(result.context).toEqual([])
    expect(result.prompt.map((part) => ("content" in part ? part.content : "")).join("")).toBe(input.text)

    const roundTrip = buildPromptInput({
      prompt: result.prompt,
      context: result.context,
      images: [],
      text: result.prompt.map((part) => ("content" in part ? part.content : "")).join(""),
      sessionDirectory: "/repo",
    })

    expect(roundTrip.text).toBe(input.text)
    expect(roundTrip.files).toHaveLength(1)
    expect(roundTrip.files?.[0]?.source).toEqual(input.files?.[0]?.source)
    expect(roundTrip.agents).toEqual(input.agents)
  })

  test("restores resource, image, and detached file attachments without empty inline pills", () => {
    const input: PromptInput = {
      text: "use @resource",
      files: [
        {
          uri: "mcp://client/resource",
          name: "resource",
          mime: "application/json",
          source: {
            text: "@resource",
            start: 4,
            end: 13,
            type: "resource",
            clientName: "client",
            uri: "mcp://client/resource",
          },
        },
        {
          uri: "data:image/png;base64,AAA",
          name: "a.png",
          mime: "image/png",
        },
        {
          uri: "file:///repo/notes.md",
          name: "notes.md",
        },
      ],
    }

    const result = extractPromptFromPromptInput(input)

    expect(result.prompt.map((part) => ("content" in part ? part.content : "")).join("")).toBe(input.text)
    expect(result.prompt.find((part) => part.type === "file")).toMatchObject({
      type: "file",
      content: "@resource",
      source: {
        type: "resource",
        clientName: "client",
        uri: "mcp://client/resource",
      },
    })
    expect(result.prompt.find((part) => part.type === "image")).toMatchObject({
      type: "image",
      filename: "a.png",
      mime: "image/png",
      dataUrl: "data:image/png;base64,AAA",
    })
    expect(result.context).toEqual([
      { type: "file", path: "/repo/notes.md", selection: undefined, key: "file:/repo/notes.md:undefined:undefined" },
    ])
  })
})
