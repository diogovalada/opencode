import { describe, expect, test } from "bun:test"
import type { OpenCodeEvent, SessionMessageInfo } from "@opencode-ai/client/promise"
import { createV2SessionReducer } from "./server-session-v2-reducer"

const event = (input: object) => input as OpenCodeEvent
const base = { created: 1, location: { directory: "/repo" }, durable: { aggregateID: "ses_1", seq: 1, version: 1 } }

describe("v2 session reducer", () => {
  test("projects promoted input and streaming assistant content", () => {
    const reducer = createV2SessionReducer()
    let messages: SessionMessageInfo[] = []
    const apply = (input: object) => {
      const result = reducer.reduce(messages, event(input))
      if (result) messages = result.messages
      return result
    }

    apply({
      ...base,
      id: "evt_admitted",
      type: "session.input.admitted",
      data: {
        sessionID: "ses_1",
        inputID: "msg_user",
        input: { type: "user", delivery: "steer", data: { text: "hello", skills: ["skill-a"] } },
      },
    })
    apply({
      ...base,
      id: "evt_promoted",
      type: "session.input.promoted",
      data: { sessionID: "ses_1", inputID: "msg_user" },
    })
    apply({
      ...base,
      id: "evt_step",
      type: "session.step.started",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      ...base,
      id: "evt_text_start",
      type: "session.text.started",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", ordinal: 0 },
    })
    apply({
      ...base,
      id: "evt_text_delta",
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", ordinal: 0, delta: "hel" },
    })
    apply({
      ...base,
      id: "evt_text_end",
      type: "session.text.ended",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", ordinal: 0, text: "hello" },
    })

    expect(messages[0]).toMatchObject({ id: "msg_user", type: "user", text: "hello", skills: ["skill-a"] })
    expect(messages[1]).toMatchObject({
      id: "msg_assistant",
      type: "assistant",
      content: [{ type: "text", text: "hello" }],
    })
  })

  test("folds tool, retry, and completion events", () => {
    const reducer = createV2SessionReducer()
    let messages: SessionMessageInfo[] = []
    const apply = (input: object) => {
      const result = reducer.reduce(messages, event(input))
      if (result) messages = result.messages
    }

    apply({
      ...base,
      id: "evt_step",
      type: "session.step.started",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
      },
    })
    apply({
      ...base,
      id: "evt_tool_start",
      type: "session.tool.input.started",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", name: "bash" },
    })
    apply({
      ...base,
      id: "evt_tool_delta",
      type: "session.tool.input.delta",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", delta: "{}" },
    })
    apply({
      ...base,
      id: "evt_tool_called",
      type: "session.tool.called",
      data: { sessionID: "ses_1", assistantMessageID: "msg_assistant", id: "call_1", input: {}, executed: true },
    })
    apply({
      ...base,
      id: "evt_tool_success",
      type: "session.tool.success",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_assistant",
        id: "call_1",
        metadata: {},
        content: [{ type: "text", text: "done" }],
        executed: true,
      },
    })
    apply({
      ...base,
      id: "evt_retry",
      type: "session.retry.scheduled",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_assistant",
        attempt: 2,
        at: 10,
        error: { type: "ProviderError", message: "retry" },
      },
    })
    apply({ ...base, id: "evt_done", type: "session.execution.succeeded", data: { sessionID: "ses_1" } })

    expect(messages[0]).toMatchObject({
      type: "assistant",
      retry: undefined,
      content: [{ type: "tool", id: "call_1", state: { status: "completed", content: [{ text: "done" }] } }],
    })
  })

  test("requests hydration when promotion admission was missed", () => {
    const result = createV2SessionReducer().reduce(
      [],
      event({
        ...base,
        id: "evt_promoted",
        type: "session.input.promoted",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )

    expect(result).toMatchObject({ sessionID: "ses_1", missing: "msg_user", touched: [] })
  })

  test("removes cancelled input from the pending promotion fold", () => {
    const reducer = createV2SessionReducer()
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_admitted",
        type: "session.input.admitted",
        data: {
          sessionID: "ses_1",
          inputID: "msg_user",
          input: { type: "user", delivery: "queue", data: { text: "cancel me" } },
        },
      }),
    )
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_cancelled",
        type: "session.input.cancelled",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )
    const result = reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_promoted",
        type: "session.input.promoted",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )

    expect(result).toMatchObject({ missing: "msg_user" })
  })

  test("keeps steered input available to the promotion fold", () => {
    const reducer = createV2SessionReducer()
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_admitted",
        type: "session.input.admitted",
        data: {
          sessionID: "ses_1",
          inputID: "msg_user",
          input: { type: "user", delivery: "queue", data: { text: "steer me" } },
        },
      }),
    )
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_steered",
        type: "session.input.steered",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_queued",
        type: "session.input.queued",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )

    const result = reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_promoted",
        type: "session.input.promoted",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )

    expect(result?.messages).toMatchObject([{ id: "msg_user", type: "user", text: "steer me" }])
    expect(result?.pending).toEqual([])
  })

  test("preserves admission order while folding pending lane changes", () => {
    const reducer = createV2SessionReducer()
    let messages: SessionMessageInfo[] = []
    const apply = (input: object) => {
      const result = reducer.reduce(messages, event(input))
      if (result) messages = result.messages
      return result
    }

    apply({
      ...base,
      id: "evt_first",
      type: "session.input.admitted",
      data: {
        sessionID: "ses_1",
        inputID: "msg_first",
        input: { type: "user", delivery: "queue", data: { text: "first" } },
      },
    })
    const admitted = apply({
      ...base,
      id: "evt_second",
      type: "session.input.admitted",
      data: {
        sessionID: "ses_1",
        inputID: "msg_second",
        input: { type: "user", delivery: "steer", data: { text: "second" } },
      },
    })
    const steered = apply({
      ...base,
      id: "evt_steered",
      type: "session.input.steered",
      data: { sessionID: "ses_1", inputID: "msg_first" },
    })

    expect(admitted?.pending?.map((item) => item.id)).toEqual(["msg_first", "msg_second"])
    expect(steered?.pending).toMatchObject([
      { id: "msg_first", delivery: "steer" },
      { id: "msg_second", delivery: "steer" },
    ])
  })

  test("seeds pending inputs fetched before a promotion event", () => {
    const reducer = createV2SessionReducer()
    reducer.seedPending("ses_1", [
      {
        id: "msg_user",
        sessionID: "ses_1",
        timeCreated: 1,
        type: "user",
        delivery: "queue",
        data: { text: "from list" },
      },
    ])

    const result = reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_promoted",
        type: "session.input.promoted",
        data: { sessionID: "ses_1", inputID: "msg_user" },
      }),
    )

    expect(result?.pending).toEqual([])
    expect(result?.messages).toMatchObject([{ id: "msg_user", type: "user", text: "from list" }])
  })

  test("folds a manual compaction barrier into pending state and settles it", () => {
    const reducer = createV2SessionReducer()
    const admitted = reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_compaction_admitted",
        type: "session.compaction.admitted",
        data: { sessionID: "ses_1", inputID: "msg_compaction" },
      }),
    )

    expect(admitted?.pending).toEqual([
      {
        id: "msg_compaction",
        sessionID: "ses_1",
        timeCreated: 1,
        type: "compaction",
      },
    ])

    const settled = reducer.reduce(
      admitted?.messages ?? [],
      event({
        ...base,
        id: "evt_compaction_ended",
        type: "session.compaction.ended",
        data: { sessionID: "ses_1", reason: "manual", recent: "summary", inputID: "msg_compaction" },
      }),
    )

    expect(settled?.pending).toEqual([])
  })

  test("does not settle manual compaction barriers on automatic compaction events", () => {
    const reducer = createV2SessionReducer()
    reducer.seedPending("ses_1", [
      {
        id: "msg_compaction",
        sessionID: "ses_1",
        timeCreated: 1,
        type: "compaction",
      },
    ])
    reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_auto_compaction_ended",
        type: "session.compaction.ended",
        data: { sessionID: "ses_1", reason: "auto", recent: "summary" },
      }),
    )

    const admitted = reducer.reduce(
      [],
      event({
        ...base,
        id: "evt_user_admitted",
        type: "session.input.admitted",
        data: {
          sessionID: "ses_1",
          inputID: "msg_user",
          input: { type: "user", delivery: "queue", data: { text: "after compaction" } },
        },
      }),
    )

    expect(admitted?.pending?.map((item) => item.id)).toEqual(["msg_compaction", "msg_user"])
  })
})
