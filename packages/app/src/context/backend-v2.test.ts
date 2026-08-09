import { describe, expect, spyOn, test } from "bun:test"
import { OpenCode } from "@opencode-ai/client"
import { createV2Backend } from "./backend-v2"

function setup(respond: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = []
  const fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      requests.push(request)
      return respond(request)
    },
    { preconnect: globalThis.fetch.preconnect },
  ) satisfies typeof globalThis.fetch
  return {
    requests,
    backend: createV2Backend(OpenCode.make({ baseUrl: "http://localhost", fetch }), {
      directory: "/default",
      workspaceID: "default-workspace",
    }),
  }
}

function json(data: unknown) {
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } })
}

const session = {
  id: "ses_1",
  projectID: "project",
  agent: "review",
  model: { providerID: "openai", id: "gpt-5", variant: "high" },
  cost: 1.5,
  tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
  time: { created: 10, updated: 20 },
  title: "Session",
  location: { directory: "/repo", workspaceID: "workspace" },
}

describe("createV2Backend", () => {
  test("initializes the model catalog before listing providers and models", async () => {
    let initialized = false
    const setupResult = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/model/default") {
        initialized = true
        return json({ data: { id: "north-mini-code-free", providerID: "opencode" } })
      }
      if (path === "/api/provider")
        return json({
          data: initialized ? [{ id: "opencode", name: "OpenCode", package: "@ai-sdk/openai-compatible" }] : [],
        })
      if (path === "/api/model")
        return json({
          data: initialized
            ? [
                {
                  id: "north-mini-code-free",
                  modelID: "north-mini-code-free",
                  providerID: "opencode",
                  name: "North Mini Code Free",
                  capabilities: { tools: true, input: ["text"], output: ["text", "reasoning"] },
                  variants: [{ id: "high", settings: { reasoningEffort: "high" } }],
                  time: { released: 1_700_000_000_000 },
                  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                  status: "active",
                  enabled: true,
                  limit: { context: 200_000, output: 32_000 },
                },
              ]
            : [],
        })
      return new Response(null, { status: 404 })
    })

    const result = await setupResult.backend.common.catalog.providers()

    expect(setupResult.requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/model/default",
      "/api/provider",
      "/api/model",
    ])
    expect(result.connected).toEqual(["opencode"])
    expect(result.defaults).toEqual({ opencode: "north-mini-code-free" })
    expect(result.providers.get("opencode")?.models["north-mini-code-free"]?.name).toBe("North Mini Code Free")
  })

  test("normalizes session pages and preserves location precedence", async () => {
    const setupResult = setup(() => json({ data: [session], cursor: { previous: "before", next: "after" } }))

    const result = await setupResult.backend.common.sessions.list({
      location: { directory: "/explicit", workspaceID: "explicit-workspace" },
      roots: true,
      limit: 10,
      cursor: "cursor",
    })

    expect(result).toEqual({
      items: [
        {
          id: "ses_1",
          parentID: undefined,
          projectID: "project",
          agent: "review",
          model: { providerID: "openai", id: "gpt-5", variant: "high" },
          location: { directory: "/repo", workspaceID: "workspace" },
          title: "Session",
          cost: 1.5,
          tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
          time: { created: 10, updated: 20 },
          revert: undefined,
        },
      ],
      previous: "before",
      next: "after",
    })
    const url = new URL(setupResult.requests[0].url)
    expect(url.pathname).toBe("/api/session")
    expect(url.searchParams.get("directory")).toBe("/explicit")
    expect(url.searchParams.get("workspace")).toBe("explicit-workspace")
    expect(url.searchParams.get("parentID")).toBe("null")
    expect(url.searchParams.get("cursor")).toBe("cursor")
  })

  test("preserves V2 shell data for timeline projection", async () => {
    const shell = {
      id: "msg_shell",
      type: "shell",
      time: { created: 30, completed: 40 },
      shellID: "sh_1",
      command: "printf hello",
      status: "exited",
      exit: 0,
      output: { output: "hello", cursor: 5, size: 5, truncated: false },
    }
    const setupResult = setup(() => json({ data: [shell], cursor: {} }))

    const result = await setupResult.backend.common.sessions.history({ sessionID: "ses_1" })

    expect(result.items).toEqual([
      {
        type: "shell",
        id: "msg_shell",
        sessionID: "ses_1",
        created: 30,
        completed: 40,
        shellID: "sh_1",
        command: "printf hello",
        status: "exited",
        exit: 0,
        output: "hello",
        truncated: false,
        raw: shell,
      },
    ])
  })

  test("uses the default location and maps binary file responses", async () => {
    const setupResult = setup(() => new Response(Uint8Array.from([0, 1, 2])))

    const result = await setupResult.backend.common.files.read({ path: "dir/a.bin" })

    expect([...result.bytes]).toEqual([0, 1, 2])
    const url = new URL(setupResult.requests[0].url)
    expect(url.pathname).toBe("/api/fs/read/dir/a.bin")
    expect(url.searchParams.get("location[directory]")).toBe("/default")
    expect(url.searchParams.get("location[workspace]")).toBe("default-workspace")
  })

  test("preserves pending request data needed by the session UI projection", async () => {
    const setupResult = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/permission/request")
        return json({
          data: [
            {
              id: "per_1",
              sessionID: "ses_1",
              action: "bash",
              resources: ["git status"],
              save: ["git *"],
              metadata: { cwd: "/repo" },
              source: { type: "tool", messageID: "msg_1", callID: "call_1" },
            },
          ],
        })
      return json({
        data: [
          {
            id: "que_1",
            sessionID: "ses_1",
            questions: [{ question: "Continue?", header: "Confirm", options: [] }],
            tool: { messageID: "msg_1", callID: "call_1" },
          },
        ],
      })
    })

    const [permissions, questions] = await Promise.all([
      setupResult.backend.common.permissions.pending(),
      setupResult.backend.common.questions.pending(),
    ])

    expect(permissions).toEqual([
      {
        id: "per_1",
        sessionID: "ses_1",
        action: "bash",
        resources: ["git status"],
        save: ["git *"],
        metadata: { cwd: "/repo" },
        source: { type: "tool", messageID: "msg_1", callID: "call_1" },
      },
    ])
    expect(questions).toEqual([
      {
        id: "que_1",
        sessionID: "ses_1",
        questions: [{ question: "Continue?", header: "Confirm", options: [] }],
        tool: { messageID: "msg_1", callID: "call_1" },
      },
    ])
  })

  test("admits prompt selection in one request", async () => {
    const setupResult = setup((request) =>
      request.url.endsWith("/prompt")
        ? json({
            data: {
              admittedSeq: 1,
              id: "msg_1",
              sessionID: "ses_1",
              timeCreated: 1,
              type: "user",
              data: { text: "hello" },
              delivery: "steer",
            },
          })
        : new Response(null, { status: 204 }),
    )

    await setupResult.backend.common.sessions.prompt({
      sessionID: "ses_1",
      id: "msg_1",
      text: "hello",
      selection: { agent: "build", model: { id: "model", providerID: "provider", variant: "high" } },
      delivery: "queue",
      files: [{ uri: "data:text/plain;base64,aGk=", name: "hi.txt", source: { text: "hi", start: 0, end: 2 } }],
    })

    expect(setupResult.requests.map((item) => new URL(item.url).pathname)).toEqual(["/api/session/ses_1/prompt"])
    expect(await setupResult.requests[0].json()).toEqual({
      id: "msg_1",
      text: "hello",
      delivery: "queue",
      selection: { agent: "build", model: { id: "model", providerID: "provider", variant: "high" } },
      files: [
        {
          uri: "data:text/plain;base64,aGk=",
          name: "hi.txt",
          mention: { start: 0, end: 2, text: "hi" },
        },
      ],
    })
  })

  test("does not block follow-up admission behind an in-flight foreground prompt", async () => {
    let releasePrompt!: () => void
    let promptRequested!: () => void
    let followupRequested!: () => void
    const waitingForPrompt = new Promise<void>((resolve) => {
      promptRequested = resolve
    })
    const waitingForFollowup = new Promise<void>((resolve) => {
      followupRequested = resolve
    })
    const setupResult = setup((request) => {
      const path = new URL(request.url).pathname
      if (path.endsWith("/prompt"))
        return new Promise<Response>((resolve) => {
          releasePrompt = () =>
            resolve(
              json({
                data: {
                  admittedSeq: 1,
                  id: "msg_foreground",
                  sessionID: "ses_1",
                  timeCreated: 1,
                  type: "user",
                  data: { text: "foreground" },
                },
              }),
            )
          promptRequested()
        })
      if (path.endsWith("/agent") || path.endsWith("/model")) return new Response(null, { status: 204 })
      followupRequested()
      return json({
        data: {
          admittedSeq: 2,
          id: "msg_followup",
          sessionID: "ses_1",
          timeCreated: 1,
          type: "user",
          data: { text: "/review" },
        },
      })
    })

    const foreground = setupResult.backend.common.sessions.prompt({
      sessionID: "ses_1",
      id: "msg_foreground",
      text: "foreground",
      selection: { agent: "build", model: { id: "model", providerID: "provider" } },
    })
    const followup = setupResult.backend.common.sessions.command({
      sessionID: "ses_1",
      id: "msg_followup",
      command: "review",
      arguments: "",
    })

    await waitingForPrompt
    await waitingForFollowup
    const paths = setupResult.requests.map((item) => new URL(item.url).pathname)
    expect(paths).toEqual(["/api/session/ses_1/prompt", "/api/session/ses_1/command"])

    releasePrompt()
    await Promise.all([foreground, followup])
  })

  test("requests file staging when selected revert files are present", async () => {
    const setupResult = setup(() => json({ data: { messageID: "msg_1", files: [] } }))

    await setupResult.backend.capabilities.sessionExtrasV2?.stageRevert({
      sessionID: "ses_1",
      messageID: "msg_1",
      files: ["a.txt"],
    })

    expect(await setupResult.requests[0].json()).toEqual({ messageID: "msg_1", files: true })
  })

  test("normalizes retry events before message projection refresh", async () => {
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_retry",
            created: 1,
            type: "session.retry.scheduled",
            durable: { aggregateID: "ses_1", seq: 3, version: 1 },
            location: { directory: "/repo" },
            data: {
              sessionID: "ses_1",
              assistantMessageID: "msg_1",
              attempt: 2,
              at: 1234,
              error: { type: "rate_limit", message: "try again" },
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )

    const result = await setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]().next()

    expect(result.value).toEqual({
      location: { directory: "/repo" },
      event: {
        type: "session.activity",
        sessionID: "ses_1",
        activity: { type: "retry", attempt: 2, message: "try again", next: 1234 },
      },
    })
    expect(setupResult.requests).toHaveLength(1)
  })

  test("projects live shell start and end events with one stable timeline message ID", async () => {
    const started = {
      id: "evt_shell_message",
      created: 10,
      type: "session.shell.started",
      durable: { aggregateID: "ses_1", seq: 3, version: 1 },
      location: { directory: "/repo" },
      data: {
        sessionID: "ses_1",
        shell: {
          id: "sh_1",
          status: "running",
          command: "printf hello",
          cwd: "/repo",
          shell: "/bin/sh",
          file: "/tmp/sh_1.out",
          pid: 42,
          metadata: {},
          time: { started: 10 },
        },
      },
    }
    const ended = {
      id: "evt_shell_ended",
      created: 20,
      type: "session.shell.ended",
      durable: { aggregateID: "ses_1", seq: 4, version: 1 },
      location: { directory: "/repo" },
      data: {
        sessionID: "ses_1",
        shell: {
          ...started.data.shell,
          status: "exited",
          exit: 0,
          time: { started: 10, completed: 20 },
        },
        output: { output: "hello", cursor: 5, size: 5, truncated: false },
      },
    }
    const setupResult = setup(
      () =>
        new Response([started, ended].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        }),
    )
    const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()

    expect((await iterator.next()).value).toMatchObject({
      location: { directory: "/repo" },
      event: {
        type: "timeline.updated",
        item: {
          type: "shell",
          id: "msg_shell_message",
          sessionID: "ses_1",
          created: 10,
          completed: undefined,
          shellID: "sh_1",
          command: "printf hello",
          status: "running",
        },
      },
    })
    expect((await iterator.next()).value).toMatchObject({
      location: { directory: "/repo" },
      event: {
        type: "timeline.updated",
        item: {
          type: "shell",
          id: "msg_shell_message",
          sessionID: "ses_1",
          created: 10,
          completed: 20,
          shellID: "sh_1",
          command: "printf hello",
          status: "exited",
          exit: 0,
          output: "hello",
          truncated: false,
        },
      },
    })
    expect(setupResult.requests.map((request) => new URL(request.url).pathname)).toEqual(["/api/event"])
  })

  test("resyncs when a shell end event arrives without its start cache entry", async () => {
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_shell_ended",
            created: 20,
            type: "session.shell.ended",
            durable: { aggregateID: "ses_1", seq: 4, version: 1 },
            data: {
              sessionID: "ses_1",
              shell: {
                id: "sh_1",
                status: "exited",
                command: "printf hello",
                cwd: "/repo",
                shell: "/bin/sh",
                file: "/tmp/sh_1.out",
                exit: 0,
                metadata: {},
                time: { started: 10, completed: 20 },
              },
              output: { output: "hello", cursor: 5, size: 5, truncated: false },
            },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )

    const result = await setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]().next()

    expect(result.value).toEqual({ event: { type: "session.resync", sessionID: "ses_1" } })
  })

  test("invalidates pending projection after a committed revert", async () => {
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_revert",
            created: 1,
            type: "session.revert.committed",
            durable: { aggregateID: "ses_1", seq: 3, version: 1 },
            data: { sessionID: "ses_1", to: "msg_1" },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )

    const result = await setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]().next()

    expect(result.value).toEqual({ event: { type: "session.resync", sessionID: "ses_1" } })
  })

  test("projects failed executions as an error followed by idle", async () => {
    const error = { type: "unknown", message: "boom" }
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_failed",
            created: 1,
            type: "session.execution.failed",
            durable: { aggregateID: "ses_1", seq: 4, version: 1 },
            location: { directory: "/repo" },
            data: { sessionID: "ses_1", error },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )
    const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()

    expect((await iterator.next()).value).toEqual({
      location: { directory: "/repo" },
      event: { type: "session.error", sessionID: "ses_1", error },
    })
    expect((await iterator.next()).value).toEqual({
      location: { directory: "/repo" },
      event: { type: "session.activity", sessionID: "ses_1", activity: { type: "idle" } },
    })
  })

  test("resyncs canonical state before projecting an interrupted execution as idle", async () => {
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_interrupted",
            created: 1,
            type: "session.execution.interrupted",
            durable: { aggregateID: "ses_1", seq: 4, version: 1 },
            location: { directory: "/repo" },
            data: { sessionID: "ses_1", reason: "cancelled" },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )
    const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()

    expect((await iterator.next()).value).toEqual({
      location: { directory: "/repo" },
      event: { type: "session.resync", sessionID: "ses_1" },
    })
    expect((await iterator.next()).value).toEqual({
      location: { directory: "/repo" },
      event: { type: "session.activity", sessionID: "ses_1", activity: { type: "idle" } },
    })
  })

  test("keeps consuming events after one message projection fails", async () => {
    const events = [
      {
        id: "evt_promoted",
        created: 1,
        type: "session.input.promoted",
        durable: { aggregateID: "ses_1", seq: 2, version: 1 },
        location: { directory: "/repo" },
        data: { sessionID: "ses_1", inputID: "msg_promoted" },
      },
      {
        id: "evt_idle",
        created: 2,
        type: "session.idle",
        durable: { aggregateID: "ses_1", seq: 3, version: 1 },
        location: { directory: "/repo" },
        data: { sessionID: "ses_1" },
      },
    ]
    const setupResult = setup((request) => {
      const path = new URL(request.url).pathname
      if (path === "/api/event")
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        })
      return new Response("missing", { status: 404 })
    })
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()
      expect((await iterator.next()).value).toEqual({
        location: { directory: "/repo" },
        event: { type: "session.resync", sessionID: "ses_1" },
      })
      expect((await iterator.next()).value).toEqual({
        location: { directory: "/repo" },
        event: { type: "session.activity", sessionID: "ses_1", activity: { type: "idle" } },
      })
      expect(setupResult.requests.map((request) => new URL(request.url).pathname)).toEqual([
        "/api/event",
        "/api/session/ses_1/message/msg_promoted",
      ])
    } finally {
      error.mockRestore()
    }
  })

  test("normalizes durable session log events through the event mapper", async () => {
    const setupResult = setup(
      () =>
        new Response(
          `data: ${JSON.stringify({
            id: "evt_started",
            created: 1,
            type: "session.execution.started",
            durable: { aggregateID: "ses_1", seq: 7, version: 1 },
            data: { sessionID: "ses_1" },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    )
    const capability = setupResult.backend.capabilities.sessionExtrasV2
    if (!capability) throw new Error("Missing V2 session capability")

    const result = await capability.log({ sessionID: "ses_1" })[Symbol.asyncIterator]().next()

    expect(result.value).toEqual({
      sequence: 7,
      event: { type: "session.activity", sessionID: "ses_1", activity: { type: "running" } },
    })
    expect(new URL(setupResult.requests[0].url).pathname).toBe("/api/experimental/session/ses_1/log")
  })

  test("applies streamed text deltas in order without loading the message per delta", async () => {
    const setupResult = setup((request) => {
      if (new URL(request.url).pathname === "/api/event") {
        return new Response(
          [
            {
              id: "evt_started",
              created: 1,
              type: "session.text.started",
              location: { directory: "/repo" },
              data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0 },
            },
            {
              id: "evt_delta_1",
              created: 2,
              type: "session.text.delta",
              location: { directory: "/repo" },
              data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "hel" },
            },
            {
              id: "evt_delta_2",
              created: 3,
              type: "session.text.delta",
              location: { directory: "/repo" },
              data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "lo" },
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      return json({
        data: {
          id: "msg_1",
          type: "assistant",
          time: { created: 1 },
          agent: "build",
          model: { id: "model", providerID: "provider" },
          // The HTTP snapshot may already be ahead of the buffered SSE frame.
          content: [{ type: "text", text: "already complete" }],
        },
      })
    })

    const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()
    await iterator.next()
    const first = await iterator.next()
    const second = await iterator.next()

    expect(first.value?.event.type).toBe("timeline.updated")
    expect(first.value?.event.type === "timeline.updated" && first.value.event.item.content[0]).toEqual({
      type: "text",
      id: "msg_1:text:0",
      text: "hel",
    })
    expect(second.value?.event.type).toBe("timeline.updated")
    expect(second.value?.event.type === "timeline.updated" && second.value.event.item.content[0]).toEqual({
      type: "text",
      id: "msg_1:text:0",
      text: "hello",
    })
    expect(setupResult.requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/event",
      "/api/session/ses_1/message/msg_1",
    ])
  })

  test("seeds a reconnect delta from the loaded message when started is missing", async () => {
    const setupResult = setup((request) => {
      if (new URL(request.url).pathname === "/api/event")
        return new Response(
          `data: ${JSON.stringify({
            id: "evt_delta",
            created: 2,
            type: "session.text.delta",
            location: { directory: "/repo" },
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "lo" },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      return json({
        data: {
          id: "msg_1",
          type: "assistant",
          time: { created: 1 },
          agent: "build",
          model: { id: "model", providerID: "provider" },
          content: [{ type: "text", text: "hel" }],
        },
      })
    })

    const result = await setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]().next()

    expect(result.value?.event.type).toBe("timeline.updated")
    expect(result.value?.event.type === "timeline.updated" && result.value.event.item.content[0]).toEqual({
      type: "text",
      id: "msg_1:text:0",
      text: "hello",
    })
    expect(setupResult.requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/api/event",
      "/api/session/ses_1/message/msg_1",
    ])
  })

  test("applies reasoning and tool input deltas from the stream cache", async () => {
    let loads = 0
    const setupResult = setup((request) => {
      if (new URL(request.url).pathname === "/api/event") {
        const events = [
          {
            id: "reasoning_started",
            created: 1,
            type: "session.reasoning.started",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0 },
          },
          {
            id: "reasoning_delta_1",
            created: 2,
            type: "session.reasoning.delta",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "think" },
          },
          {
            id: "reasoning_delta_2",
            created: 3,
            type: "session.reasoning.delta",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 0, delta: "ing" },
          },
          {
            id: "tool_started",
            created: 4,
            type: "session.tool.input.started",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", callID: "call_1", name: "shell" },
          },
          {
            id: "tool_delta_1",
            created: 5,
            type: "session.tool.input.delta",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", callID: "call_1", delta: '{"cmd":' },
          },
          {
            id: "tool_delta_2",
            created: 6,
            type: "session.tool.input.delta",
            data: { sessionID: "ses_1", assistantMessageID: "msg_1", callID: "call_1", delta: '"pwd"}' },
          },
        ]
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        })
      }

      loads++
      return json({
        data: {
          id: "msg_1",
          type: "assistant",
          time: { created: 1 },
          agent: "build",
          model: { id: "model", providerID: "provider" },
          content:
            loads === 1
              ? [{ type: "reasoning", text: "already complete" }]
              : [
                  { type: "reasoning", text: "thinking" },
                  {
                    type: "tool",
                    id: "call_1",
                    name: "shell",
                    state: { status: "streaming", input: '{"cmd":"future"}' },
                  },
                ],
        },
      })
    })

    const iterator = setupResult.backend.common.events.subscribe()[Symbol.asyncIterator]()
    const values = []
    for (let index = 0; index < 6; index++) values.push((await iterator.next()).value)

    const reasoning = values[2]
    expect(reasoning?.event.type === "timeline.updated" && reasoning.event.item.content[0]).toEqual({
      type: "reasoning",
      id: "msg_1:reasoning:0",
      text: "thinking",
    })
    const tool = values[5]
    expect(tool?.event.type === "timeline.updated" && tool.event.item.content[1]).toEqual({
      type: "tool",
      id: "call_1",
      tool: "shell",
      state: { status: "pending", input: {}, raw: '{"cmd":"pwd"}' },
    })
    expect(loads).toBe(2)
  })
})
