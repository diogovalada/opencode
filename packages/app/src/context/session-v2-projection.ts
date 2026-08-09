import type { AssistantMessage, Message, Part, SessionStatus, UserMessage } from "@opencode-ai/sdk/v2"
import type { AppClient, AppEvent, FileSource, TimelineContent, TimelineItem, ToolState } from "./backend"

export const DEFAULT_SESSION_V2_PROJECTION_LIMIT = 200

type UserTimelineItem = Extract<TimelineItem, { readonly type: "user" }>
type AssistantTimelineItem = Extract<TimelineItem, { readonly type: "assistant" }>
type ShellTimelineItem = Extract<TimelineItem, { readonly type: "shell" }>
type VisibleTimelineItem = UserTimelineItem | AssistantTimelineItem

export type SessionV2Projection = {
  readonly sessionID: string
  readonly limit: number
  readonly items: readonly VisibleTimelineItem[]
  readonly messages: Message[]
  readonly parts: Part[]
  readonly status: SessionStatus
}

export type SessionV2ProjectionPage = {
  readonly projection: SessionV2Projection
  readonly previous?: string
  readonly next?: string
}

export function createSessionV2Projection(input: {
  sessionID: string
  limit?: number
  items?: readonly TimelineItem[]
  status?: SessionStatus
}): SessionV2Projection {
  const limit = projectionLimit(input.limit)
  return buildProjection(
    input.sessionID,
    normalizeItems(input.sessionID, input.items ?? [], limit),
    input.status ?? { type: "idle" },
    limit,
  )
}

export function projectSessionV2Timeline(input: {
  sessionID: string
  items: readonly TimelineItem[]
  limit?: number
  status?: SessionStatus
}) {
  return createSessionV2Projection(input)
}

export function replaceSessionV2ProjectionHistory(
  projection: SessionV2Projection,
  items: readonly TimelineItem[],
): SessionV2Projection {
  return buildProjection(
    projection.sessionID,
    normalizeItems(projection.sessionID, items, projection.limit),
    projection.status,
    projection.limit,
  )
}

export function mergeSessionV2ProjectionHistory(
  projection: SessionV2Projection,
  items: readonly TimelineItem[],
): SessionV2Projection {
  const older = historyItems(projection.sessionID, items)
  return buildProjection(
    projection.sessionID,
    stableItems(projection.sessionID, [...older, ...projection.items]),
    projection.status,
    projection.limit,
  )
}

export async function loadSessionV2ProjectionPage(input: {
  client: AppClient
  projection: SessionV2Projection
  cursor?: string
  signal?: AbortSignal
}): Promise<SessionV2ProjectionPage> {
  const page = await input.client.common.sessions.history(
    {
      sessionID: input.projection.sessionID,
      limit: input.projection.limit,
      cursor: input.cursor,
    },
    { signal: input.signal },
  )
  return {
    projection: input.cursor
      ? mergeSessionV2ProjectionHistory(input.projection, page.items)
      : replaceSessionV2ProjectionHistory(input.projection, page.items),
    previous: page.previous,
    next: page.next,
  }
}

export function reduceSessionV2Projection(projection: SessionV2Projection, event: AppEvent): SessionV2Projection {
  if (event.type === "timeline.updated" || event.type === "session.pending.promoted") {
    if (event.item.sessionID !== projection.sessionID) return projection
    const updated = projectedItems(event.item)
    if (updated.length === 0) return projection
    const ids = new Set(updated.map((item) => item.id))
    const index = projection.items.findIndex((item) => ids.has(item.id))
    const items: VisibleTimelineItem[] =
      index === -1
        ? [...projection.items, ...updated]
        : projection.items.flatMap((item, itemIndex) => {
            if (itemIndex === index) return updated
            if (ids.has(item.id)) return []
            return [item]
          })
    return buildProjection(
      projection.sessionID,
      stableItems(projection.sessionID, items),
      projection.status,
      projection.limit,
    )
  }
  if (event.type === "timeline.removed") {
    if (event.sessionID !== projection.sessionID) return projection
    const ids = new Set([event.itemID, shellUserID(event.itemID), shellAssistantID(event.itemID)])
    if (!projection.items.some((item) => ids.has(item.id))) return projection
    return buildProjection(
      projection.sessionID,
      projection.items.filter((item) => !ids.has(item.id)),
      projection.status,
      projection.limit,
    )
  }
  if (event.type !== "session.activity" || event.sessionID !== projection.sessionID) return projection
  const status = sessionStatus(event.activity)
  if (sameStatus(status, projection.status)) return projection
  return { ...projection, status }
}

export function groupSessionV2Parts(parts: readonly Part[]) {
  return parts.reduce<Record<string, Part[]>>((result, part) => {
    const current = result[part.messageID]
    if (current) current.push(part)
    if (!current) result[part.messageID] = [part]
    return result
  }, {})
}

