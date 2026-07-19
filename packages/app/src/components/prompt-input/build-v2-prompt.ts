import type { PromptInput } from "@/context/backend"
import type { ContextItem, ImageAttachmentPart, Prompt } from "@/context/prompt"
import { buildRequestParts } from "./build-request-parts"

export function buildV2Prompt(input: {
  prompt: Prompt
  context: (ContextItem & { key: string })[]
  images: ImageAttachmentPart[]
  text: string
  sessionID: string
  messageID: string
  sessionDirectory: string
  agent: string
  model: { providerID: string; modelID: string }
  variant?: string
  delivery?: "steer" | "queue"
}): PromptInput {
  const { requestParts } = buildRequestParts(input)
  const text = requestParts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .filter(Boolean)
    .join("\n")

  return {
    sessionID: input.sessionID,
    id: input.messageID,
    text,
    files: requestParts.flatMap((part) => {
      if (part.type !== "file") return []
      const partSource = part.source
      const source = partSource?.text
      return [
        {
          uri: part.url,
          name: part.filename,
          mime: part.mime,
          source: source
            ? {
                text: source.value,
                start: source.start,
                end: source.end,
                path: partSource && "path" in partSource ? partSource.path : undefined,
              }
            : undefined,
        },
      ]
    }),
    agents: requestParts.flatMap((part) => {
      if (part.type !== "agent") return []
      return [
        {
          name: part.name,
          start: part.source?.start,
          end: part.source?.end,
          text: part.source?.value,
        },
      ]
    }),
    selection: {
      agent: input.agent,
      model: { providerID: input.model.providerID, id: input.model.modelID, variant: input.variant },
    },
    delivery: input.delivery,
  }
}
