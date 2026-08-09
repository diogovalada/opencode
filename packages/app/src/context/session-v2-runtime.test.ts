import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import type { Accessor } from "solid-js"
import type { PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2/client"
import type {
  AppEvent,
  AppPermissionRequest,
  AppQuestionRequest,
  AppSession,
  PendingSessionInput,
  PendingSessionSnapshot,
  SessionActivity,
  TimelineItem,
} from "./backend"
import { sessionPermissionRequest, sessionQuestionRequest } from "../pages/session/composer/session-request-tree"

const SolidClient = require("solid-js/dist/solid.cjs") as typeof import("solid-js")
const { createRoot, createSignal } = SolidClient

type HistoryInput = { readonly sessionID: string; readonly limit?: number; readonly cursor?: string }
type HistoryPage = { readonly items: readonly TimelineItem[]; readonly previous?: string; readonly next?: string }
type RuntimeHandlers = {
  readonly get?: (input: { readonly sessionID: string }) => Promise<AppSession>
  readonly history?: (input: HistoryInput) => Promise<HistoryPage>
  readonly activity?: () => Promise<Readonly<Record<string, SessionActivity>>>
  readonly pending?: (input: { readonly sessionID: string }) => Promise<PendingSessionSnapshot>
  readonly permissions?: () => Promise<readonly AppPermissionRequest[]>
  readonly questions?: () => Promise<readonly AppQuestionRequest[]>
  readonly update?: (input: {
    readonly sessionID: string
    readonly messageID: string
    readonly text?: string
    readonly delivery?: "steer" | "queue"
  }) => Promise<PendingSessionSnapshot>
  readonly resume?: (input: { readonly sessionID: string }) => Promise<PendingSessionSnapshot>
}

let currentSDK: any
let currentSync: any
let createSessionV2Runtime: typeof import("./session-v2-runtime").createSessionV2Runtime
const disposers: Array<() => void> = []

mock.module("solid-js", () => SolidClient)

const SyncModule = require("./sync") as typeof import("./sync")

mock.module("./sdk", () => ({
  useSDK: () => () => currentSDK,
}))

mock.module("./sync", () => ({
  ...SyncModule,
  useSync: () => () => currentSync,
}))

beforeAll(async () => {
  ;({ createSessionV2Runtime } = await import("./session-v2-runtime"))
})

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
})

const timeline = (sessionID: string, id: string, created: number): TimelineItem => ({
  type: "user",
  id,
  sessionID,
  created,
  content: [{ type: "text", id: `${id}:text`, text: id }],
  agent: "build",
  model: { providerID: "provider", id: "model" },
})

const hiddenTimeline = (sessionID: string, id: string, created: number): TimelineItem => ({
  type: "system",
  id,
  sessionID,
  created,
})

const session = (id: string, selection?: { agent: string; model: AppSession["model"] }): AppSession => ({
  id,
  projectID: "project",
  location: { directory: "/repo" },
  title: id,
  cost: 0,
  time: { created: 1 },
  agent: selection?.agent,
  model: selection?.model,
})

const queued = (sessionID: string, id: string, text = id): PendingSessionInput => ({
  id,
  sessionID,
  sequence: 1,
  created: 1,
  type: "user",
  text,
  delivery: "queue",
  raw: {},
})

const snapshot = (items: readonly PendingSessionInput[], paused = false): PendingSessionSnapshot => ({ paused, items })