function buildProjection(
  sessionID: string,
  items: readonly VisibleTimelineItem[],
  status: SessionStatus,
  limit: number,
): SessionV2Projection {
  const parentByAssistant = new Map<string, string>()
  items.reduce<string | undefined>((parentID, item) => {
    if (item.type === "user") return item.id
    const parent = item.parentID ?? parentID
    if (parent) parentByAssistant.set(item.id, parent)
    return parentID
  }, undefined)

  const messages: Message[] = []
  const parts: Part[] = []
  for (const item of items) {
    if (item.type === "user") {
      messages.push(toUserMessage(item))
      parts.push(...toParts(item))
      continue
    }
    const parentID = parentByAssistant.get(item.id)
    if (!parentID) continue
    messages.push(toAssistantMessage(item, parentID))
    parts.push(...toParts(item))
  }

  return {
    sessionID,
    limit,
    items,
    messages,
    parts,
    status,
  }
}

function toUserMessage(item: UserTimelineItem): UserMessage {
  return {
    id: item.id,
    sessionID: item.sessionID,
    role: "user",
    time: { created: item.created },
    agent: item.agent ?? "",
    model: {
      providerID: item.model?.providerID ?? "",
      modelID: item.model?.id ?? "",
      variant: item.model?.variant,
    },
  }
}

