import { describe, expect, test } from "bun:test"
import type { AssistantMessage, ToolPart } from "@opencode-ai/sdk/v2"
import type { AppClient, TimelineContent, TimelineItem } from "./backend"
import {
  createSessionV2Projection,
  groupSessionV2Parts,
  loadSessionV2ProjectionPage,
  projectSessionV2Timeline,
  reduceSessionV2Projection,
} from "./session-v2-projection"

type UserTimelineItem = Extract<TimelineItem, { readonly type: "user" }>
type AssistantTimelineItem = Extract<TimelineItem, { readonly type: "assistant" }>
type ShellTimelineItem = Extract<TimelineItem, { readonly type: "shell" }>

const user = (id: string, text: string, created: number): UserTimelineItem => ({
  type: "user",
  id,
  sessionID: "ses_1",
  created,
  content: [{ type: "text", id: `${id}:text`, text }],
  agent: "build",
  model: { providerID: "provider", id: "model", variant: "high" },
})

const assistant = (id: string, created: number, content?: readonly TimelineContent[]): AssistantTimelineItem => ({
  type: "assistant",
  id,
  sessionID: "ses_1",
  created,
  completed: created + 1,
  content: content ?? [{ type: "text", id: `${id}:text`, text: id }],
  agent: "build",
  model: { providerID: "provider", id: "model", variant: "high" },
  tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
})

const shell = (status: ShellTimelineItem["status"], output?: string): ShellTimelineItem => ({
  type: "shell",
  id: "shell_message",
  sessionID: "ses_1",
  created: 1,
  completed: status === "running" ? undefined : 2,
  shellID: "shell_process",
  command: "printf hello",
  status,
  exit: status === "exited" ? 0 : undefined,
  output,
  truncated: false,
})

const parentPairs = (items: readonly { role: string; id: string }[]) =>
  items.flatMap((item) => (item.role === "assistant" ? [[item.id, (item as AssistantMessage).parentID]] : []))

