import { describe, expect, test } from "bun:test"
import type { Agent } from "@opencode-ai/sdk/v2/client"
import { directoryKey, normalizeAgentCatalog, normalizeAgentList, normalizeProviderCatalog } from "./utils"

const agent = (name = "build") =>
  ({
    name,
    mode: "primary",
    permission: {},
    options: {},
  }) as Agent

describe("normalizeAgentList", () => {
  test("keeps array payloads", () => {
    expect(normalizeAgentList([agent("build"), agent("docs")])).toEqual([agent("build"), agent("docs")])
  })

  test("wraps a single agent payload", () => {
    expect(normalizeAgentList(agent("docs"))).toEqual([agent("docs")])
  })

  test("extracts agents from keyed objects", () => {
    expect(
      normalizeAgentList({
        build: agent("build"),
        docs: agent("docs"),
      }),
    ).toEqual([agent("build"), agent("docs")])
  })

  test("drops invalid payloads", () => {
    expect(normalizeAgentList({ name: "AbortError" })).toEqual([])
    expect(normalizeAgentList([{ name: "build" }, agent("docs")])).toEqual([agent("docs")])
  })
})

describe("normalizeAgentCatalog", () => {
  test("preserves the agent metadata consumed by the existing controls", () => {
    expect(
      normalizeAgentCatalog([
        {
          id: "build",
          name: "Build",
          description: "Build agent",
          mode: "primary",
          hidden: false,
          color: "#ff0000",
          model: { id: "north", providerID: "opencode", variant: "high" },
        },
      ]),
    ).toEqual([
      {
        name: "build",
        description: "Build agent",
        mode: "primary",
        hidden: false,
        color: "#ff0000",
        permission: [],
        options: {},
        model: { modelID: "north", providerID: "opencode" },
        variant: "high",
      },
    ])
  })
})

describe("directoryKey", () => {
  test("normalizes slashes", () => {
    expect(String(directoryKey("C:\\Repos\\sst\\opencode"))).toBe("C:/Repos/sst/opencode")
    expect(String(directoryKey("C:/Repos/sst/opencode"))).toBe("C:/Repos/sst/opencode")
  })

  test("preserves backslashes in posix paths", () => {
    expect(String(directoryKey("/tmp/foo\\bar"))).toBe("/tmp/foo\\bar")
  })

  test("trims trailing slashes without breaking roots", () => {
    expect(String(directoryKey("C:/Repos/sst/opencode/"))).toBe("C:/Repos/sst/opencode")
    expect(String(directoryKey("C:/"))).toBe("C:/")
    expect(String(directoryKey("/"))).toBe("/")
  })
})

describe("normalizeProviderCatalog", () => {
  test("preserves the model metadata consumed by the existing selector", () => {
    const result = normalizeProviderCatalog({
      providers: new Map([
        [
          "opencode",
          {
            id: "opencode",
            name: "OpenCode",
            models: {
              north: {
                id: "north",
                apiID: "north-api",
                providerID: "opencode",
                name: "North",
                family: "north",
                package: "@ai-sdk/openai-compatible",
                settings: { baseURL: "https://example.test" },
                headers: { "x-test": "yes" },
                status: "active",
                releaseDate: "2026-07-01",
                cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
                capabilities: {
                  reasoning: true,
                  tools: true,
                  input: { text: true, image: true, audio: false, video: false, pdf: false },
                  output: { text: true, image: false, audio: false, video: false, pdf: false },
                },
                limit: { context: 200_000, output: 32_000 },
                variants: { high: { reasoningEffort: "high" } },
              },
            },
          },
        ],
      ]),
      connected: ["opencode"],
      defaults: { opencode: "north" },
    })

    const model = result.all.get("opencode")?.models.north
    expect(result.connected).toEqual(["opencode"])
    expect(result.default).toEqual({ opencode: "north" })
    expect(model?.api).toEqual({ id: "north-api", url: "", npm: "@ai-sdk/openai-compatible" })
    expect(model?.capabilities.reasoning).toBeTrue()
    expect(model?.capabilities.attachment).toBeTrue()
    expect(model?.cost).toEqual({ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } })
    expect(model?.release_date).toBe("2026-07-01")
    expect(model?.variants).toEqual({ high: { reasoningEffort: "high" } })
  })
})
