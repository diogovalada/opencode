import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionPromptInputMaterializer } from "@opencode-ai/core/session/prompt-input-materializer"
import { MCP } from "@/mcp"
import { PromptInputMaterializer } from "@/session/prompt-input-materializer"

const mcpLayer = Layer.succeed(
  MCP.Service,
  MCP.Service.of({
    status: () => Effect.succeed({}),
    clients: () => Effect.succeed({}),
    instructions: () => Effect.succeed([]),
    tools: () => Effect.succeed({}),
    prompts: () => Effect.succeed({}),
    resources: () => Effect.succeed({}),
    resourceTemplates: () => Effect.succeed({}),
    add: () => Effect.succeed({ status: { status: "disabled" as const } }),
    connect: () => Effect.void,
    disconnect: () => Effect.void,
    getPrompt: () => Effect.succeed(undefined),
    readResource: (clientName, resourceUri) => {
      const text = resourceUri.includes("large") ? `${"x".repeat(10 * 1024 * 1024)}x` : `content from ${clientName}`
      return Effect.succeed({
        contents: [
          {
            uri: resourceUri,
            mimeType: "text/plain",
            text,
          },
        ],
      } as any)
    },
    startAuth: () => Effect.die("unexpected MCP auth in prompt input materializer tests"),
    authenticate: () => Effect.die("unexpected MCP auth in prompt input materializer tests"),
    finishAuth: () => Effect.die("unexpected MCP auth in prompt input materializer tests"),
    removeAuth: () => Effect.void,
    supportsOAuth: () => Effect.succeed(false),
    hasStoredTokens: () => Effect.succeed(false),
    getAuthStatus: () => Effect.succeed("not_authenticated" as const),
  }),
)

const testLayer = LayerNode.compile(PromptInputMaterializer.node, [[MCP.node, mcpLayer]])

const materialize = (input: Parameters<SessionPromptInputMaterializer.Interface["materialize"]>[0]) =>
  Effect.runPromise(
    SessionPromptInputMaterializer.Service.use((service) => service.materialize(input)).pipe(Effect.provide(testLayer)),
  )

describe("PromptInputMaterializer", () => {
  test("materializes MCP resource attachments before durable prompt admission", async () => {
    const result = await materialize({
      text: "use this",
      files: [
        {
          uri: "mcp://server/context",
          mime: "text/plain",
          name: "context",
          source: {
            text: "@context",
            start: 0,
            end: 8,
            type: "resource",
            clientName: "server",
            uri: "mcp://server/context",
          },
        },
      ],
    })

    expect(result.text).toContain("use this")
    expect(result.text).toContain("Reading MCP resource: context (mcp://server/context)")
    expect(result.text).toContain("content from server")
    expect(result.files).toBeUndefined()
  })

  test("omits oversized MCP text resources before durable prompt admission", async () => {
    const result = await materialize({
      text: "use this",
      files: [
        {
          uri: "mcp://server/large",
          mime: "text/plain",
          name: "large resource",
          source: {
            text: "@large",
            start: 0,
            end: 6,
            type: "resource",
            clientName: "server",
            uri: "mcp://server/large",
          },
        },
      ],
    })

    expect(result.text).toContain("use this")
    expect(result.text).toContain("Text MCP resource omitted: mcp://server/large (11 MB) exceeds 10 MB")
    expect(result.text).not.toContain("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")
    expect(result.files).toBeUndefined()
  })

  test("materializes local text file attachments before durable prompt admission", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opencode-prompt-input-"))
    const file = path.join(dir, "context.ts")
    await writeFile(file, "line 1\nline 2\nline 3\n")
    const uri = pathToFileURL(file).href

    const result = await materialize({
      text: "use local file",
      files: [{ uri, name: "context.ts" }],
    })

    expect(result.text).toContain("use local file")
    expect(result.text).toContain(`Called the Read tool with the following input: ${JSON.stringify({ filePath: file })}`)
    expect(result.text).toContain("line 1\nline 2\nline 3")
    expect(result.files).toBeUndefined()
  })

  test("materializes selected local text file ranges", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opencode-prompt-input-"))
    const file = path.join(dir, "context.txt")
    await writeFile(file, "one\ntwo\nthree\nfour\n")
    const uri = `${pathToFileURL(file).href}?start=2&end=3`

    const result = await materialize({
      text: "use range",
      files: [{ uri, name: "context.txt" }],
    })

    expect(result.text).toContain("two\nthree")
    expect(result.text).not.toContain("one\n")
    expect(result.text).not.toContain("four")
    expect(result.files).toBeUndefined()
  })

  test("omits oversized local text attachments before durable prompt admission", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opencode-prompt-input-"))
    const file = path.join(dir, "large.txt")
    await writeFile(file, `${"x".repeat(10 * 1024 * 1024)}x`)

    const result = await materialize({
      text: "use large file",
      files: [{ uri: pathToFileURL(file).href, name: "large.txt" }],
    })

    expect(result.text).toContain("use large file")
    expect(result.text).toContain("large.txt (text/plain, 11 MB) exceeds 10 MB")
    expect(result.text).not.toContain("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")
    expect(result.files).toBeUndefined()
  })

  test("keeps local binary attachments as data URLs for provider lowering", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opencode-prompt-input-"))
    const file = path.join(dir, "pixel.png")
    await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const result = await materialize({
      text: "use image",
      files: [{ uri: pathToFileURL(file).href, mime: "image/png", name: "pixel.png" }],
    })

    expect(result.text).toContain("use image")
    expect(result.text).toContain("[Binary file attached: pixel.png (image/png)]")
    expect(result.files).toEqual([
      {
        uri: "data:image/png;base64,iVBORw==",
        mime: "image/png",
        name: "pixel.png",
        source: undefined,
      },
    ])
  })

  test("keeps non-text data URL attachments as attachments", async () => {
    const uri = "data:image/png;base64,iVBORw=="

    const result = await materialize({
      text: "use data url image",
      files: [{ uri, mime: "image/png", name: "pixel.png" }],
    })

    expect(result.text).toBe("use data url image")
    expect(result.files).toEqual([{ uri, mime: "image/png", name: "pixel.png" }])
  })
})