const setup = (handlers: RuntimeHandlers = {}) => {
  let listener: ((envelope: { readonly details: AppEvent }) => void) | undefined
  const handoffs = new Map<string, AppEvent[]>()
  const historyCalls: HistoryInput[] = []
  const rendered = new Map<string, string[]>()
  const sessions: Session[] = []
  const permission: Record<string, any[]> = {}
  const question: Record<string, any[]> = {}
  const status: Record<string, unknown> = {}

  currentSDK = {
    backend: {
      common: {
        sessions: {
          get: handlers.get ?? (async (input) => session(input.sessionID)),
          history: async (input: HistoryInput) => {
            historyCalls.push(input)
            return handlers.history?.(input) ?? { items: [] }
          },
          activity: handlers.activity ?? (async () => ({})),
        },
        permissions: { pending: handlers.permissions ?? (async () => []) },
        questions: { pending: handlers.questions ?? (async () => []) },
      },
      capabilities: {
        sessionExtrasV2: {
          pending: handlers.pending ?? (async () => snapshot([])),
          updatePending: handlers.update ?? (async () => snapshot([])),
          removePending: async () => snapshot([]),
          reorderPending: async () => snapshot([]),
          resumePending: handlers.resume ?? (async () => snapshot([])),
        },
      },
    },
    v2Event: {
      listen(callback: (envelope: { readonly details: AppEvent }) => void) {
        listener = callback
        return () => {
          listener = undefined
        }
      },
    },
    v2Handoff: {
      prepare(sessionID: string) {
        handoffs.set(sessionID, [])
      },
      read(sessionID: string) {
        return [...(handoffs.get(sessionID) ?? [])]
      },
      complete(sessionID: string) {
        handoffs.delete(sessionID)
      },
    },
  }
  currentSync = {
    data: { session: sessions, permission, question, session_status: status },
    set(type: string, sessionID: string, value: any) {
      if (type === "message")
        rendered.set(
          sessionID,
          value.map((item: { readonly id: string }) => item.id),
        )
      if (type === "permission") permission[sessionID] = [...value]
      if (type === "question") question[sessionID] = [...value]
      if (type === "session_status") status[sessionID] = value
    },
    session: {
      remember(value: Session) {
        const index = sessions.findIndex((item) => item.id === value.id)
        if (index === -1) sessions.push(value)
        if (index !== -1) sessions[index] = value
      },
    },
  }

  return {
    historyCalls,
    sessions,
    permission,
    question,
    status,
    rendered,
    prepare(sessionID: string) {
      currentSDK.v2Handoff.prepare(sessionID)
    },
    emit(event: AppEvent) {
      const sessionID =
        event.type === "timeline.updated" ? event.item.sessionID : "sessionID" in event ? event.sessionID : undefined
      const events = sessionID ? handoffs.get(sessionID) : undefined
      if (events) events.push(event)
      listener?.({ details: event })
    },
  }
}

const mount = (sessionID: Accessor<string | undefined>) =>
  createRoot((dispose) => {
    disposers.push(dispose)
    return createSessionV2Runtime({ sessionID })
  })

const waitFor = async (condition: () => boolean, attempts = 50) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("condition was not reached")
}

