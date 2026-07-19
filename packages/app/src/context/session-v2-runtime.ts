import { batch, createEffect, on, onCleanup, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import { useSDK } from "./sdk"
import {
  DEFAULT_SESSION_V2_PROJECTION_LIMIT,
  createSessionV2Projection,
  groupSessionV2Parts,
  mergeSessionV2ProjectionHistory,
  reduceSessionV2Projection,
  type SessionV2Projection,
} from "./session-v2-projection"
import type { AppEvent, PendingSessionInput, TimelineItem } from "./backend"
import { useSync } from "./sync"

export type SessionBackendKind = "checking" | "v1" | "v2"

const knownV2Sessions = new Set<string>()

export function rememberV2Session(sessionID: string) {
  knownV2Sessions.add(sessionID)
}

export function createSessionV2Runtime(input: { sessionID: Accessor<string | undefined> }) {
  const sdk = useSDK()
  const sync = useSync()
  const [state, setState] = createStore({
    sessionID: undefined as string | undefined,
    mode: "checking" as SessionBackendKind,
    loading: false,
    ready: false,
    error: undefined as unknown,
    pending: [] as PendingSessionInput[],
    historyLoading: false,
    pendingLoading: false,
    pendingMutating: false,
  })

  let generation = 0
  let projection: SessionV2Projection | undefined
  let buffered: AppEvent[] = []
  let historyCursor: string | undefined
  let historyRequest = 0
  let pendingRequest = 0
  let mutationTail = Promise.resolve()
  let resyncRequest = 0
  let resyncing = false
  let resyncBuffered: AppEvent[] = []
  let pendingRevision = 0
  let pendingPromotionRevision = 0

  const apply = (next: SessionV2Projection) => {
    projection = next
    const parts = groupSessionV2Parts(next.parts)
    batch(() => {
      sync().set("message", next.sessionID, [...next.messages])
      for (const message of next.messages) sync().set("part", message.id, parts[message.id] ?? [])
      sync().set("session_status", next.sessionID, next.status)
    })
  }

  const readSnapshotHistory = async (sessionID: string, limit: number) => {
    const items: TimelineItem[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    let previous: string | undefined
    let next: string | undefined
    let remaining = Math.max(1, Math.floor(limit))

    while (remaining > 0) {
      const page = await sdk().backend.common.sessions.history({
        sessionID,
        limit: Math.min(DEFAULT_SESSION_V2_PROJECTION_LIMIT, remaining),
        cursor,
      })
      if (cursor === undefined) previous = page.previous
      items.push(...page.items)
      remaining -= page.items.length
      next = page.next
      if (!next || page.items.length === 0 || remaining <= 0) break
      if (seen.has(next)) {
        next = undefined
        break
      }
      seen.add(next)
      cursor = next
    }

    return { items, previous, next }
  }

  const readSnapshot = async (sessionID: string, limit = DEFAULT_SESSION_V2_PROJECTION_LIMIT) => {
    const [history, activity, pending] = await Promise.all([
      readSnapshotHistory(sessionID, limit),
      sdk().backend.common.sessions.activity(),
      sdk().backend.capabilities.sessionExtrasV2!.pending({ sessionID }),
    ])
    let next = createSessionV2Projection({ sessionID, items: history.items, limit })
    const active = activity[sessionID]
    if (active) {
      next = reduceSessionV2Projection(next, {
        type: "session.activity",
        sessionID,
        activity: active,
      })
    }
    return { history, pending, projection: next }
  }

  const reduce = (event: AppEvent) => {
    if (!projection) {
      buffered.push(event)
      return
    }
    const next = reduceSessionV2Projection(projection, event)
    if (next !== projection) apply(next)
  }

  const reduceMany = (next: SessionV2Projection, events: readonly AppEvent[]) => {
    for (const event of events) next = reduceSessionV2Projection(next, event)
    return next
  }

  const replacePending = (sessionID: string, items: readonly PendingSessionInput[]) => {
    if (input.sessionID() !== sessionID) return
    setState("pending", [...items])
  }

  const refreshPending = async (sessionID = input.sessionID()) => {
    if (!sessionID || state.mode !== "v2") return
    const currentGeneration = generation
    const currentResync = resyncRequest
    const request = ++pendingRequest
    setState("pendingLoading", true)
    try {
      const items = await sdk().backend.capabilities.sessionExtrasV2!.pending({ sessionID })
      if (
        request !== pendingRequest ||
        currentGeneration !== generation ||
        currentResync !== resyncRequest ||
        input.sessionID() !== sessionID
      )
        return
      replacePending(sessionID, items)
      pendingRevision++
    } finally {
      if (
        request === pendingRequest &&
        currentGeneration === generation &&
        currentResync === resyncRequest &&
        input.sessionID() === sessionID
      )
        setState("pendingLoading", false)
    }
  }

  const mutatePending = (operation: (sessionID: string) => Promise<readonly PendingSessionInput[]>) => {
    const sessionID = input.sessionID()
    const mutationGeneration = generation
    const task = mutationTail.then(async () => {
      if (
        !sessionID ||
        mutationGeneration !== generation ||
        input.sessionID() !== sessionID ||
        state.mode !== "v2"
      )
        return false
      const currentPending = pendingRevision
      const currentPendingPromotion = pendingPromotionRevision
      setState("pendingMutating", true)
      try {
        const items = await operation(sessionID)
        if (mutationGeneration !== generation || input.sessionID() !== sessionID || state.mode !== "v2") return true

        pendingRequest++
        if (currentPending === pendingRevision && currentPendingPromotion === pendingPromotionRevision) {
          replacePending(sessionID, items)
          pendingRevision++
        }
        try {
          await refreshPending(sessionID)
        } catch {
          // The mutation already succeeded; its returned snapshot remains the safe fallback.
        }
        return true
      } catch (error) {
        try {
          await refreshPending(sessionID)
        } catch {
          // Preserve the last known state when canonical reconciliation is unavailable.
        }
        throw error
      } finally {
        if (mutationGeneration === generation && input.sessionID() === sessionID) setState("pendingMutating", false)
      }
    })
    mutationTail = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  const load = async (sessionID: string, current: number) => {
    setState({
      sessionID,
      mode: "checking",
      loading: true,
      ready: false,
      error: undefined,
      pending: [],
      historyLoading: true,
      pendingLoading: true,
      pendingMutating: false,
    })
    projection = undefined
    buffered = []
    historyCursor = undefined

    try {
      if (!knownV2Sessions.has(sessionID)) {
        await sdk().backend.common.sessions.get({ sessionID })
        knownV2Sessions.add(sessionID)
      }

      const snapshotPendingRevision = pendingRevision
      const snapshot = await readSnapshot(sessionID)
      if (generation !== current || input.sessionID() !== sessionID) return

      const handoffEvents = sdk().v2Handoff.read(sessionID)

      let next = snapshot.projection
      historyCursor = snapshot.history.next
      apply(next)
      if (snapshotPendingRevision === pendingRevision) {
        replacePending(sessionID, snapshot.pending)
        pendingRevision++
      }
      const events = uniqueEvents([...handoffEvents, ...buffered])
      const refresh = events.some(
        (event) => event.type === "session.pending.changed" || event.type === "session.pending.promoted",
      )
      for (const event of events) reduce(event)
      buffered = []
      setState({
        sessionID,
        mode: "v2",
        loading: false,
        ready: true,
        error: undefined,
        historyLoading: false,
        pendingLoading: false,
      })
      sdk().v2Handoff.complete(sessionID)
      if (refresh) void refreshPending(sessionID)
    } catch (error) {
      if (generation !== current || input.sessionID() !== sessionID) return
      if (isV2SessionNotFoundError(error)) {
        projection = undefined
        buffered = []
        setState({
          sessionID,
          mode: "v1",
          loading: false,
          ready: true,
          error: undefined,
          pending: [],
          historyLoading: false,
          pendingLoading: false,
          pendingMutating: false,
        })
        return
      }
      setState({
        sessionID,
        mode: "checking",
        loading: false,
        ready: false,
        historyLoading: false,
        pendingLoading: false,
        pendingMutating: false,
        error,
      })
      console.error("[session-v2] failed to load session", { sessionID, error })
    }
  }

  createEffect(
    on(
      input.sessionID,
      (sessionID) => {
        const current = ++generation
        mutationTail = Promise.resolve()
        historyRequest++
        pendingRequest++
        resyncRequest++
        pendingRevision++
        pendingPromotionRevision++
        resyncing = false
        resyncBuffered = []
        projection = undefined
        buffered = []
        historyCursor = undefined
        if (!sessionID) {
          setState({
            sessionID: undefined,
            mode: "v1",
            loading: false,
            ready: true,
            error: undefined,
            pending: [],
            historyLoading: false,
            pendingLoading: false,
            pendingMutating: false,
          })
          return
        }
        void load(sessionID, current)
      },
      { defer: false },
    ),
  )

  const resync = async (sessionID = input.sessionID()) => {
    if (!sessionID || state.mode !== "v2") return
    const request = ++resyncRequest
    const pending = ++pendingRequest
    historyRequest++
    const currentGeneration = generation
    const snapshotPendingRevision = ++pendingRevision
    resyncing = true
    setState("historyLoading", false)
    setState("pendingLoading", true)
    let refresh = false
    try {
      const snapshot = await readSnapshot(
        sessionID,
        Math.max(DEFAULT_SESSION_V2_PROJECTION_LIMIT, projection?.items.length ?? 0),
      )
      if (request !== resyncRequest || currentGeneration !== generation || input.sessionID() !== sessionID) return

      const events = resyncBuffered
      resyncBuffered = []
      const next = reduceMany(snapshot.projection, events)
      historyCursor = snapshot.history.next
      apply(next)
      if (snapshotPendingRevision === pendingRevision) {
        replacePending(sessionID, snapshot.pending)
        pendingRevision++
      }
      refresh = events.some(
        (event) => event.type === "session.pending.changed" || event.type === "session.pending.promoted",
      )
    } catch (error) {
      if (request !== resyncRequest || currentGeneration !== generation || input.sessionID() !== sessionID) return
      const events = resyncBuffered
      resyncBuffered = []
      if (projection) {
        const next = reduceMany(projection, events)
        if (next !== projection) apply(next)
      }
      refresh = events.some(
        (event) => event.type === "session.pending.changed" || event.type === "session.pending.promoted",
      )
      console.error("[session-v2] failed to resync after reconnect", { sessionID, error })
    } finally {
      if (request === resyncRequest && currentGeneration === generation && input.sessionID() === sessionID) {
        resyncing = false
        if (pending === pendingRequest) setState("pendingLoading", false)
      }
    }
    if (refresh && request === resyncRequest && currentGeneration === generation && input.sessionID() === sessionID)
      void refreshPending(sessionID)
  }

  const loadMore = async (sessionID = input.sessionID()) => {
    const cursor = historyCursor
    if (
      !sessionID ||
      input.sessionID() !== sessionID ||
      state.mode !== "v2" ||
      state.historyLoading ||
      !cursor ||
      !projection
    )
      return
    const currentGeneration = generation
    const request = ++historyRequest
    setState("historyLoading", true)
    try {
      const page = await sdk().backend.common.sessions.history({
        sessionID,
        limit: DEFAULT_SESSION_V2_PROJECTION_LIMIT,
        cursor,
      })
      if (
        request !== historyRequest ||
        currentGeneration !== generation ||
        input.sessionID() !== sessionID ||
        !projection
      )
        return
      historyCursor = page.next
      apply(mergeSessionV2ProjectionHistory(projection, page.items))
    } finally {
      if (request === historyRequest && currentGeneration === generation && input.sessionID() === sessionID)
        setState("historyLoading", false)
    }
  }

  const stop = sdk().v2Event.listen((envelope) => {
    const event = envelope.details
    if (event.type === "server.connected") {
      const sessionID = input.sessionID()
      if (sessionID && state.mode === "checking" && !state.loading && !state.ready && state.error !== undefined) {
        const current = ++generation
        historyRequest++
        pendingRequest++
        resyncRequest++
        pendingRevision++
        pendingPromotionRevision++
        resyncing = false
        resyncBuffered = []
        void load(sessionID, current)
        return
      }
      void resync(sessionID)
      return
    }
    const sessionID = eventSessionID(event)
    if (!sessionID) return
    if (sessionID !== input.sessionID() || state.mode === "v1") return
    if (event.type === "session.resync") {
      void resync(sessionID)
      return
    }
    const pendingEvent = event.type === "session.pending.changed" || event.type === "session.pending.promoted"
    if (pendingEvent) pendingRevision++
    if (event.type === "session.pending.promoted") {
      pendingPromotionRevision++
      setState(
        "pending",
        state.pending.filter((item) => item.id !== event.item.id),
      )
    }
    if (resyncing) {
      resyncBuffered.push(event)
      return
    }
    reduce(event)
    if (state.mode === "v2" && pendingEvent) void refreshPending(sessionID)
  })
  onCleanup(stop)

  return {
    mode: () => state.mode,
    isV2: () => state.mode === "v2",
    loading: () => state.loading,
    ready: () => state.ready,
    error: () => state.error,
    resource: () => (state.ready ? true : undefined),
    history: {
      loading: () => state.loading || state.historyLoading,
      more: () => state.mode === "v2" && historyCursor !== undefined,
      loadMore,
    },
    pending: {
      items: () => state.pending,
      loading: () => state.pendingLoading,
      mutating: () => state.pendingMutating,
      refresh: () => refreshPending(),
      update: (messageID: string, patch: { text?: string; delivery?: "steer" | "queue" }) =>
        mutatePending((sessionID) =>
          sdk().backend.capabilities.sessionExtrasV2!.updatePending({ sessionID, messageID, ...patch }),
        ),
      remove: (messageID: string) =>
        mutatePending((sessionID) => sdk().backend.capabilities.sessionExtrasV2!.removePending({ sessionID, messageID })),
      reorder: (ids: readonly string[]) =>
        mutatePending((sessionID) => sdk().backend.capabilities.sessionExtrasV2!.reorderPending({ sessionID, ids })),
    },
  }
}

function uniqueEvents(events: readonly AppEvent[]) {
  const seen = new Set<AppEvent>()
  return events.filter((event) => {
    if (seen.has(event)) return false
    seen.add(event)
    return true
  })
}

function eventSessionID(event: AppEvent) {
  if (event.type === "timeline.updated") return event.item.sessionID
  if (
    event.type === "timeline.removed" ||
    event.type === "session.resync" ||
    event.type === "session.activity" ||
    event.type === "session.pending.changed" ||
    event.type === "session.pending.promoted" ||
    event.type === "session.deleted" ||
    event.type === "session.error"
  )
    return event.sessionID
  if (event.type === "session.created" || event.type === "session.updated") return event.session.id
  if (event.type === "permission.requested") return event.request.sessionID
  if (event.type === "permission.replied" || event.type === "question.replied" || event.type === "question.rejected")
    return event.sessionID
  if (event.type === "question.requested") return event.request.sessionID
  return undefined
}

export function isV2SessionNotFoundError(error: unknown): boolean {
  const seen = new Set<unknown>()
  const visit = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || seen.has(value)) return false
    seen.add(value)
    const record = value as Record<string, unknown>
    if (record.status === 404 || record.statusCode === 404) return true
    if (typeof record.message === "string" && /session not found/i.test(record.message)) return true
    return visit(record.cause) || visit(record.error) || visit(record.response)
  }
  return visit(error)
}