describe("session V2 timeline projection", () => {
  test("normalizes descending server history into chronological order", () => {
    const projection = projectSessionV2Timeline({
      sessionID: "ses_1",
      items: [assistant("assistant_2", 4), user("user_2", "two", 3), assistant("assistant_1", 2), user("user_1", "one", 1)],
    })

    expect(projection.messages.map((item) => item.id)).toEqual([
      "user_1",
      "assistant_1",
      "user_2",
      "assistant_2",
    ])
    expect(parentPairs(projection.messages)).toEqual([
      ["assistant_1", "user_1"],
      ["assistant_2", "user_2"],
    ])
  })

  test("projects a direct prompt with user content and assistant details", () => {
    const prompt: TimelineItem = {
      ...user("user_1", "review @explore", 1),
      content: [
        { type: "text", id: "user_1:text", text: "review @explore" },
        {
          type: "file",
          id: "user_1:file",
          uri: "data:text/typescript;base64,Y29uc3QgeCA9IDE=",
          name: "a.ts",
          source: { type: "file", path: "src/a.ts", text: { text: "const x = 1", start: 0, end: 11 } },
        },
        { type: "agent", id: "user_1:agent", name: "explore", source: { text: "@explore", start: 7, end: 15 } },
      ],
    }
    const response: TimelineItem = {
      ...assistant("assistant_1", 2),
      error: { type: "aborted", message: "Step interrupted" },
      content: [
        { type: "text", id: "assistant_1:text", text: "result", metadata: { openai: "item" } },
        { type: "reasoning", id: "assistant_1:reasoning", text: "thinking" },
        {
          type: "tool",
          id: "tool_pending",
          callID: "call_pending",
          tool: "read",
          state: { status: "pending", input: {}, raw: "{" },
        },
        {
          type: "tool",
          id: "tool_running",
          tool: "grep",
          state: { status: "running", input: { query: "x" }, title: "Searching" },
        },
        {
          type: "tool",
          id: "tool_done",
          tool: "edit",
          state: { status: "completed", input: { file: "a.ts" }, output: "ok", metadata: { files: 1 } },
        },
        {
          type: "tool",
          id: "tool_error",
          tool: "shell",
          state: { status: "error", input: { command: "false" }, error: "exit 1" },
        },
      ],
    }

    const projection = projectSessionV2Timeline({ sessionID: "ses_1", items: [response, prompt] })
    const messages = projection.messages
    const parts = groupSessionV2Parts(projection.parts)

    expect(messages.map((item) => item.id)).toEqual(["user_1", "assistant_1"])
    expect(messages[0]).toMatchObject({ role: "user", agent: "build", model: { modelID: "model", variant: "high" } })
    expect(messages[1]).toMatchObject({
      role: "assistant",
      parentID: "user_1",
      tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
      error: { name: "MessageAbortedError", data: { message: "Step interrupted" } },
    })
    expect(parts.user_1).toMatchObject([
      { type: "text", text: "review @explore" },
      { type: "file", mime: "text/typescript", filename: "a.ts", source: { type: "file", path: "src/a.ts" } },
      { type: "agent", name: "explore", source: { value: "@explore", start: 7, end: 15 } },
    ])
    expect(parts.assistant_1?.map((part) => part.type)).toEqual(["text", "reasoning", "tool", "tool", "tool", "tool"])
    expect(
      parts.assistant_1?.filter((part): part is ToolPart => part.type === "tool").map((part) => part.state.status),
    ).toEqual(["pending", "running", "completed", "error"])
  })

  test("projects shell history and live updates as a legacy-compatible tool turn", () => {
    const initial = projectSessionV2Timeline({
      sessionID: "ses_1",
      items: [shell("running", "hel")],
    })
    const initialParts = groupSessionV2Parts(initial.parts)

    expect(initial.messages.map((item) => [item.id, item.role])).toEqual([
      ["shell_message:shell:user", "user"],
      ["shell_message:shell:assistant", "assistant"],
    ])
    expect(initial.messages[1]).toMatchObject({ parentID: "shell_message:shell:user" })
    expect(initialParts["shell_message:shell:user"]).toMatchObject([
      { type: "text", text: "The following tool was executed by the user", synthetic: true },
    ])
    expect(initialParts["shell_message:shell:assistant"]).toMatchObject([
      {
        type: "tool",
        id: "shell_process",
        callID: "shell_process",
        tool: "bash",
        state: {
          status: "running",
          input: { command: "printf hello" },
          metadata: { output: "hel", shellID: "shell_process", status: "running" },
        },
      },
    ])

    const completed = reduceSessionV2Projection(initial, {
      type: "timeline.updated",
      item: shell("exited", "hello"),
    })
    const completedTool = completed.parts.find(
      (part): part is ToolPart => part.type === "tool" && part.id === "shell_process",
    )
    expect(completed.messages.map((item) => item.id)).toEqual([
      "shell_message:shell:user",
      "shell_message:shell:assistant",
    ])
    expect(completedTool?.state).toMatchObject({
      status: "completed",
      input: { command: "printf hello" },
      output: "hello",
      metadata: { output: "hello", exit: 0, status: "exited" },
    })

    const removed = reduceSessionV2Projection(completed, {
      type: "timeline.removed",
      sessionID: "ses_1",
      itemID: "shell_message",
    })
    expect(removed.messages).toEqual([])
    expect(removed.parts).toEqual([])
  })

  test("parents one response to the latest of two coalesced steer inputs", () => {
    const projection = projectSessionV2Timeline({
      sessionID: "ses_1",
      items: [
        assistant("assistant_2", 5),
        user("user_3", "steer two", 4),
        user("user_2", "steer one", 3),
        assistant("assistant_1", 2),
        user("user_1", "start", 1),
      ],
    })

    expect(projection.messages.map((item) => item.id)).toEqual([
      "user_1",
      "assistant_1",
      "user_2",
      "user_3",
      "assistant_2",
    ])
    expect(parentPairs(projection.messages)).toEqual([
      ["assistant_1", "user_1"],
      ["assistant_2", "user_3"],
    ])
  })

  test("keeps queued inputs as FIFO turns", () => {
    const projection = projectSessionV2Timeline({
      sessionID: "ses_1",
      items: [
        assistant("assistant_3", 6),
        user("user_3", "queue two", 5),
        assistant("assistant_2", 4),
        user("user_2", "queue one", 3),
        assistant("assistant_1", 2),
        user("user_1", "start", 1),
      ],
    })

    expect(parentPairs(projection.messages)).toEqual([
      ["assistant_1", "user_1"],
      ["assistant_2", "user_2"],
      ["assistant_3", "user_3"],
    ])
  })

  test("replaces a full history page and applies updates and removals in place", async () => {
    const first = user("user_1", "one", 1)
    const initial = assistant("assistant_1", 2)
    const replacement = assistant("assistant_1", 2, [{ type: "text", id: "assistant_1:text", text: "updated" }])
    const projection = createSessionV2Projection({ sessionID: "ses_1", limit: 4 })
    const client = {
      version: "v2",
      common: {
        sessions: {
          history: async () => ({ items: [initial, first], previous: "before", next: "after" }),
        },
      },
    } as unknown as AppClient

    const page = await loadSessionV2ProjectionPage({ client, projection })
    const updated = reduceSessionV2Projection(page.projection, { type: "timeline.updated", item: replacement })
    const removed = reduceSessionV2Projection(updated, {
      type: "timeline.removed",
      sessionID: "ses_1",
      itemID: "assistant_1",
    })

    expect(page).toMatchObject({ previous: "before", next: "after" })
    expect(page.projection.messages.map((item) => item.id)).toEqual(["user_1", "assistant_1"])
    expect(updated.items.map((item) => item.id)).toEqual(["user_1", "assistant_1"])
    expect(updated.parts.find((part) => part.id === "assistant_1:text")).toMatchObject({ text: "updated" })
    expect(removed.messages.map((item) => item.id)).toEqual(["user_1"])
    expect(removed.parts.some((part) => part.messageID === "assistant_1")).toBe(false)
  })

  test("merges an older cursor page without dropping current history", async () => {
    const projection = createSessionV2Projection({
      sessionID: "ses_1",
      limit: 2,
      items: [assistant("assistant_2", 4), user("user_2", "two", 3)],
    })
    const client = {
      version: "v2",
      common: {
        sessions: {
          history: async () => ({
            items: [assistant("assistant_1", 2), user("user_1", "one", 1)],
            next: undefined,
          }),
        },
      },
    } as unknown as AppClient

    const page = await loadSessionV2ProjectionPage({ client, projection, cursor: "older" })

    expect(page.projection.messages.map((item) => item.id)).toEqual([
      "user_1",
      "assistant_1",
      "user_2",
      "assistant_2",
    ])
  })

  test("preserves authoritative live event order", () => {
    const projection = createSessionV2Projection({ sessionID: "ses_1", items: [user("user_1", "one", 1)] })
    const assistantFirst = reduceSessionV2Projection(projection, {
      type: "timeline.updated",
      item: assistant("assistant_1", 3),
    })
    const delayedUser = reduceSessionV2Projection(assistantFirst, {
      type: "timeline.updated",
      item: user("user_2", "two", 2),
    })

    expect(delayedUser.messages.map((item) => item.id)).toEqual(["user_1", "assistant_1", "user_2"])
    expect(parentPairs(delayedUser.messages)).toEqual([["assistant_1", "user_1"]])
  })

  test("reduces running, retry, and idle activity to legacy status", () => {
    const projection = createSessionV2Projection({ sessionID: "ses_1" })
    const running = reduceSessionV2Projection(projection, {
      type: "session.activity",
      sessionID: "ses_1",
      activity: { type: "running" },
    })
    const retry = reduceSessionV2Projection(running, {
      type: "session.activity",
      sessionID: "ses_1",
      activity: { type: "retry", attempt: 2, message: "rate limited", next: 123 },
    })
    const idle = reduceSessionV2Projection(retry, {
      type: "session.activity",
      sessionID: "ses_1",
      activity: { type: "idle" },
    })

    expect(running.status).toEqual({ type: "busy" })
    expect(retry.status).toEqual({ type: "retry", attempt: 2, message: "rate limited", next: 123 })
    expect(idle.status).toEqual({ type: "idle" })
  })
})