describe("session V2 runtime recovery", () => {
  test("retains canonical selection from the fresh-client session probe", async () => {
    const sessionID = "runtime_canonical_selection"
    let gets = 0
    setup({
      get: async () => {
        gets++
        return session(sessionID, {
          agent: "review",
          model: { providerID: "openai", id: "gpt-5", variant: "high" },
        })
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)

    expect(gets).toBe(1)
    expect(runtime.session()).toMatchObject({
      id: sessionID,
      agent: "review",
      model: { providerID: "openai", id: "gpt-5", variant: "high" },
    })
  })

  test("keeps a newer canonical selection event received during initial load", async () => {
    const sessionID = "runtime_canonical_selection_event"
    const history = Promise.withResolvers<HistoryPage>()
    const updated = session(sessionID, {
      agent: "review",
      model: { providerID: "openai", id: "gpt-5", variant: "high" },
    })
    const harness = setup({
      get: async () =>
        session(sessionID, {
          agent: "build",
          model: { providerID: "anthropic", id: "claude", variant: "low" },
        }),
      history: async () => history.promise,
    })
    const runtime = mount(() => sessionID)

    await waitFor(() => harness.historyCalls.length === 1)
    harness.emit({ type: "session.updated", session: updated })
    history.resolve({ items: [] })
    await waitFor(runtime.ready)

    expect(runtime.session()).toEqual(updated)
  })

  test("hydrates and updates V2 permission and question requests in the session UI store", async () => {
    const sessionID = "runtime_requests"
    const permission = {
      id: "per_initial",
      sessionID,
      action: "bash",
      resources: ["git status"],
      save: ["git *"],
    } satisfies AppPermissionRequest
    const question = {
      id: "que_initial",
      sessionID,
      questions: [{ question: "Continue?", header: "Confirm", options: [{ label: "Yes", description: "Run" }] }],
    } satisfies AppQuestionRequest
    const harness = setup({
      permissions: async () => [permission, { ...permission, id: "per_other", sessionID: "other" }],
      questions: async () => [question],
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    expect(harness.permission[sessionID]).toEqual([
      {
        id: "per_initial",
        sessionID,
        permission: "bash",
        patterns: ["git status"],
        always: ["git *"],
        metadata: {},
        tool: undefined,
        backend: "v2",
      },
    ])
    expect(harness.permission.other.map((item) => item.id)).toEqual(["per_other"])
    expect(harness.question[sessionID]?.[0]).toMatchObject({
      id: "que_initial",
      sessionID,
      backend: "v2",
      questions: [{ question: "Continue?", header: "Confirm" }],
    })

    harness.emit({
      type: "permission.requested",
      request: { id: "per_live", sessionID, action: "read", resources: ["README.md"] },
    })
    harness.emit({
      type: "question.requested",
      request: { id: "que_live", sessionID: "child", questions: [{ question: "Which?", options: [] }] },
    })
    expect(harness.permission[sessionID].map((item) => item.id)).toEqual(["per_initial", "per_live"])
    expect(harness.question[sessionID].map((item) => item.id)).toEqual(["que_initial"])
    expect(harness.question.child.map((item) => item.id)).toEqual(["que_live"])

    harness.emit({ type: "permission.replied", sessionID, requestID: "per_initial" })
    harness.emit({ type: "question.rejected", sessionID, requestID: "que_initial" })
    expect(harness.permission[sessionID].map((item) => item.id)).toEqual(["per_live"])
    expect(harness.question[sessionID]).toEqual([])
  })

  test("retains V1 requests when a V2 snapshot is replaced", async () => {
    const sessionID = "runtime_mixed_requests"
    const harness = setup({
      permissions: async () => [{ id: "per_v2", sessionID, action: "read", resources: ["README.md"] }],
      questions: async () => [{ id: "que_v2", sessionID, questions: [] }],
    })
    harness.permission[sessionID] = [
      {
        id: "per_v1",
        sessionID,
        permission: "bash",
        patterns: ["pwd"],
        always: [],
        metadata: {},
      } satisfies PermissionRequest,
    ]
    harness.question[sessionID] = [{ id: "que_v1", sessionID, questions: [] } satisfies QuestionRequest]

    const runtime = mount(() => sessionID)
    await waitFor(runtime.ready)

    expect(harness.permission[sessionID].map((item) => item.id)).toEqual(["per_v1", "per_v2"])
    expect(harness.question[sessionID].map((item) => item.id)).toEqual(["que_v1", "que_v2"])
  })

  test.each(["session.created", "session.updated"] as const)(
    "retains descendant metadata from %s events for request lookup",
    async (type) => {
      const sessionID = `runtime_descendant_${type}`
      const child = { ...session("child"), parentID: sessionID }
      const harness = setup()
      const runtime = mount(() => sessionID)

      await waitFor(runtime.ready, 500)
      harness.emit({ type, session: child })
      harness.emit({
        type: "question.requested",
        request: { id: "que_child", sessionID: child.id, questions: [] },
      })

      expect(harness.sessions.find((item) => item.id === child.id)?.parentID).toBe(sessionID)
      expect(sessionQuestionRequest(harness.sessions, harness.question, sessionID)?.id).toBe("que_child")
    },
  )

  test("hydrates canonical request-session ancestry for descendant lookup after reload", async () => {
    const sessionID = "runtime_descendant_snapshot"
    const child = { ...session("runtime_descendant_child"), parentID: sessionID }
    const grandchild = { ...session("runtime_descendant_grandchild"), parentID: child.id }
    const gets: string[] = []
    const harness = setup({
      get: async (input) => {
        gets.push(input.sessionID)
        if (input.sessionID === child.id) return child
        if (input.sessionID === grandchild.id) return grandchild
        return session(input.sessionID)
      },
      questions: async () => [{ id: "que_grandchild", sessionID: grandchild.id, questions: [] }],
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)

    expect(gets).toEqual([sessionID, grandchild.id, child.id])
    expect(harness.sessions.find((item) => item.id === child.id)?.parentID).toBe(sessionID)
    expect(harness.sessions.find((item) => item.id === grandchild.id)?.parentID).toBe(child.id)
    expect(sessionQuestionRequest(harness.sessions, harness.question, sessionID)?.id).toBe("que_grandchild")
  })

  test("does not overwrite newer descendant metadata received during snapshot hydration", async () => {
    const sessionID = "runtime_descendant_snapshot_event"
    const childID = "runtime_descendant_snapshot_event_child"
    const childResult = Promise.withResolvers<AppSession>()
    let childGets = 0
    const harness = setup({
      get: async (input) => {
        if (input.sessionID !== childID) return session(input.sessionID)
        childGets++
        return childResult.promise
      },
      permissions: async () => [{ id: "per_child", sessionID: childID, action: "read", resources: ["README.md"] }],
    })
    const runtime = mount(() => sessionID)

    await waitFor(() => childGets === 1)
    harness.emit({
      type: "session.updated",
      session: { ...session(childID), parentID: sessionID, title: "newer child" },
    })
    childResult.resolve({ ...session(childID), parentID: sessionID, title: "stale child" })
    await waitFor(runtime.ready)

    expect(harness.sessions.find((item) => item.id === childID)?.title).toBe("newer child")
    expect(sessionPermissionRequest(harness.sessions, harness.permission, sessionID)?.id).toBe("per_child")
  })

  test("replays events received while no new-session route subscriber is mounted", async () => {
    const id = "runtime_new_session_handoff"
    const [sessionID, setSessionID] = createSignal<string | undefined>()
    const harness = setup()
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    harness.prepare(id)
    disposers.pop()?.()
    harness.emit({ type: "session.pending.promoted", sessionID: id, item: timeline(id, "promoted", 1) })
    setSessionID(id)

    const adopted = mount(sessionID)

    await waitFor(() => adopted.ready() && harness.rendered.get(id)?.includes("promoted") === true)
    expect(harness.rendered.get(id)).toEqual(["promoted"])
  })

  test("resyncs one session after an event projection is invalidated", async () => {
    const sessionID = "runtime_targeted_resync"
    let historyCalls = 0
    const harness = setup({
      history: async () => {
        historyCalls++
        return { items: [timeline(sessionID, historyCalls === 1 ? "initial" : "canonical", historyCalls)] }
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    harness.emit({ type: "session.resync", sessionID })
    await waitFor(() => historyCalls === 2 && harness.rendered.get(sessionID)?.includes("canonical") === true)

    expect(harness.rendered.get(sessionID)).toEqual(["canonical"])
  })

  test("clears canonical request waits on interruption while preserving idle activity", async () => {
    const sessionID = "runtime_interrupted_requests"
    let interrupted = false
    const permission = {
      id: "per_interrupted",
      sessionID,
      action: "bash",
      resources: ["git status"],
    } satisfies AppPermissionRequest
    const question = {
      id: "que_interrupted",
      sessionID,
      questions: [{ question: "Continue?", options: [] }],
    } satisfies AppQuestionRequest
    const harness = setup({
      activity: async (): Promise<Readonly<Record<string, SessionActivity>>> =>
        interrupted ? {} : { [sessionID]: { type: "running" } },
      permissions: async () => (interrupted ? [] : [permission]),
      questions: async () => (interrupted ? [] : [question]),
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    expect(harness.permission[sessionID].map((item) => item.id)).toEqual([permission.id])
    expect(harness.question[sessionID].map((item) => item.id)).toEqual([question.id])
    expect(harness.status[sessionID]).toEqual({ type: "busy" })

    interrupted = true
    harness.emit({ type: "session.resync", sessionID })
    harness.emit({ type: "session.activity", sessionID, activity: { type: "idle" } })
    await waitFor(
      () =>
        harness.permission[sessionID]?.length === 0 &&
        harness.question[sessionID]?.length === 0 &&
        (harness.status[sessionID] as { type?: string } | undefined)?.type === "idle",
    )

    expect(runtime.ready()).toBe(true)
    expect(harness.status[sessionID]).toEqual({ type: "idle" })
  })

  test("pages reconnect snapshots when more than 200 items are loaded", async () => {
    const sessionID = "runtime_paged"
    const latest = Array.from({ length: 200 }, (_, index) => timeline(sessionID, `item_${250 - index}`, 250 - index))
    const older = Array.from({ length: 50 }, (_, index) => timeline(sessionID, `item_${50 - index}`, 50 - index))
    const harness = setup({
      history: async (input) =>
        input.cursor === "older" ? { items: older, next: undefined } : { items: latest, next: "older" },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await runtime.history.loadMore()
    expect(harness.rendered.get(sessionID)).toHaveLength(250)

    harness.historyCalls.splice(0)
    harness.emit({ type: "server.connected" })
    await waitFor(() => harness.historyCalls.length === 2 && !runtime.pending.loading())

    expect(harness.historyCalls).toEqual([
      { sessionID, limit: 200, cursor: undefined },
      { sessionID, limit: 50, cursor: "older" },
    ])
    expect(harness.rendered.get(sessionID)).toHaveLength(250)
  })

  test("retains the raw history depth when hidden timeline rows are not projected", async () => {
    const sessionID = "runtime_paged_hidden"
    const latest = Array.from({ length: 200 }, (_, index) =>
      index % 2 === 0
        ? timeline(sessionID, `visible_${index}`, 250 - index)
        : hiddenTimeline(sessionID, `hidden_${index}`, 250 - index),
    )
    const older = Array.from({ length: 50 }, (_, index) => timeline(sessionID, `older_${index}`, 50 - index))
    const harness = setup({
      history: async (input) =>
        input.cursor === "older" ? { items: older, next: undefined } : { items: latest, next: "older" },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await runtime.history.loadMore()
    expect(harness.rendered.get(sessionID)).toHaveLength(150)

    harness.historyCalls.splice(0)
    harness.emit({ type: "server.connected" })
    await waitFor(() => harness.historyCalls.length === 2 && !runtime.pending.loading())

    expect(harness.historyCalls).toEqual([
      { sessionID, limit: 200, cursor: undefined },
      { sessionID, limit: 50, cursor: "older" },
    ])
    expect(harness.rendered.get(sessionID)).toHaveLength(150)
  })

  test("replays events buffered by a failed reconnect resync", async () => {
    const sessionID = "runtime_resync_failure"
    const reconnect = Promise.withResolvers<HistoryPage>()
    let historyCalls = 0
    const harness = setup({
      history: async () => {
        historyCalls++
        if (historyCalls === 1) return { items: [timeline(sessionID, "initial", 1)] }
        return reconnect.promise
      },
    })
    const runtime = mount(() => sessionID)
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      await waitFor(runtime.ready)
      harness.emit({ type: "server.connected" })
      await waitFor(() => historyCalls === 2)
      harness.emit({ type: "timeline.updated", item: timeline(sessionID, "buffered", 2) })
      harness.emit({
        type: "permission.requested",
        request: { id: "permission-buffered", sessionID, action: "bash", resources: ["pwd"] },
      })
      reconnect.reject(new Error("offline"))
      await waitFor(() => harness.rendered.get(sessionID)?.includes("buffered") === true)

      expect(harness.rendered.get(sessionID)).toEqual(["initial", "buffered"])
      expect(harness.permission[sessionID].map((item) => item.id)).toEqual(["permission-buffered"])
      expect(runtime.pending.loading()).toBe(false)
      expect(runtime.history.loading()).toBe(false)
    } finally {
      error.mockRestore()
    }
  })

  test("invalidates an older pending refresh when resync starts", async () => {
    const sessionID = "runtime_pending_resync"
    const stale = Promise.withResolvers<PendingSessionSnapshot>()
    const initial = queued(sessionID, "initial")
    const canonical = queued(sessionID, "canonical")
    let pendingCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return snapshot([initial])
        if (pendingCalls === 2) return stale.promise
        return snapshot([canonical])
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    const refresh = runtime.pending.refresh()
    await waitFor(() => pendingCalls === 2)
    harness.emit({ type: "server.connected" })
    await waitFor(() => runtime.pending.items()[0]?.id === canonical.id && !runtime.pending.loading())

    stale.resolve(snapshot([queued(sessionID, "stale")]))
    await refresh
    expect(runtime.pending.items().map((item) => item.id)).toEqual([canonical.id])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("invalidates an older pending refresh when the session generation changes", async () => {
    const stale = Promise.withResolvers<PendingSessionSnapshot>()
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_generation_a")
    let oldCalls = 0
    setup({
      pending: async (input) => {
        if (input.sessionID === "runtime_generation_b") return snapshot([queued(input.sessionID, "session_b")])
        oldCalls++
        if (oldCalls === 1) return snapshot([queued(input.sessionID, "session_a")])
        return stale.promise
      },
    })
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    const refresh = runtime.pending.refresh()
    await waitFor(() => oldCalls === 2)
    setSessionID("runtime_generation_b")
    await waitFor(() => runtime.pending.items()[0]?.id === "session_b")

    stale.resolve(snapshot([queued("runtime_generation_a", "stale")]))
    await refresh
    expect(runtime.pending.items().map((item) => item.id)).toEqual(["session_b"])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("catches a detached pending refresh failure and retries the coalesced refresh", async () => {
    const sessionID = "runtime_pending_retry"
    const canonical = queued(sessionID, "canonical")
    let pendingCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return snapshot([queued(sessionID, "initial")])
        if (pendingCalls === 2) throw new Error("temporary failure")
        return snapshot([canonical])
      },
    })
    const runtime = mount(() => sessionID)
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      await waitFor(runtime.ready)
      harness.emit({ type: "session.pending.changed", sessionID })
      await waitFor(() => pendingCalls === 3 && runtime.pending.items()[0]?.id === canonical.id)

      expect(runtime.pending.loading()).toBe(false)
      expect(error).toHaveBeenCalledTimes(1)
    } finally {
      error.mockRestore()
    }
  })

  test("coalesces pending events during a detached refresh and skips stale-generation retries", async () => {
    const firstRefresh = Promise.withResolvers<PendingSessionSnapshot>()
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_detached_a")
    const calls: string[] = []
    const harness = setup({
      pending: async (input) => {
        calls.push(input.sessionID)
        if (input.sessionID === "runtime_detached_b") return snapshot([queued(input.sessionID, "session_b")])
        if (calls.filter((id) => id === "runtime_detached_a").length === 1)
          return snapshot([queued(input.sessionID, "session_a")])
        return firstRefresh.promise
      },
    })
    const runtime = mount(sessionID)
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      await waitFor(runtime.ready)
      harness.emit({ type: "session.pending.changed", sessionID: "runtime_detached_a" })
      harness.emit({ type: "session.pending.changed", sessionID: "runtime_detached_a" })
      await waitFor(() => calls.filter((id) => id === "runtime_detached_a").length === 2)
      expect(calls.filter((id) => id === "runtime_detached_a")).toHaveLength(2)

      setSessionID("runtime_detached_b")
      await waitFor(() => runtime.ready() && runtime.pending.items()[0]?.id === "session_b")
      firstRefresh.reject(new Error("stale failure"))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(calls.filter((id) => id === "runtime_detached_a")).toHaveLength(2)
      expect(runtime.pending.items().map((item) => item.id)).toEqual(["session_b"])
      expect(error).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
    }
  })

  test("uses a successful mutation snapshot when canonical reconciliation fails", async () => {
    const sessionID = "runtime_mutation_fallback"
    const updated = queued(sessionID, "pending", "updated")
    let pendingCalls = 0
    setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return snapshot([queued(sessionID, "pending", "old")])
        throw new Error("follow-up failed")
      },
      update: async () => snapshot([updated]),
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await expect(runtime.pending.update("pending", { text: "updated" })).resolves.toBe(true)

    expect(runtime.pending.items()).toEqual([updated])
    expect(runtime.pending.loading()).toBe(false)
    expect(runtime.pending.mutating()).toBe(false)
  })

  test("tracks and resumes the server-owned paused state", async () => {
    const sessionID = "runtime_paused"
    let resumed = 0
    let paused = true
    setup({
      pending: async () => snapshot([queued(sessionID, "pending")], paused),
      resume: async () => {
        resumed++
        paused = false
        return snapshot([queued(sessionID, "pending")], false)
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    expect(runtime.pending.paused()).toBe(true)
    await expect(runtime.pending.resume()).resolves.toBe(true)
    expect(resumed).toBe(1)
    expect(runtime.pending.paused()).toBe(false)
  })

  test("reconciles canonical pending state after a mutation is rejected", async () => {
    const sessionID = "runtime_mutation_rejected"
    const canonical = queued(sessionID, "canonical")
    let pendingCalls = 0
    setup({
      pending: async () => {
        pendingCalls++
        return snapshot(pendingCalls === 1 ? [queued(sessionID, "stale")] : [canonical])
      },
      update: async () => {
        throw new Error("conflict")
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await expect(runtime.pending.update("stale", { text: "changed" })).rejects.toThrow("conflict")

    expect(runtime.pending.items()).toEqual([canonical])
    expect(runtime.pending.loading()).toBe(false)
    expect(runtime.pending.mutating()).toBe(false)
  })

  test("does not overwrite a newer event snapshot with a delayed mutation response", async () => {
    const sessionID = "runtime_mutation_event"
    const mutationResult = Promise.withResolvers<PendingSessionSnapshot>()
    const updated = queued(sessionID, "pending", "updated")
    const stale = queued(sessionID, "pending", "stale")
    let pendingCalls = 0
    let mutationCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return snapshot([queued(sessionID, "pending", "old")])
        if (pendingCalls === 2) return snapshot([updated])
        throw new Error("follow-up failed")
      },
      update: async () => {
        mutationCalls++
        return mutationResult.promise
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    const mutation = runtime.pending.update("pending", { text: "updated" })
    await waitFor(() => mutationCalls === 1)
    harness.emit({ type: "session.pending.changed", sessionID })
    await waitFor(() => pendingCalls === 2)

    await waitFor(() => runtime.pending.items()[0]?.text === "updated")
    mutationResult.resolve(snapshot([stale]))
    await expect(mutation).resolves.toBe(true)
    expect(runtime.pending.items()).toEqual([updated])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("does not resurrect a pending item promoted during a mutation", async () => {
    const sessionID = "runtime_mutation_promotion"
    const staleMutation = Promise.withResolvers<PendingSessionSnapshot>()
    let pendingCalls = 0
    let mutationCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return snapshot([queued(sessionID, "pending")])
        if (pendingCalls === 2) return snapshot([])
        throw new Error("follow-up failed")
      },
      update: async () => {
        mutationCalls++
        return staleMutation.promise
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    const mutation = runtime.pending.update("pending", { text: "updated" })
    await waitFor(() => mutationCalls === 1)
    harness.emit({
      type: "session.pending.promoted",
      sessionID,
      item: timeline(sessionID, "pending", 2),
    })
    await waitFor(() => pendingCalls === 2 && runtime.pending.items().length === 0)

    staleMutation.resolve(snapshot([queued(sessionID, "pending", "stale")]))
    await expect(mutation).resolves.toBe(true)
    expect(runtime.pending.items()).toEqual([])
    expect(harness.rendered.get(sessionID)).toContain("pending")
    expect(runtime.pending.loading()).toBe(false)
    expect(runtime.pending.mutating()).toBe(false)
  })

  test("does not retarget a queued pending mutation after the session changes", async () => {
    const firstResult = Promise.withResolvers<PendingSessionSnapshot>()
    const calls: Array<{ sessionID: string; messageID: string; text?: string }> = []
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_mutation_session_a")
    setup({
      pending: async (input) => snapshot([queued(input.sessionID, `${input.sessionID}_pending`)]),
      update: async (input) => {
        calls.push(input)
        if (calls.length === 1) return firstResult.promise
        return snapshot([])
      },
    })
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    const first = runtime.pending.update("session_a_pending", { text: "first" })
    await waitFor(() => calls.length === 1)
    const second = runtime.pending.update("session_a_pending", { text: "second" })

    setSessionID("runtime_mutation_session_b")
    await waitFor(() => runtime.ready() && runtime.pending.items()[0]?.sessionID === "runtime_mutation_session_b")
    firstResult.resolve(snapshot([]))

    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(false)
    expect(calls.map((call) => call.sessionID)).toEqual(["runtime_mutation_session_a"])
  })

  test("does not let a slow mutation in the previous session block the current session", async () => {
    const firstResult = Promise.withResolvers<PendingSessionSnapshot>()
    const calls: string[] = []
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_slow_session_a")
    setup({
      pending: async (input) => snapshot([queued(input.sessionID, `${input.sessionID}_pending`)]),
      update: async (input) => {
        calls.push(input.sessionID)
        if (input.sessionID === "runtime_slow_session_a") return firstResult.promise
        return snapshot([])
      },
    })
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    const first = runtime.pending.update("runtime_slow_session_a_pending", { text: "first" })
    await waitFor(() => calls.length === 1)

    setSessionID("runtime_slow_session_b")
    await waitFor(() => runtime.ready() && runtime.pending.items()[0]?.sessionID === "runtime_slow_session_b")
    const second = runtime.pending.update("runtime_slow_session_b_pending", { text: "second" })

    await waitFor(() => calls.includes("runtime_slow_session_b"))
    await expect(second).resolves.toBe(true)

    firstResult.resolve(snapshot([]))
    await expect(first).resolves.toBe(true)
  })

  test("retries a transient initial load failure without an SSE reconnect", async () => {
    const sessionID = "runtime_initial_retry"
    let historyCalls = 0
    const harness = setup({
      history: async () => {
        historyCalls++
        if (historyCalls === 1) throw new Error("transient")
        return { items: [timeline(sessionID, "recovered", 1)] }
      },
    })
    harness.prepare(sessionID)
    const runtime = mount(() => sessionID)
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      await waitFor(() => historyCalls === 1)
      expect(runtime.ready()).toBe(false)

      harness.emit({ type: "timeline.updated", item: timeline(sessionID, "handoff", 2) })
      await waitFor(runtime.ready, 500)
      expect(historyCalls).toBe(2)
      expect(harness.rendered.get(sessionID)).toEqual(["recovered", "handoff"])
      expect(runtime.pending.loading()).toBe(false)
      expect(runtime.history.loading()).toBe(false)
    } finally {
      error.mockRestore()
    }
  })

  test("cancels a scheduled initial retry when the session changes", async () => {
    const first = "runtime_retry_session_a"
    const second = "runtime_retry_session_b"
    const calls: string[] = []
    const [sessionID, setSessionID] = createSignal<string | undefined>(first)
    const harness = setup({
      history: async (input) => {
        calls.push(input.sessionID)
        if (input.sessionID === first) throw new Error("transient")
        return { items: [timeline(second, "session_b", 1)] }
      },
    })
    const runtime = mount(sessionID)

    await waitFor(() => calls.includes(first))
    setSessionID(second)
    await waitFor(() => runtime.ready() && harness.rendered.get(second)?.includes("session_b") === true)
    await new Promise((resolve) => setTimeout(resolve, 150))

    expect(calls.filter((id) => id === first)).toHaveLength(1)
    expect(harness.rendered.get(second)).toEqual(["session_b"])
  })

  test("clears history loading after loadMore fails", async () => {
    const sessionID = "runtime_load_more_failure"
    const initial = Array.from({ length: 200 }, (_, index) => timeline(sessionID, `item_${index}`, index))
    const harness = setup({
      history: async (input) => {
        if (input.cursor) throw new Error("older page failed")
        return { items: initial, next: "older" }
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await expect(runtime.history.loadMore()).rejects.toThrow("older page failed")
    expect(runtime.history.loading()).toBe(false)
    expect(harness.historyCalls).toHaveLength(2)
  })
})
