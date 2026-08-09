import { batch, createEffect, on, onCleanup, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { PermissionRequest, QuestionRequest, Session } from "@opencode-ai/sdk/v2/client"
import { useSDK } from "./sdk"
import {
  DEFAULT_SESSION_V2_PROJECTION_LIMIT,
  createSessionV2Projection,
  groupSessionV2Parts,
  mergeSessionV2ProjectionHistory,
  reduceSessionV2Projection,
  type SessionV2Projection,
} from "./session-v2-projection"
import type {
  AppEvent,
  AppPermissionRequest,
  AppQuestionRequest,
  AppSession,
  PendingSessionInput,
  PendingSessionSnapshot,
  TimelineItem,
} from "./backend"
import {
  projectSessionV2PermissionRequest,
  projectSessionV2QuestionRequest,
  replaceSessionRequestsByBackend,
} from "./session-v2-requests"
import { useSync } from "./sync"

export type SessionBackendKind = "checking" | "v1" | "v2"

const knownV2Sessions = new Set<string>()
const INITIAL_LOAD_RETRY_DELAYS = [100, 500] as const

class RequestSessionHydrationError extends Error {}

export function rememberV2Session(sessionID: string) {
  knownV2Sessions.add(sessionID)
}

export function createSessionV2Runtime(input: { sessionID: Accessor<string | undefined> }) {
  const sdk = useSDK()
  const sync = useSync()
  const [state, setState] = createStore({
    sessionID: undefined as string | undefined,
    session: undefined as AppSession | undefined,
    mode: "checking" as SessionBackendKind,
    loading: false,
    ready: false,
    error: undefined as unknown,
    pending: [] as PendingSessionInput[],
    pendingPaused: false,
    historyLoading: false,
    pendingLoading: false,
    pendingMutating: false,
  })

  let generation = 0
  let projection: SessionV2Projection | undefined
  let buffered: AppEvent[] = []
  let historyCursor: string | undefined
  let historyLoaded = 0
  let historyRequest = 0
  let pendingRequest = 0
  let mutationTail = Promise.resolve()
  let resyncRequest = 0
  let resyncing = false
  let resyncBuffered: AppEvent[] = []
  let pendingRevision = 0
  let pendingPromotionRevision = 0
  let requestSessionIDs = new Set<string>()
  let detachedPendingRefresh:
    | {
        readonly generation: number
        readonly sessionID: string
        rerun: boolean
      }
    | undefined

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

  const readRequestSessions = async (
    sessionID: string,
    requests: {
      readonly permissions: readonly AppPermissionRequest[]
      readonly questions: readonly AppQuestionRequest[]
    },
  ) => {
    const seen = new Set([sessionID])
    let ids = [...new Set([...requests.permissions, ...requests.questions].map((request) => request.sessionID))].filter(
      (id) => !seen.has(id),
    )
    const sessions: AppSession[] = []

    while (ids.length > 0) {
      for (const id of ids) seen.add(id)
      let loaded: AppSession[]
      try {
        loaded = await Promise.all(ids.map((id) => sdk().backend.common.sessions.get({ sessionID: id })))
      } catch (error) {
        throw new RequestSessionHydrationError("Failed to hydrate V2 request session metadata", { cause: error })
      }
      sessions.push(...loaded)
      ids = [
        ...new Set(
          loaded
            .map((item) => item.parentID)
            .filter((parentID): parentID is string => !!parentID && !seen.has(parentID)),
        ),
      ]
    }

    return sessions
  }

  const readSnapshot = async (sessionID: string, limit = DEFAULT_SESSION_V2_PROJECTION_LIMIT) => {
    const [history, activity, pending, permissions, questions] = await Promise.all([
      readSnapshotHistory(sessionID, limit),
      sdk().backend.common.sessions.activity(),
      sdk().backend.capabilities.sessionExtrasV2!.pending({ sessionID }),
      sdk().backend.common.permissions.pending(),
      sdk().backend.common.questions.pending(),
    ])
    const requestSessions = await readRequestSessions(sessionID, { permissions, questions })
    let next = createSessionV2Projection({ sessionID, items: history.items, limit })
    const active = activity[sessionID]
    if (active) {
      next = reduceSessionV2Projection(next, {
        type: "session.activity",
        sessionID,
        activity: active,
      })
    }
    return {
      history,
      pending,
      permissions,
      questions,
      requestSessions,
      projection: next,
    }
  }

  const reduce = (event: AppEvent) => {
    applyRequestEvent(event)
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

  const replacePending = (sessionID: string, snapshot: PendingSessionSnapshot) => {
    if (input.sessionID() !== sessionID) return
    batch(() => {
      setState("pending", [...snapshot.items])
      setState("pendingPaused", snapshot.paused)
    })
  }

  const replaceRequests = (
    sessionID: string,
    requests: {
      readonly permissions: readonly AppPermissionRequest[]
      readonly questions: readonly AppQuestionRequest[]
    },
  ) => {
    if (input.sessionID() !== sessionID) return
    const permissions = groupRequests(requests.permissions, projectSessionV2PermissionRequest)
    const questions = groupRequests(requests.questions, projectSessionV2QuestionRequest)
    const nextSessionIDs = new Set([...permissions.keys(), ...questions.keys()])
    const sessionIDs = new Set([...requestSessionIDs, ...nextSessionIDs])
    batch(() => {
      for (const requestSessionID of sessionIDs) {
        sync().set(
          "permission",
          requestSessionID,
          replaceSessionRequestsByBackend(
            sync().data.permission[requestSessionID],
            permissions.get(requestSessionID) ?? [],
            "v2",
          ),
        )
        sync().set(
          "question",
          requestSessionID,
          replaceSessionRequestsByBackend(
            sync().data.question[requestSessionID],
            questions.get(requestSessionID) ?? [],
            "v2",
          ),
        )
      }
    })
    requestSessionIDs = nextSessionIDs
  }

  const rememberRequestSessions = (sessions: readonly AppSession[]) => {
    for (const session of sessions) {
      const current = sync().data.session.find((item) => item.id === session.id)
      if (current?.version === "2") continue
      sync().session.remember(projectSessionV2Metadata(session))
    }
  }

  const applyRequestEvent = (event: AppEvent) => {
    if (event.type === "permission.requested") {
      const request = projectSessionV2PermissionRequest(event.request)
      requestSessionIDs.add(request.sessionID)
      sync().set("permission", request.sessionID, upsertRequest(sync().data.permission[request.sessionID], request))
      return
    }
    if (event.type === "permission.replied") {
      sync().set(
        "permission",
        event.sessionID,
        removeRequest(sync().data.permission[event.sessionID], event.requestID),
      )
      return
    }
    if (event.type === "question.requested") {
      const request = projectSessionV2QuestionRequest(event.request)
      requestSessionIDs.add(request.sessionID)
      sync().set("question", request.sessionID, upsertRequest(sync().data.question[request.sessionID], request))
      return
    }
    if (event.type === "question.replied" || event.type === "question.rejected") {
      sync().set("question", event.sessionID, removeRequest(sync().data.question[event.sessionID], event.requestID))
    }
  }

  const refreshPending = async (sessionID = input.sessionID()) => {
    if (!sessionID || state.mode !== "v2") return
    const currentGeneration = generation
    const currentResync = resyncRequest
    const request = ++pendingRequest
    setState("pendingLoading", true)
    try {
      const pending = await sdk().backend.capabilities.sessionExtrasV2!.pending({ sessionID })
      if (
        request !== pendingRequest ||
        currentGeneration !== generation ||
        currentResync !== resyncRequest ||
        input.sessionID() !== sessionID
      )
        return
      replacePending(sessionID, pending)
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

  const refreshPendingDetached = (sessionID = input.sessionID()) => {
    if (!sessionID || state.mode !== "v2") return
    const currentGeneration = generation
    if (
      detachedPendingRefresh?.generation === currentGeneration &&
      detachedPendingRefresh.sessionID === sessionID
    ) {
      detachedPendingRefresh.rerun = true
      return
    }

    const job = { generation: currentGeneration, sessionID, rerun: false }
    detachedPendingRefresh = job
    void (async () => {
      let retryFailure = true
      while (isCurrentPendingRefresh(job)) {
        job.rerun = false
        let failed = false
        try {
          await refreshPending(sessionID)
        } catch (error) {
          failed = true
          if (!isCurrentPendingRefresh(job)) return
          console.error("[session-v2] failed to refresh pending inputs", { sessionID, error })
        }
        if (!isCurrentPendingRefresh(job)) return
        if (failed && retryFailure) {
          retryFailure = false
          job.rerun = true
        } else if (!failed) {
          retryFailure = true
        }
        if (!job.rerun) return
      }
    })().finally(() => {
      if (detachedPendingRefresh === job) detachedPendingRefresh = undefined
    })
  }

  const isCurrentPendingRefresh = (job: { readonly generation: number; readonly sessionID: string }) =>
    job.generation === generation && input.sessionID() === job.sessionID && state.mode === "v2"

  const mutatePending = (operation: (sessionID: string) => Promise<PendingSessionSnapshot>) => {
    const sessionID = input.sessionID()
    const mutationGeneration = generation
    const task = mutationTail.then(async () => {
      if (!sessionID || mutationGeneration !== generation || input.sessionID() !== sessionID || state.mode !== "v2")
        return false
      const currentPending = pendingRevision
      const currentPendingPromotion = pendingPromotionRevision
      setState("pendingMutating", true)
      try {
        const pending = await operation(sessionID)
        if (mutationGeneration !== generation || input.sessionID() !== sessionID || state.mode !== "v2") return true

        pendingRequest++
        if (currentPending === pendingRevision && currentPendingPromotion === pendingPromotionRevision) {
          replacePending(sessionID, pending)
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
      session: undefined,
      mode: "checking",
      loading: true,
      ready: false,
      error: undefined,
      pending: [],
      pendingPaused: false,
      historyLoading: true,
      pendingLoading: true,
      pendingMutating: false,
    })
    projection = undefined
    buffered = []
    historyCursor = undefined
    historyLoaded = 0

    for (let attempt = 0; ; attempt++) {
      try {
        let session: AppSession | undefined
        try {
          session = await sdk().backend.common.sessions.get({ sessionID })
          knownV2Sessions.add(sessionID)
        } catch (error) {
          if (!knownV2Sessions.has(sessionID) || !isV2SessionNotFoundError(error)) throw error
        }

        const snapshotPendingRevision = pendingRevision
        const snapshot = await readSnapshot(sessionID)
        if (generation !== current || input.sessionID() !== sessionID) return

        const handoffEvents = sdk().v2Handoff.read(sessionID)

        let next = snapshot.projection
        historyCursor = snapshot.history.next
        historyLoaded = snapshot.history.items.length
        apply(next)
        if (snapshotPendingRevision === pendingRevision) {
          replacePending(sessionID, snapshot.pending)
          pendingRevision++
        }
        rememberRequestSessions(snapshot.requestSessions)
        replaceRequests(sessionID, snapshot)
        const events = uniqueEvents([...handoffEvents, ...buffered])
        const refresh = events.some(
          (event) => event.type === "session.pending.changed" || event.type === "session.pending.promoted",
        )
        for (const event of events) reduce(event)
        buffered = []
        setState({
          sessionID,
          session: latestSession(events, session),
          mode: "v2",
          loading: false,
          ready: true,
          error: undefined,
          historyLoading: false,
          pendingLoading: false,
        })
        sdk().v2Handoff.complete(sessionID)
        if (refresh) refreshPendingDetached(sessionID)
        return
      } catch (error) {
        if (generation !== current || input.sessionID() !== sessionID) return
        if (!(error instanceof RequestSessionHydrationError) && isV2SessionNotFoundError(error)) {
          projection = undefined
          buffered = []
          setState({
            sessionID,
            session: undefined,
            mode: "v1",
            loading: false,
            ready: true,
            error: undefined,
            pending: [],
            pendingPaused: false,
            historyLoading: false,
            pendingLoading: false,
            pendingMutating: false,
          })
          return
        }

        const delay = INITIAL_LOAD_RETRY_DELAYS[attempt]
        if (delay !== undefined) {
          setState("error", error)
          await new Promise((resolve) => setTimeout(resolve, delay))
          if (generation !== current || input.sessionID() !== sessionID) return
          continue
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
        return
      }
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
        historyLoaded = 0
        if (!sessionID) {
          setState({
            sessionID: undefined,
            session: undefined,
            mode: "v1",
            loading: false,
            ready: true,
            error: undefined,
            pending: [],
            pendingPaused: false,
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
      const [snapshot, session] = await Promise.all([
        readSnapshot(sessionID, Math.max(DEFAULT_SESSION_V2_PROJECTION_LIMIT, historyLoaded)),
        sdk()
          .backend.common.sessions.get({ sessionID })
          .catch(() => state.session),
      ])
      if (request !== resyncRequest || currentGeneration !== generation || input.sessionID() !== sessionID) return

      const events = resyncBuffered
      resyncBuffered = []
      const next = reduceMany(snapshot.projection, events)
      historyCursor = snapshot.history.next
      historyLoaded = snapshot.history.items.length
      apply(next)
      const currentSession = latestSession(events, session ?? state.session)
      if (currentSession) setState("session", currentSession)
      if (snapshotPendingRevision === pendingRevision) {
        replacePending(sessionID, snapshot.pending)
        pendingRevision++
      }
      rememberRequestSessions(snapshot.requestSessions)
      replaceRequests(sessionID, snapshot)
      for (const event of events) applyRequestEvent(event)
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
      for (const event of events) applyRequestEvent(event)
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
      refreshPendingDetached(sessionID)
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
      historyLoaded += page.items.length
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
    if (event.type === "session.created" || event.type === "session.updated") {
      sync().session.remember(projectSessionV2Metadata(event.session))
    }
    if (isRequestEvent(event)) {
      if (resyncing) {
        resyncBuffered.push(event)
        return
      }
      if (!projection) {
        buffered.push(event)
        return
      }
      applyRequestEvent(event)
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
    if (event.type === "session.created" || event.type === "session.updated") setState("session", event.session)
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
    if (state.mode === "v2" && pendingEvent) refreshPendingDetached(sessionID)
  })
  onCleanup(() => {
    generation++
    stop()
  })

  return {
    mode: () => state.mode,
    isV2: () => state.mode === "v2",
    session: () => state.session,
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
      paused: () => state.pendingPaused,
      loading: () => state.pendingLoading,
      mutating: () => state.pendingMutating,
      refresh: () => refreshPending(),
      update: (messageID: string, patch: { text?: string; delivery?: "steer" | "queue" }) =>
        mutatePending((sessionID) =>
          sdk().backend.capabilities.sessionExtrasV2!.updatePending({ sessionID, messageID, ...patch }),
        ),
      remove: (messageID: string) =>
        mutatePending((sessionID) =>
          sdk().backend.capabilities.sessionExtrasV2!.removePending({ sessionID, messageID }),
        ),
      reorder: (ids: readonly string[]) =>
        mutatePending((sessionID) => sdk().backend.capabilities.sessionExtrasV2!.reorderPending({ sessionID, ids })),
      resume: () =>
        mutatePending((sessionID) => sdk().backend.capabilities.sessionExtrasV2!.resumePending({ sessionID })),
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

function latestSession(events: readonly AppEvent[], fallback?: AppSession) {
  return events.reduce(
    (session, event) => (event.type === "session.created" || event.type === "session.updated" ? event.session : session),
    fallback,
  )
}

function projectSessionV2Metadata(input: AppSession): Session {
  return {
    id: input.id,
    slug: input.id,
    projectID: input.projectID,
    workspaceID: input.location.workspaceID,
    directory: input.location.directory,
    parentID: input.parentID,
    cost: input.cost,
    tokens: input.tokens,
    share: input.share,
    title: input.title,
    agent: input.agent,
    model: input.model,
    version: "2",
    time: {
      created: input.time.created,
      updated: input.time.updated ?? input.time.created,
      archived: input.time.archived,
    },
    revert: input.revert,
  }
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

function upsertRequest<T extends PermissionRequest | QuestionRequest>(items: readonly T[] | undefined, item: T) {
  const current = items ?? []
  const index = current.findIndex((request) => request.id === item.id)
  if (index === -1) return [...current, item]
  return current.map((request, requestIndex) => (requestIndex === index ? item : request))
}

function removeRequest<T extends PermissionRequest | QuestionRequest>(items: readonly T[] | undefined, requestID: string) {
  return (items ?? []).filter((request) => request.id !== requestID)
}

function groupRequests<TInput extends { readonly sessionID: string }, TOutput>(
  requests: readonly TInput[],
  project: (request: TInput) => TOutput,
) {
  const grouped = new Map<string, TOutput[]>()
  for (const request of requests) {
    const items = grouped.get(request.sessionID)
    if (items) items.push(project(request))
    if (!items) grouped.set(request.sessionID, [project(request)])
  }
  return grouped
}

function isRequestEvent(event: AppEvent) {
  return (
    event.type === "permission.requested" ||
    event.type === "permission.replied" ||
    event.type === "question.requested" ||
    event.type === "question.replied" ||
    event.type === "question.rejected"
  )
}
