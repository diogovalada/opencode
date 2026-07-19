import type { Agent, Project, ProviderListResponse } from "@opencode-ai/sdk/v2/client"
import { NormalizedProviderListResponse } from "@opencode-ai/session-ui/context"
import type { AppAgent, ProviderCatalog } from "../backend"
export { pathKey as directoryKey, type PathKey as DirectoryKey } from "@/utils/path-key"

export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function isAgent(input: unknown): input is Agent {
  if (!input || typeof input !== "object") return false
  const item = input as { name?: unknown; mode?: unknown }
  if (typeof item.name !== "string") return false
  return item.mode === "subagent" || item.mode === "primary" || item.mode === "all"
}

export function normalizeAgentList(input: unknown): Agent[] {
  if (Array.isArray(input)) return input.filter(isAgent)
  if (isAgent(input)) return [input]
  if (!input || typeof input !== "object") return []
  return Object.values(input).filter(isAgent)
}

export function normalizeAgentCatalog(input: readonly AppAgent[]): Agent[] {
  return input.map((agent) => ({
    name: agent.id,
    description: agent.description,
    mode: agent.mode,
    hidden: agent.hidden,
    color: agent.color,
    permission: [],
    options: {},
    model: agent.model && {
      modelID: agent.model.id,
      providerID: agent.model.providerID,
    },
    variant: agent.model?.variant,
  }))
}

export function normalizeProviderList(input: ProviderListResponse): NormalizedProviderListResponse {
  return {
    ...input,
    all: new Map(
      input.all.map(
        (provider) =>
          [
            provider.id,
            {
              ...provider,
              models: Object.fromEntries(
                Object.entries(provider.models).filter(([, info]) => info.status !== "deprecated"),
              ),
            },
          ] as const,
      ),
    ),
  }
}

export function normalizeProviderCatalog(input: ProviderCatalog): NormalizedProviderListResponse {
  return {
    all: new Map(
      [...input.providers].map(([id, provider]) => [
        id,
        {
          id: provider.id,
          name: provider.name,
          source: "api" as const,
          env: [],
          options: {},
          models: Object.fromEntries(
            Object.entries(provider.models).map(([modelID, model]) => {
              const output = model.capabilities.output
              return [
                modelID,
                {
                  id: model.id,
                  providerID: model.providerID,
                  api: { id: model.apiID ?? model.id, url: "", npm: model.package ?? "" },
                  name: model.name,
                  family: model.family,
                  capabilities: {
                    temperature: false,
                    reasoning: model.capabilities.reasoning,
                    attachment: Object.entries(model.capabilities.input).some(
                      ([type, enabled]) => type !== "text" && enabled,
                    ),
                    toolcall: model.capabilities.tools ?? true,
                    input: model.capabilities.input,
                    output: output ?? { text: true, audio: false, image: false, video: false, pdf: false },
                    interleaved: false,
                  },
                  cost: {
                    input: model.cost?.input ?? 0,
                    output: model.cost?.output ?? 0,
                    cache: { read: model.cost?.cacheRead ?? 0, write: model.cost?.cacheWrite ?? 0 },
                    tiers: model.cost?.tiers?.map((tier) => ({
                      input: tier.input,
                      output: tier.output,
                      cache: { read: tier.cacheRead, write: tier.cacheWrite },
                      tier: { type: "context" as const, size: tier.context },
                    })),
                  },
                  limit: {
                    context: model.limit.context,
                    input: model.limit.input,
                    output: model.limit.output ?? 0,
                  },
                  status: model.status ?? "active",
                  options: { ...(model.settings ?? {}) },
                  headers: { ...(model.headers ?? {}) },
                  release_date: model.releaseDate ?? "",
                  variants: model.variants as Record<string, Record<string, unknown>> | undefined,
                },
              ]
            }),
          ),
        },
      ]),
    ),
    connected: [...input.connected],
    default: { ...input.defaults },
  }
}

export function sanitizeProject(project: Project) {
  if (!project.icon?.url && !project.icon?.override) return project
  return {
    ...project,
    icon: {
      ...project.icon,
      url: undefined,
      override: undefined,
    },
  }
}
