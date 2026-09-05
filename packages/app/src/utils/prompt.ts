import type {
  AgentPart as MessageAgentPart,
  FilePart,
  Part,
  PromptInput,
  PromptInputFileAttachment,
  TextPart,
} from "@opencode-ai/sdk/v2"
import type { AgentPart, ContextItem, FileAttachmentPart, ImageAttachmentPart, Prompt } from "@/context/prompt"

type Inline =
  | {
      type: "file"
      start: number
      end: number
      value: string
      path: string
      mime?: string
      filename?: string
      url?: string
      source?: FileAttachmentPart["source"]
      selection?: {
        startLine: number
        endLine: number
        startChar: number
        endChar: number
      }
    }
  | {
      type: "agent"
      start: number
      end: number
      value: string
      name: string
    }

function selectionFromFileUrl(url: string): Extract<Inline, { type: "file" }>["selection"] {
  const queryIndex = url.indexOf("?")
  if (queryIndex === -1) return undefined
  const params = new URLSearchParams(url.slice(queryIndex + 1))
  const startLine = Number(params.get("start"))
  const endLine = Number(params.get("end"))
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return undefined
  return {
    startLine,
    endLine,
    startChar: 0,
    endChar: 0,
  }
}

function pathFromFileUri(uri: string) {
  if (!uri.startsWith("file://")) return
  try {
    let path = decodeURIComponent(new URL(uri).pathname)
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
    return path
  } catch {
    return
  }
}

function promptInputFilePath(file: Pick<PromptInputFileAttachment, "uri" | "name">) {
  return pathFromFileUri(file.uri) ?? file.name ?? file.uri
}

type PromptContextItem = ContextItem & { key: string }

function promptContextItem(input: ContextItem): PromptContextItem {
  const start = input.selection?.startLine
  const end = input.selection?.endLine
  return { ...input, key: `${input.type}:${input.path}:${start}:${end}` }
}

function textPartValue(parts: Part[]) {
  const candidates = parts
    .filter((part): part is TextPart => part.type === "text")
    .filter((part) => !part.synthetic && !part.ignored)
  return candidates.reduce((best: TextPart | undefined, part) => {
    if (!best) return part
    if (part.text.length > best.text.length) return part
    return best
  }, undefined)
}

function promptFromInline(text: string, inline: Inline[], images: ImageAttachmentPart[]): Prompt {
  inline.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start
    return a.end - b.end
  })

  const result: Prompt = []
  let position = 0
  let cursor = 0

  const pushText = (content: string) => {
    if (!content) return
    result.push({
      type: "text",
      content,
      start: position,
      end: position + content.length,
    })
    position += content.length
  }

  const pushFile = (item: Extract<Inline, { type: "file" }>) => {
    const content = item.value
    const attachment: FileAttachmentPart = {
      type: "file",
      path: item.path,
      content,
      start: position,
      end: position + content.length,
      selection: item.selection,
      mime: item.mime,
      filename: item.filename,
      url: item.url,
      source: item.source,
    }
    result.push(attachment)
    position += content.length
  }

  const pushAgent = (item: Extract<Inline, { type: "agent" }>) => {
    const content = item.value
    const mention: AgentPart = {
      type: "agent",
      name: item.name,
      content,
      start: position,
      end: position + content.length,
    }
    result.push(mention)
    position += content.length
  }

  for (const item of inline) {
    if (item.start < 0 || item.end < item.start) continue

    const expected = item.value
    if (!expected) continue

    const mismatch = item.end > text.length || item.start < cursor || text.slice(item.start, item.end) !== expected
    const start = mismatch ? text.indexOf(expected, cursor) : item.start
    if (start === -1) continue
    const end = mismatch ? start + expected.length : item.end

    pushText(text.slice(cursor, start))

    if (item.type === "file") pushFile(item)
    if (item.type === "agent") pushAgent(item)

    cursor = end
  }

  pushText(text.slice(cursor))

  if (result.length === 0) {
    result.push({ type: "text", content: "", start: 0, end: 0 })
  }

  if (images.length === 0) return result
  return [...result, ...images]
}

