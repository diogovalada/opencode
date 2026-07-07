import { Cause, Effect, Exit, Layer } from "effect"
import { extname, basename } from "path"
import { fileURLToPath } from "url"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { SessionPromptInputMaterializer } from "@opencode-ai/core/session/prompt-input-materializer"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { PromptInput } from "@opencode-ai/schema/prompt-input"
import { MCP } from "@/mcp"
import { decodeDataUrl } from "@/util/data-url"

const MAX_MCP_RESOURCE_BLOB_BYTES = 10 * 1024 * 1024
const MAX_MCP_RESOURCE_TEXT_BYTES = 10 * 1024 * 1024
const MAX_LOCAL_ATTACHMENT_BYTES = 10 * 1024 * 1024
const SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES = new Set([
  "application/pdf",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])
const SUPPORTED_LOCAL_ATTACHMENT_MIMES = SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES
const TEXTUAL_MIMES = new Set([
  "application/javascript",
  "application/json",
  "application/jsonc",
  "application/toml",
  "application/typescript",
  "application/xml",
  "application/x-sh",
  "application/x-yaml",
  "text/javascript",
  "text/jsx",
  "text/markdown",
  "text/mdx",
  "text/plain",
  "text/tsx",
  "text/typescript",
  "text/x-python",
  "text/yaml",
])
const TEXTUAL_EXTENSIONS = new Set([
  ".bash",
  ".bat",
  ".c",
  ".cmd",
  ".cpp",
  ".cs",
  ".css",
  ".cts",
  ".dockerignore",
  ".editorconfig",
  ".env",
  ".fish",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".java",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".kt",
  ".kts",
  ".less",
  ".lock",
  ".mjs",
  ".md",
  ".mdx",
  ".mts",
  ".php",
  ".ps1",
  ".py",
  ".rb",
  ".rs",
  ".sass",
  ".scala",
  ".scss",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
  ".zsh",
])

function mcpResourceBase64Size(value: string) {
  const trimmed = value.replace(/\s/g, "")
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding)
}

function formatMcpResourceBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

const formatBytes = formatMcpResourceBytes

function tooLargeMessage(name: string, mime: string, size: number, limit: number) {
  return `[File omitted: ${name} (${mime}, ${formatBytes(size)}) exceeds ${formatBytes(limit)}]`
}

function textByteLength(value: string) {
  return Buffer.byteLength(value, "utf8")
}

function isResourceAttachment(file: PromptInput.FileAttachment) {
  const source = file.source
  if (source?.type !== "resource" || !source.clientName || !source.uri) return
  return { clientName: source.clientName, uri: source.uri }
}

function isTextualFile(mime: string | undefined, filepath: string) {
  if (mime?.startsWith("text/")) return true
  if (mime && TEXTUAL_MIMES.has(mime)) return true
  const lower = filepath.toLowerCase()
  if (TEXTUAL_EXTENSIONS.has(extname(lower))) return true
  return TEXTUAL_EXTENSIONS.has(basename(lower))
}

function selectedLines(text: string, uri: string) {
  const url = new URL(uri)
  const start = url.searchParams.get("start")
  if (start === null) return text
  const offset = Math.max(Number.parseInt(start, 10) || 1, 1)
  const end = url.searchParams.get("end")
  const limit = end === null ? undefined : Math.max(Number.parseInt(end, 10) - offset + 1, 1)
  const lines = text.split(/\r?\n/)
  return lines.slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit).join("\n")
}

