import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import type { Accessor } from "solid-js"
import type { AppEvent, PendingSessionInput, TimelineItem } from "./backend"

const SolidClient = require("solid-js/dist/solid.cjs") as typeof import("solid-js")
const { createRoot, createSignal } = SolidClient

type HistoryInput = { readonly sessionID: string; readonly limit?: number; readonly cursor?: string }
type HistoryPage = { readonly items: readonly TimelineItem[]; readonly previous?: string; readonly next?: string }
type RuntimeHandlers = {
  readonly get?: (input: { readonly sessionID: string }) => Promise<unknown>
  readonly history?: (input: HistoryInput) => Promise<HistoryPage>
  readonly activity?: () => Promise<Record<string, { readonly type: "running" }>>
  readonly pending?: (input: { readonly sessionID: string }) => Promise<readonly PendingSessionInput[]>
  readonly update?: (input: {
    readonly sessionID: string
    readonly messageID: string
    readonly text?: string
    readonly delivery?: "steer" | "queue"
  }) => Promise<readonly PendingSessionInput[]>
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

const setup = (handlers: RuntimeHandlers = {}) => {
  let listener: ((envelope: { readonly details: AppEvent }) => void) | undefined
  const handoffs = new Map<string, AppEvent[]>()
  const historyCalls: HistoryInput[] = []
  const rendered = new Map<string, string[]>()

  currentSDK = {
    backend: {
      common: {
        sessions: {
          get: handlers.get ?? (async () => ({})),
          history: async (input: HistoryInput) => {
            historyCalls.push(input)
            return handlers.history?.(input) ?? { items: [] }
          },
          activity: handlers.activity ?? (async () => ({})),
        },
      },
      capabilities: {
        sessionExtrasV2: {
          pending: handlers.pending ?? (async () => []),
          updatePending: handlers.update ?? (async () => []),
          removePending: async () => [],
          reorderPending: async () => [],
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
    set(type: string, sessionID: string, value: readonly { readonly id: string }[]) {
      if (type === "message") rendered.set(sessionID, value.map((item) => item.id))
    },
  }

  return {
    historyCalls,
    rendered,
    prepare(sessionID: string) {
      currentSDK.v2Handoff.prepare(sessionID)
    },
    emit(event: AppEvent) {
      const sessionID = event.type === "timeline.updated" ? event.item.sessionID : "sessionID" in event ? event.sessionID : undefined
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

const waitFor = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("condition was not reached")
}

describe("session V2 runtime recovery", () => {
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
      reconnect.reject(new Error("offline"))
      await waitFor(() => harness.rendered.get(sessionID)?.includes("buffered") === true)

      expect(harness.rendered.get(sessionID)).toEqual(["initial", "buffered"])
      expect(runtime.pending.loading()).toBe(false)
      expect(runtime.history.loading()).toBe(false)
    } finally {
      error.mockRestore()
    }
  })

  test("invalidates an older pending refresh when resync starts", async () => {
    const sessionID = "runtime_pending_resync"
    const stale = Promise.withResolvers<readonly PendingSessionInput[]>()
    const initial = queued(sessionID, "initial")
    const canonical = queued(sessionID, "canonical")
    let pendingCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return [initial]
        if (pendingCalls === 2) return stale.promise
        return [canonical]
      },
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    const refresh = runtime.pending.refresh()
    await waitFor(() => pendingCalls === 2)
    harness.emit({ type: "server.connected" })
    await waitFor(() => runtime.pending.items()[0]?.id === canonical.id && !runtime.pending.loading())

    stale.resolve([queued(sessionID, "stale")])
    await refresh
    expect(runtime.pending.items().map((item) => item.id)).toEqual([canonical.id])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("invalidates an older pending refresh when the session generation changes", async () => {
    const stale = Promise.withResolvers<readonly PendingSessionInput[]>()
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_generation_a")
    let oldCalls = 0
    setup({
      pending: async (input) => {
        if (input.sessionID === "runtime_generation_b") return [queued(input.sessionID, "session_b")]
        oldCalls++
        if (oldCalls === 1) return [queued(input.sessionID, "session_a")]
        return stale.promise
      },
    })
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    const refresh = runtime.pending.refresh()
    await waitFor(() => oldCalls === 2)
    setSessionID("runtime_generation_b")
    await waitFor(() => runtime.pending.items()[0]?.id === "session_b")

    stale.resolve([queued("runtime_generation_a", "stale")])
    await refresh
    expect(runtime.pending.items().map((item) => item.id)).toEqual(["session_b"])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("uses a successful mutation snapshot when canonical reconciliation fails", async () => {
    const sessionID = "runtime_mutation_fallback"
    const updated = queued(sessionID, "pending", "updated")
    let pendingCalls = 0
    setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return [queued(sessionID, "pending", "old")]
        throw new Error("follow-up failed")
      },
      update: async () => [updated],
    })
    const runtime = mount(() => sessionID)

    await waitFor(runtime.ready)
    await expect(runtime.pending.update("pending", { text: "updated" })).resolves.toBe(true)

    expect(runtime.pending.items()).toEqual([updated])
    expect(runtime.pending.loading()).toBe(false)
    expect(runtime.pending.mutating()).toBe(false)
  })

  test("reconciles canonical pending state after a mutation is rejected", async () => {
    const sessionID = "runtime_mutation_rejected"
    const canonical = queued(sessionID, "canonical")
    let pendingCalls = 0
    setup({
      pending: async () => {
        pendingCalls++
        return pendingCalls === 1 ? [queued(sessionID, "stale")] : [canonical]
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
    const mutationResult = Promise.withResolvers<readonly PendingSessionInput[]>()
    const updated = queued(sessionID, "pending", "updated")
    const stale = queued(sessionID, "pending", "stale")
    let pendingCalls = 0
    let mutationCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return [queued(sessionID, "pending", "old")]
        if (pendingCalls === 2) return [updated]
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
    mutationResult.resolve([stale])
    await expect(mutation).resolves.toBe(true)
    expect(runtime.pending.items()).toEqual([updated])
    expect(runtime.pending.loading()).toBe(false)
  })

  test("does not resurrect a pending item promoted during a mutation", async () => {
    const sessionID = "runtime_mutation_promotion"
    const staleMutation = Promise.withResolvers<readonly PendingSessionInput[]>()
    let pendingCalls = 0
    let mutationCalls = 0
    const harness = setup({
      pending: async () => {
        pendingCalls++
        if (pendingCalls === 1) return [queued(sessionID, "pending")]
        if (pendingCalls === 2) return []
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

    staleMutation.resolve([queued(sessionID, "pending", "stale")])
    await expect(mutation).resolves.toBe(true)
    expect(runtime.pending.items()).toEqual([])
    expect(harness.rendered.get(sessionID)).toContain("pending")
    expect(runtime.pending.loading()).toBe(false)
    expect(runtime.pending.mutating()).toBe(false)
  })

  test("does not retarget a queued pending mutation after the session changes", async () => {
    const firstResult = Promise.withResolvers<readonly PendingSessionInput[]>()
    const calls: Array<{ sessionID: string; messageID: string; text?: string }> = []
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_mutation_session_a")
    setup({
      pending: async (input) => [queued(input.sessionID, `${input.sessionID}_pending`)],
      update: async (input) => {
        calls.push(input)
        if (calls.length === 1) return firstResult.promise
        return []
      },
    })
    const runtime = mount(sessionID)

    await waitFor(runtime.ready)
    const first = runtime.pending.update("session_a_pending", { text: "first" })
    await waitFor(() => calls.length === 1)
    const second = runtime.pending.update("session_a_pending", { text: "second" })

    setSessionID("runtime_mutation_session_b")
    await waitFor(() => runtime.ready() && runtime.pending.items()[0]?.sessionID === "runtime_mutation_session_b")
    firstResult.resolve([])

    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(false)
    expect(calls.map((call) => call.sessionID)).toEqual(["runtime_mutation_session_a"])
  })

  test("does not let a slow mutation in the previous session block the current session", async () => {
    const firstResult = Promise.withResolvers<readonly PendingSessionInput[]>()
    const calls: string[] = []
    const [sessionID, setSessionID] = createSignal<string | undefined>("runtime_slow_session_a")
    setup({
      pending: async (input) => [queued(input.sessionID, `${input.sessionID}_pending`)],
      update: async (input) => {
        calls.push(input.sessionID)
        if (input.sessionID === "runtime_slow_session_a") return firstResult.promise
        return []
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

    firstResult.resolve([])
    await expect(first).resolves.toBe(true)
  })

  test("retries a transient initial load failure on server.connected", async () => {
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
      await waitFor(() => historyCalls === 1 && !runtime.loading())
      expect(runtime.ready()).toBe(false)
      expect(runtime.pending.loading()).toBe(false)
      expect(runtime.history.loading()).toBe(false)

      harness.emit({ type: "timeline.updated", item: timeline(sessionID, "handoff", 2) })
      harness.emit({ type: "server.connected" })
      await waitFor(runtime.ready)
      expect(harness.rendered.get(sessionID)).toEqual(["recovered", "handoff"])
      expect(runtime.pending.loading()).toBe(false)
      expect(runtime.history.loading()).toBe(false)
    } finally {
      error.mockRestore()
    }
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