/**
 * Extract prompt content from message parts for restoring into the prompt input.
 * This is used by undo to restore the original user prompt.
 */
export function extractPromptFromParts(parts: Part[], opts?: { directory?: string; attachmentName?: string }): Prompt {
  const textPart = textPartValue(parts)
  const text = textPart?.text ?? ""
  const directory = opts?.directory
  const attachmentName = opts?.attachmentName ?? "attachment"

  const toRelative = (path: string) => {
    if (!directory) return path

    const prefix = directory.endsWith("/") ? directory : directory + "/"
    if (path.startsWith(prefix)) return path.slice(prefix.length)

    if (path.startsWith(directory)) {
      const next = path.slice(directory.length)
      if (next.startsWith("/")) return next.slice(1)
      return next
    }

    return path
  }

  const inline: Inline[] = []
  const images: ImageAttachmentPart[] = []

  for (const part of parts) {
    if (part.type === "file") {
      const filePart = part as FilePart
      const sourceText = filePart.source?.text
      if (sourceText) {
        const value = sourceText.value
        const start = sourceText.start
        const end = sourceText.end
        let path = value
        if (value.startsWith("@")) path = value.slice(1)
        if (!value.startsWith("@") && filePart.source && "path" in filePart.source) {
          path = filePart.source.path
        }
      inline.push({
        type: "file",
        start,
        end,
        value,
        path: toRelative(path),
        mime: filePart.mime,
        filename: filePart.filename,
        url: filePart.url,
        selection: selectionFromFileUrl(filePart.url),
      })
      continue
      }

      if (filePart.url.startsWith("data:")) {
        images.push({
          type: "image",
          id: filePart.id,
          filename: filePart.filename ?? attachmentName,
          mime: filePart.mime,
          dataUrl: filePart.url,
        })
      }
    }

    if (part.type === "agent") {
      const agentPart = part as MessageAgentPart
      const source = agentPart.source
      if (!source) continue
      inline.push({
        type: "agent",
        start: source.start,
        end: source.end,
        value: source.value,
        name: agentPart.name,
      })
    }
  }

  return promptFromInline(text, inline, images)
}

export function extractPromptFromPromptInput(
  input: PromptInput,
  opts?: { attachmentName?: string },
): { prompt: Prompt; context: PromptContextItem[] } {
  const inline: Inline[] = []
  const images: ImageAttachmentPart[] = []
  const context: PromptContextItem[] = []
  const attachmentName = opts?.attachmentName ?? "attachment"

  for (const file of input.files ?? []) {
    const source = file.source
    if (source) {
      const value = source.text
      const resource =
        source.type === "resource"
          ? {
              type: "resource" as const,
              clientName: source.clientName ?? "",
              uri: source.uri ?? file.uri,
              text: {
                value,
                start: source.start,
                end: source.end,
              },
            }
          : undefined
      inline.push({
        type: "file",
        start: source.start,
        end: source.end,
        value,
        path: source.type === "resource" ? (file.name ?? file.uri) : value.startsWith("@") ? value.slice(1) : promptInputFilePath(file),
        mime: file.mime,
        filename: file.name,
        url: file.uri,
        source: resource,
        selection: selectionFromFileUrl(file.uri),
      })
      continue
    }

    if (file.uri.startsWith("data:")) {
      images.push({
        type: "image",
        id: file.uri,
        filename: file.name ?? attachmentName,
        mime: file.mime ?? "application/octet-stream",
        dataUrl: file.uri,
      })
      continue
    }

    context.push(
      promptContextItem({
        type: "file",
        path: promptInputFilePath(file),
        selection: selectionFromFileUrl(file.uri),
      }),
    )
  }

  for (const agent of input.agents ?? []) {
    const source = agent.source
    if (!source) continue
    inline.push({
      type: "agent",
      start: source.start,
      end: source.end,
      value: source.text,
      name: agent.name,
    })
  }

  return { prompt: promptFromInline(input.text, inline, images), context }
}