const layer = Layer.effect(
  SessionPromptInputMaterializer.Service,
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const fs = yield* FSUtil.Service

    const materializeFile = Effect.fn("SessionPromptInputMaterializer.materializeFile")(function* (
      file: PromptInput.FileAttachment,
    ) {
      const resource = isResourceAttachment(file)
      if (!resource) {
        if (!URL.canParse(file.uri)) return { text: [] as string[], files: [file] as PromptInput.FileAttachment[] }
        const url = new URL(file.uri)
        if (url.protocol === "data:") {
          const mime = file.uri.match(/^data:([^;,]+)[;,]/i)?.[1] ?? file.mime
          if (isTextualFile(mime, file.name ?? "")) {
            const decoded = decodeDataUrl(file.uri)
            const size = textByteLength(decoded)
            if (size > MAX_LOCAL_ATTACHMENT_BYTES) {
              return {
                text: [tooLargeMessage(file.name ?? "data URL", mime ?? "text/plain", size, MAX_LOCAL_ATTACHMENT_BYTES)],
                files: [],
              }
            }
            return { text: [decoded], files: [] }
          }
          return { text: [] as string[], files: [file] as PromptInput.FileAttachment[] }
        }
        if (url.protocol !== "file:") return { text: [] as string[], files: [file] as PromptInput.FileAttachment[] }

        const name = file.name ?? url.pathname
        const text: string[] = []
        const files: PromptInput.FileAttachment[] = []
        const filepath = fileURLToPath(url)
        const isDir = yield* fs.isDir(filepath).pipe(Effect.catch(() => Effect.succeed(false)))
        const mime = isDir ? "application/x-directory" : (file.mime ?? FSUtil.mimeType(filepath))
        const stat = isDir ? undefined : yield* fs.stat(filepath).pipe(Effect.exit)
        const fileSize =
          stat && Exit.isSuccess(stat) && stat.value.type === "File" ? Number(stat.value.size) : undefined

        if (isDir) {
          const entries = yield* fs.readDirectoryEntries(filepath).pipe(Effect.exit)
          text.push(`Called the Read tool with the following input: ${JSON.stringify({ filePath: filepath })}`)
          if (Exit.isSuccess(entries)) {
            text.push(
              entries.value.map((entry) => `${entry.type === "directory" ? "directory" : "file"} ${entry.name}`).join(
                "\n",
              ),
            )
          } else {
            const error = Cause.squash(entries.cause)
            const message = error instanceof Error ? error.message : String(error)
            text.push(`Read tool failed to read ${filepath} with the following error: ${message}`)
          }
          return { text, files }
        }

        if (isTextualFile(mime, filepath)) {
          if (fileSize !== undefined && fileSize > MAX_LOCAL_ATTACHMENT_BYTES) {
            text.push(`Called the Read tool with the following input: ${JSON.stringify({ filePath: filepath })}`)
            text.push(tooLargeMessage(name, mime, fileSize, MAX_LOCAL_ATTACHMENT_BYTES))
            return { text, files }
          }
          const content = yield* fs.readFileString(filepath).pipe(Effect.exit)
          text.push(`Called the Read tool with the following input: ${JSON.stringify({ filePath: filepath })}`)
          if (Exit.isSuccess(content)) {
            text.push(selectedLines(content.value, file.uri))
          } else {
            const error = Cause.squash(content.cause)
            const message = error instanceof Error ? error.message : String(error)
            text.push(`Read tool failed to read ${filepath} with the following error: ${message}`)
          }
          return { text, files }
        }

        if (fileSize !== undefined && fileSize > MAX_LOCAL_ATTACHMENT_BYTES) {
          text.push(`Called the Read tool with the following input: ${JSON.stringify({ filePath: filepath })}`)
          text.push(tooLargeMessage(name, mime, fileSize, MAX_LOCAL_ATTACHMENT_BYTES))
          return { text, files }
        }
        const bytes = yield* fs.readFile(filepath).pipe(Effect.exit)
        text.push(`Called the Read tool with the following input: ${JSON.stringify({ filePath: filepath })}`)
        if (Exit.isFailure(bytes)) {
          const error = Cause.squash(bytes.cause)
          const message = error instanceof Error ? error.message : String(error)
          text.push(`Read tool failed to read ${filepath} with the following error: ${message}`)
          return { text, files }
        }
        if (!SUPPORTED_LOCAL_ATTACHMENT_MIMES.has(mime)) {
          text.push(
            `[Binary file omitted: ${name} (${mime}, ${formatBytes(bytes.value.length)}) is not a supported attachment type]`,
          )
          return { text, files }
        }
        if (bytes.value.length > MAX_LOCAL_ATTACHMENT_BYTES) {
          text.push(
            `[Binary file omitted: ${name} (${mime}, ${formatBytes(bytes.value.length)}) exceeds ${formatBytes(MAX_LOCAL_ATTACHMENT_BYTES)}]`,
          )
          return { text, files }
        }
        text.push(`[Binary file attached: ${name} (${mime})]`)
        files.push({
          uri: `data:${mime};base64,${Buffer.from(bytes.value).toString("base64")}`,
          mime,
          name,
          source: file.source,
        })
        return { text, files }
      }

      const { clientName, uri } = resource
      const name = file.name ?? uri
      const text = [`Reading MCP resource: ${name} (${uri})`]
      const files: PromptInput.FileAttachment[] = []
      const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)

      if (Exit.isSuccess(exit)) {
        const content = exit.value
        if (!content) {
          text.push(`Failed to read MCP resource ${name}: Resource not found: ${clientName}/${uri}`)
          return { text, files }
        }
        const items = Array.isArray(content.contents) ? content.contents : [content.contents]
        for (const item of items) {
          if (!item || typeof item !== "object") continue
          if ("text" in item && typeof item.text === "string" && item.text) {
            const size = textByteLength(item.text)
            if (size > MAX_MCP_RESOURCE_TEXT_BYTES) {
              const filename = "uri" in item && typeof item.uri === "string" ? item.uri : name
              text.push(
                `[Text MCP resource omitted: ${filename ?? uri} (${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_TEXT_BYTES)}]`,
              )
              continue
            }
            text.push(item.text)
            continue
          }
          if (!("blob" in item) || typeof item.blob !== "string" || !item.blob) continue

          const mime = "mimeType" in item && typeof item.mimeType === "string" ? item.mimeType : file.mime
          const filename = "uri" in item && typeof item.uri === "string" ? item.uri : name
          const size = mcpResourceBase64Size(item.blob)
          if (!SUPPORTED_MCP_RESOURCE_ATTACHMENT_MIMES.has(mime ?? "")) {
            text.push(
              `[Binary MCP resource omitted: ${filename ?? uri} (${mime ?? "application/octet-stream"}, ${formatMcpResourceBytes(size)}) is not a supported attachment type]`,
            )
            continue
          }
          if (size > MAX_MCP_RESOURCE_BLOB_BYTES) {
            text.push(
              `[Binary MCP resource omitted: ${filename ?? uri} (${mime}, ${formatMcpResourceBytes(size)}) exceeds ${formatMcpResourceBytes(MAX_MCP_RESOURCE_BLOB_BYTES)}]`,
            )
            continue
          }
          text.push(`[Binary MCP resource attached: ${filename ?? uri} (${mime})]`)
          files.push({
            uri: `data:${mime};base64,${item.blob}`,
            mime,
            name: filename,
          })
        }
      } else {
        const error = Cause.squash(exit.cause)
        yield* Effect.logError("failed to read MCP resource", { error, clientName, uri })
        const message = error instanceof Error ? error.message : String(error)
        text.push(`Failed to read MCP resource ${name}: ${message}`)
      }

      return { text, files }
    })

    return SessionPromptInputMaterializer.Service.of({
      materialize: Effect.fn("SessionPromptInputMaterializer.materialize")(function* (input) {
        const files = input.files ?? []
        const materialized = yield* Effect.forEach(files, materializeFile)
        const textBlocks = [input.text, ...materialized.flatMap((item) => item.text)].filter((text) => text.length > 0)
        const nextFiles = materialized.flatMap((item) => item.files)
        return {
          text: textBlocks.join("\n\n"),
          ...(nextFiles.length === 0 ? {} : { files: nextFiles }),
          ...(input.agents === undefined ? {} : { agents: input.agents }),
        }
      }),
    })
  }),
)

export const node = makeGlobalNode({
  service: SessionPromptInputMaterializer.Service,
  layer,
  deps: [MCP.node, FSUtil.node],
})

export * as PromptInputMaterializer from "./prompt-input-materializer"