function toAssistantMessage(
  item: AssistantTimelineItem,
  parentID: string,
): AssistantMessage {
  return {
    id: item.id,
    sessionID: item.sessionID,
    role: "assistant",
    time: { created: item.created, completed: item.completed },
    parentID,
    modelID: item.model?.id ?? "",
    providerID: item.model?.providerID ?? "",
    mode: item.agent ?? "",
    agent: item.agent ?? "",
    path: { cwd: "", root: "" },
    cost: 0,
    tokens: item.tokens
      ? {
          input: item.tokens.input,
          output: item.tokens.output,
          reasoning: item.tokens.reasoning,
          cache: { read: item.tokens.cache.read, write: item.tokens.cache.write },
        }
      : { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    variant: item.model?.variant,
    error: item.error === undefined ? undefined : toAssistantError(item.error),
  }
}

function toParts(item: VisibleTimelineItem): Part[] {
  return item.content.flatMap((content): Part[] => {
    if (content.type === "text")
      return [
        {
          id: content.id,
          sessionID: item.sessionID,
          messageID: item.id,
          type: "text",
          text: content.text,
          synthetic: content.synthetic,
          ignored: content.ignored,
          metadata: content.metadata && { ...content.metadata },
        },
      ]
    if (content.type === "reasoning")
      return [
        {
          id: content.id,
          sessionID: item.sessionID,
          messageID: item.id,
          type: "reasoning",
          text: content.text,
          time: { start: item.created, end: item.type === "assistant" ? item.completed : undefined },
        },
      ]
    if (content.type === "file") return [toFilePart(item, content)]
    if (content.type === "agent")
      return [
        {
          id: content.id,
          sessionID: item.sessionID,
          messageID: item.id,
          type: "agent",
          name: content.name,
          source: content.source && {
            value: content.source.text,
            start: content.source.start,
            end: content.source.end,
          },
        },
      ]
    return [toToolPart(item, content)]
  })
}

function toFilePart(item: VisibleTimelineItem, content: Extract<TimelineContent, { type: "file" }>): Part {
  return {
    id: content.id,
    sessionID: item.sessionID,
    messageID: item.id,
    type: "file",
    mime: content.mime ?? dataMime(content.uri) ?? "text/plain",
    filename: content.name,
    url: content.uri,
    source: content.source && toFileSource(content.source),
  }
}

function toFileSource(source: FileSource) {
  const text = { value: source.text.text, start: source.text.start, end: source.text.end }
  if (source.type === "resource") return { type: source.type, clientName: source.clientName, uri: source.uri, text }
  return { type: "file" as const, path: source.path, text }
}

function toToolPart(item: VisibleTimelineItem, content: Extract<TimelineContent, { type: "tool" }>): Part {
  return {
    id: content.id,
    sessionID: item.sessionID,
    messageID: item.id,
    type: "tool",
    callID: content.callID ?? content.id,
    tool: content.tool,
    state: toLegacyToolState(content.state, item.created, item.type === "assistant" ? item.completed : undefined),
  }
}

function toLegacyToolState(state: ToolState, created: number, completed?: number) {
  if (state.status === "pending") return { status: state.status, input: { ...state.input }, raw: state.raw ?? "" }
  if (state.status === "running")
    return {
      status: state.status,
      input: { ...state.input },
      title: state.title,
      metadata: state.metadata && { ...state.metadata },
      time: { start: created },
    }
  if (state.status === "completed")
    return {
      status: state.status,
      input: { ...state.input },
      output: state.output,
      title: state.title ?? "",
      metadata: state.metadata ? { ...state.metadata } : {},
      time: { start: created, end: completed ?? created },
    }
  return {
    status: state.status,
    input: { ...state.input },
    error: state.error,
    metadata: state.metadata && { ...state.metadata },
    time: { start: created, end: completed ?? created },
  }
}

function toAssistantError(error: unknown): NonNullable<AssistantMessage["error"]> {
  const value = record(error) ? error : undefined
  const data = value && record(value.data) ? value.data : undefined
  const type = typeof value?.type === "string" ? value.type : typeof value?.name === "string" ? value.name : undefined
  const message =
    typeof value?.message === "string"
      ? value.message
      : typeof data?.message === "string"
        ? data.message
        : error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : String(error)

  if (type === "aborted" || type === "MessageAbortedError") return { name: "MessageAbortedError", data: { message } }
  if (type === "provider.content-filter" || type === "ContentFilterError")
    return { name: "ContentFilterError", data: { message } }
  if (type === "provider.context-overflow" || type === "ContextOverflowError")
    return {
      name: "ContextOverflowError",
      data: { message, responseBody: typeof data?.responseBody === "string" ? data.responseBody : undefined },
    }
  if (type === "ProviderAuthError")
    return {
      name: "ProviderAuthError",
      data: { providerID: typeof data?.providerID === "string" ? data.providerID : "", message },
    }
  return { name: "UnknownError", data: { message, ref: type } }
}

function sessionStatus(activity: Extract<AppEvent, { type: "session.activity" }>["activity"]): SessionStatus {
  if (activity.type === "idle") return { type: "idle" }
  if (activity.type === "retry")
    return {
      type: "retry",
      attempt: activity.attempt,
      message: activity.message,
      next: activity.next,
      action: activity.action,
    }
  return { type: "busy" }
}

function sameStatus(left: SessionStatus, right: SessionStatus) {
  if (left.type !== right.type) return false
  if (left.type !== "retry" || right.type !== "retry") return true
  return left.attempt === right.attempt && left.message === right.message && left.next === right.next
}

function normalizeItems(sessionID: string, items: readonly TimelineItem[], limit: number) {
  return boundItems(historyItems(sessionID, items), limit)
}

function historyItems(sessionID: string, items: readonly TimelineItem[]) {
  return stableItems(sessionID, items.toReversed())
}

function stableItems(sessionID: string, items: readonly TimelineItem[]) {
  const visibleItems = items.flatMap((item) => (item.sessionID === sessionID ? projectedItems(item) : []))
  const positions = new Map<string, number>()
  const unique = visibleItems.reduce<VisibleTimelineItem[]>((result, item) => {
    const index = positions.get(item.id)
    if (index === undefined) {
      positions.set(item.id, result.length)
      result.push(item)
      return result
    }
    result[index] = item
    return result
  }, [])
  return unique
}

function boundItems(items: readonly VisibleTimelineItem[], limit: number): readonly VisibleTimelineItem[] {
  if (items.length <= limit) return items
  const start = items.length - limit
  const firstUser = items.findIndex((item, index) => index >= start && item.type === "user")
  if (firstUser !== -1) return items.slice(firstUser)
  const parent = items.findLast((item, index) => index < start && item.type === "user")
  if (!parent || limit === 1) return parent ? [parent] : items.slice(start)
  return [parent, ...items.slice(-(limit - 1))]
}

function visible(item: TimelineItem): item is VisibleTimelineItem {
  return item.type === "user" || item.type === "assistant"
}

function projectedItems(item: TimelineItem): readonly VisibleTimelineItem[] {
  if (visible(item)) return [item]
  if (item.type === "shell") return projectShell(item)
  return []
}

function projectShell(item: ShellTimelineItem): readonly [UserTimelineItem, AssistantTimelineItem] {
  const userID = shellUserID(item.id)
  const input = { command: item.command }
  const output = item.output ?? ""
  const metadata = {
    output,
    shellID: item.shellID,
    status: item.status,
    ...(item.exit === undefined ? {} : { exit: item.exit }),
    ...(item.truncated === undefined ? {} : { truncated: item.truncated }),
  }
  const state: ToolState =
    item.status === "running"
      ? { status: "running", input, metadata }
      : { status: "completed", input, output, title: "", metadata }

  return [
    {
      type: "user",
      id: userID,
      sessionID: item.sessionID,
      created: item.created,
      content: [
        {
          type: "text",
          id: `${userID}:text`,
          text: "The following tool was executed by the user",
          synthetic: true,
        },
      ],
      raw: item.raw,
    },
    {
      type: "assistant",
      id: shellAssistantID(item.id),
      sessionID: item.sessionID,
      parentID: userID,
      created: item.created,
      completed: item.completed,
      content: [
        {
          type: "tool",
          id: item.shellID,
          callID: item.shellID,
          tool: "bash",
          state,
        },
      ],
      raw: item.raw,
    },
  ]
}

function shellUserID(id: string) {
  return `${id}:shell:user`
}

function shellAssistantID(id: string) {
  return `${id}:shell:assistant`
}

function projectionLimit(limit?: number) {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SESSION_V2_PROJECTION_LIMIT
  return Math.max(1, Math.floor(limit))
}

function dataMime(uri: string) {
  if (!uri.startsWith("data:")) return
  const end = uri.search(/[;,]/)
  if (end <= 5) return
  return uri.slice(5, end)
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}
