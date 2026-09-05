import type { SessionControl, SessionPending } from "@opencode-ai/sdk/v2/client"

export type PendingRuntime = "idle" | "busy"
export type ControlKnowledge = "unknown" | "known"
export type PendingShape = "empty" | "queueOnly" | "steerOnly" | "mixed"
export type PendingEditAxis = "none" | "editingSelf"
export type PendingNetworkAxis = "quiescent" | "refreshing" | "mutating" | "historyMutating"
export type PendingProjectionAxis = "none" | "stopProjected"
export type PendingControllerMode =
  | "hydratingExisting"
  | "idleClear"
  | "idlePending"
  | "busy"
  | "editingSelfIdle"
  | "editingSelfBusy"
  | "mutating"
  | "historyMutating"
export type PendingBlockReason =
  | "pending_unknown"
  | "mutation_in_flight"
  | "history_mutation_in_flight"
  | "editing_in_progress"
  | "editing_requires_empty_composer"
  | "blocked_by_pending"
  | "cannot_steer_now"

export type PendingActionResult<TState> =
  | { kind: "applied"; state: TState }
  | { kind: "blocked"; reason: PendingBlockReason; state?: TState }
  | { kind: "failed"; error: unknown; state?: TState }

export type PendingSnapshotCoordinatorBindings = {
  emptyState: SessionPending
  isKnown: (sessionID: string, directory?: string) => boolean
  read: (sessionID: string, directory?: string) => SessionControl | undefined
  write: (sessionID: string, control: SessionControl, directory?: string) => void
  isLoading: (sessionID: string) => boolean
  setLoading: (sessionID: string, next: boolean | undefined) => void
  isMutating: (sessionID: string) => boolean
  setMutating: (sessionID: string, next: boolean | undefined) => void
  fetch: (sessionID: string, directory?: string) => Promise<SessionControl | undefined>
  onError: (error: unknown) => void
}

export type PendingCoordinatorScope = {
  directory?: string
}

export type PendingRefreshOptions = PendingCoordinatorScope & {
  force?: boolean
  supersede?: boolean
  background?: boolean
}

export type PendingMutationOptions = PendingCoordinatorScope & {
  throwOnError?: boolean
  suppressError?: (error: unknown) => boolean
}

export type PendingRefreshResult = "applied" | "skipped" | "failed"

export type PendingControllerInput = {
  existingSession: boolean
  controlKnowledge: ControlKnowledge
  control?: SessionControl
  preferredFollowupLane?: "queue" | "steer"
  localEditID?: string
  composerHasDraft: boolean
  refreshInFlight: boolean
  followupMutationInFlight: boolean
  historyMutationInFlight: boolean
  stopProjectionActive: boolean
}

export type PendingControllerState = {
  runtime: PendingRuntime
  controlKnowledge: ControlKnowledge
  networkAxis: PendingNetworkAxis
  projectionAxis: PendingProjectionAxis
  editAxis: PendingEditAxis
  pendingShape: PendingShape
  mode: PendingControllerMode
  effectivePending?: SessionPending
  primaryFollowupLane?: "queue" | "steer"
  canForegroundSubmit: boolean
  canQueueSubmit: boolean
  canSteerSubmit: boolean
  canStartEdit: boolean
  canSaveEdit: boolean
  canCancelEdit: boolean
  canRunHistoryMutation: boolean
  canResume: boolean
  canStop: boolean
  submitBlockedReason?: PendingBlockReason
}

type PendingLane = "steer" | "queue"

const known = (input: PendingControllerInput) => input.controlKnowledge === "known"
const runtime = (input: PendingControllerInput): PendingRuntime => input.control?.runtime ?? "idle"
const pending = (input: PendingControllerInput) => input.control?.pending

const stopProjectionActive = (input: PendingControllerInput) => {
  const current = input.control
  const serverStopRequested = known(input) && (!!current?.stopRequested || !!current?.pending.stopRequested)
  if (serverStopRequested) return true
  if (!input.stopProjectionActive) return false
  return !known(input) || !current?.pending.paused
}

const projectedPending = (input: PendingControllerInput) => {
  const current = pending(input)
  if (!known(input) || !current) return undefined
  if (!stopProjectionActive(input)) return current
  const promotedSteers = current.steer.map((item) => ({ ...item, lane: "queue" as const }))
  return {
    ...current,
    paused: true,
    steer: [],
    queue: [...promotedSteers, ...current.queue],
  } satisfies SessionPending
}

const networkAxis = (input: PendingControllerInput): PendingNetworkAxis => {
  if (input.historyMutationInFlight) return "historyMutating"
  if (input.followupMutationInFlight) return "mutating"
  if (input.refreshInFlight) return "refreshing"
  return "quiescent"
}

const hasPendingItem = (pending: SessionPending | undefined, itemID: string | undefined) =>
  !!itemID && !!pending && [...pending.steer, ...pending.queue].some((item) => item.id === itemID)

const editAxis = (input: PendingControllerInput, pending?: SessionPending): PendingEditAxis => {
  if (!input.localEditID) return "none"
  if (!known(input)) return "editingSelf"
  return hasPendingItem(pending, input.localEditID) ? "editingSelf" : "none"
}

export const getVisibleEditingItemID = (input: PendingControllerInput): string | undefined => {
  if (!input.localEditID) return undefined
  if (!known(input)) return input.localEditID
  const effectivePending = projectedPending(input)
  return hasPendingItem(effectivePending, input.localEditID) ? input.localEditID : undefined
}

const pendingShape = (pending?: SessionPending): PendingShape => {
  if (!pending) return "empty"
  if (pending.steer.length > 0 && pending.queue.length > 0) return "mixed"
  if (pending.steer.length > 0) return "steerOnly"
  if (pending.queue.length > 0) return "queueOnly"
  return "empty"
}

export const shouldClearLocalStopProjection = (input: {
  projected: boolean | undefined
  control: SessionControl | undefined
  projectedAtUserMessageID: string | null | undefined
  latestUserMessageID: string | undefined
}) => {
  const current = input.control
  if (!input.projected || !current) return false
  if (current.stopRequested || current.pending.stopRequested) return false
  if (current.pending.paused) return true

  const marker = input.projectedAtUserMessageID
  if (marker === undefined) return true

  const latestUserMessageID = input.latestUserMessageID
  const userMessageAdvanced =
    marker === null ? latestUserMessageID !== undefined : latestUserMessageID !== undefined && latestUserMessageID !== marker
  if (userMessageAdvanced) return true

  const noPending = current.pending.steer.length === 0 && current.pending.queue.length === 0
  return current.runtime === "idle" && noPending
}

const canAttemptSteer = (input: PendingControllerInput, pending?: SessionPending) =>
  runtime(input) === "busy" &&
  known(input) &&
  !stopProjectionActive(input) &&
  !pending?.paused &&
  !pending?.stopRequested &&
  !input.control?.stopRequested

const controllerMode = (input: PendingControllerInput, effectivePending?: SessionPending): PendingControllerMode => {
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "historyMutating"
  if (net === "mutating") return "mutating"
  if (edit === "editingSelf") return runtime(input) === "busy" ? "editingSelfBusy" : "editingSelfIdle"
  if (input.existingSession && !known(input)) return "hydratingExisting"
  if (runtime(input) === "busy") return "busy"
  if (shape === "empty") return "idleClear"
  return "idlePending"
}

export const getForegroundSubmitBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)
  const pausedQueueOnly =
    known(input) &&
    runtime(input) === "idle" &&
    !!effectivePending?.paused &&
    shape === "queueOnly"

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.existingSession && !known(input)) return "pending_unknown"
  if (runtime(input) !== "idle") return "blocked_by_pending"
  if (pausedQueueOnly) return undefined
  if (shape !== "empty") return "blocked_by_pending"
  return undefined
}

export const getQueueSubmitBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (!input.existingSession) return "blocked_by_pending"
  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (edit === "editingSelf") return "editing_in_progress"
  if (stopProjectionActive(input)) return "blocked_by_pending"
  if (!known(input)) return "pending_unknown"
  if (runtime(input) !== "busy") return "blocked_by_pending"
  return undefined
}

export const getSteerSubmitBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const queueReason = getQueueSubmitBlockReason(input)
  if (queueReason) return queueReason
  const effectivePending = projectedPending(input)
  if (!canAttemptSteer(input, effectivePending)) return "cannot_steer_now"
  return undefined
}

export const getStartEditBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (!known(input)) return "pending_unknown"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.composerHasDraft) return "editing_requires_empty_composer"
  if (shape === "empty") return "blocked_by_pending"
  return undefined
}

export const getEditSaveBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (!known(input)) return "pending_unknown"
  if (edit !== "editingSelf") return "blocked_by_pending"
  return undefined
}

export const getEditCancelBlockReason = getEditSaveBlockReason

export const getHistoryMutationBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.existingSession && !known(input)) return "pending_unknown"
  if (shape !== "empty") return "blocked_by_pending"
  return undefined
}

export const getResumeBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (!known(input)) return "pending_unknown"
  if (edit === "editingSelf") return "editing_in_progress"
  if (runtime(input) !== "idle") return "blocked_by_pending"
  if (!effectivePending?.paused) return "blocked_by_pending"
  return undefined
}

export const getPendingItemActionBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (!known(input)) return "pending_unknown"
  if (edit === "editingSelf") return "editing_in_progress"
  return undefined
}

export const getPendingMoveLaneBlockReason = (
  input: PendingControllerInput,
  lane: PendingLane,
): PendingBlockReason | undefined => {
  const reason = getPendingItemActionBlockReason(input)
  if (reason) return reason
  if (lane !== "steer") return undefined
  const effectivePending = projectedPending(input)
  if (!canAttemptSteer(input, effectivePending)) return "cannot_steer_now"
  return undefined
}

export const resolveFollowupLane = (input: {
  primaryFollowupLane?: PendingLane
  override: boolean
  canQueueSubmit: boolean
  canSteerSubmit: boolean
}): PendingLane | undefined => {
  const primary = input.primaryFollowupLane
  if (!primary) return undefined

  const canSubmit = (lane: PendingLane) => (lane === "queue" ? input.canQueueSubmit : input.canSteerSubmit)
  const requested = input.override ? (primary === "queue" ? "steer" : "queue") : primary
  if (canSubmit(requested)) return requested
  return canSubmit(primary) ? primary : undefined
}

export const derivePendingControllerState = (input: PendingControllerInput): PendingControllerState => {
  const effectivePending = projectedPending(input)
  const currentRuntime = runtime(input)
  const state: PendingControllerState = {
    runtime: currentRuntime,
    controlKnowledge: input.controlKnowledge,
    networkAxis: networkAxis(input),
    projectionAxis: stopProjectionActive(input) ? "stopProjected" : "none",
    editAxis: editAxis(input, effectivePending),
    pendingShape: pendingShape(effectivePending),
    mode: controllerMode(input, effectivePending),
    effectivePending,
    primaryFollowupLane: undefined,
    canForegroundSubmit: false,
    canQueueSubmit: false,
    canSteerSubmit: false,
    canStartEdit: false,
    canSaveEdit: false,
    canCancelEdit: false,
    canRunHistoryMutation: false,
    canResume: false,
    canStop: currentRuntime === "busy",
    submitBlockedReason: undefined,
  }

  state.submitBlockedReason = getForegroundSubmitBlockReason(input)
  state.canForegroundSubmit = !state.submitBlockedReason
  state.canQueueSubmit = !getQueueSubmitBlockReason(input)
  state.canSteerSubmit = !getSteerSubmitBlockReason(input)
  state.canStartEdit = !getStartEditBlockReason(input)
  state.canSaveEdit = !getEditSaveBlockReason(input)
  state.canCancelEdit = !getEditCancelBlockReason(input)
  state.canRunHistoryMutation = !getHistoryMutationBlockReason(input)
  state.canResume = !getResumeBlockReason(input)
  const preferred = input.preferredFollowupLane ?? "steer"
  const fallback = preferred === "steer" ? "queue" : "steer"
  const canSubmitLane = (lane: PendingLane) => (lane === "steer" ? state.canSteerSubmit : state.canQueueSubmit)
  state.primaryFollowupLane =
    currentRuntime === "busy"
      ? canSubmitLane(preferred)
        ? preferred
        : canSubmitLane(fallback)
          ? fallback
          : undefined
      : undefined
  return state
}

const nextVersion = (versions: Map<string, number>, sessionID: string) => {
  const next = (versions.get(sessionID) ?? 0) + 1
  versions.set(sessionID, next)
  return next
}

const controlSignature = (control: SessionControl | undefined) => (control ? JSON.stringify(control) : undefined)

const pendingFromControl = (control: SessionControl | undefined, fallback: SessionPending) => control?.pending ?? fallback

export function createPendingSnapshotCoordinator(bindings: PendingSnapshotCoordinatorBindings) {
  const refreshVersions = new Map<string, number>()
  const mutationVersions = new Map<string, number>()
  const refreshTasks = new Map<string, Promise<PendingRefreshResult>>()

  const blocked = (
    sessionID: string,
    reason?: PendingBlockReason,
    scope?: PendingCoordinatorScope,
  ): PendingActionResult<SessionPending> => ({
    kind: "blocked",
    reason: reason ?? "blocked_by_pending",
    state: bindings.isKnown(sessionID, scope?.directory)
      ? pendingFromControl(bindings.read(sessionID, scope?.directory), bindings.emptyState)
      : bindings.emptyState,
  })

  const authoritative = (sessionID: string, control: SessionControl, scope?: PendingCoordinatorScope) => {
    nextVersion(mutationVersions, sessionID)
    bindings.write(sessionID, control, scope?.directory)
    bindings.setLoading(sessionID, undefined)
  }

  const refresh = (sessionID: string, opts?: PendingRefreshOptions): Promise<PendingRefreshResult> => {
    const currentTask = refreshTasks.get(sessionID)
    if (!opts?.supersede && bindings.isLoading(sessionID) && currentTask) return currentTask
    if (!opts?.force) {
      if (bindings.isMutating(sessionID)) return currentTask ?? Promise.resolve("skipped")
      if (bindings.isKnown(sessionID, opts?.directory)) return currentTask ?? Promise.resolve("skipped")
    } else if (bindings.isMutating(sessionID)) {
      return currentTask ?? Promise.resolve("skipped")
    }

    const refreshVersion = nextVersion(refreshVersions, sessionID)
    const seenMutationVersion = mutationVersions.get(sessionID) ?? 0
    const seenKnown = bindings.isKnown(sessionID, opts?.directory)
    const seenControlSignature = seenKnown ? controlSignature(bindings.read(sessionID, opts?.directory)) : undefined
    const showLoading = !opts?.background || !bindings.isKnown(sessionID, opts?.directory)
    if (showLoading) bindings.setLoading(sessionID, true)

    let task: Promise<PendingRefreshResult>
    task = bindings
      .fetch(sessionID, opts?.directory)
      .then((control) => {
        if (!control) return "skipped" as const
        if ((refreshVersions.get(sessionID) ?? 0) !== refreshVersion) return "skipped" as const
        if ((mutationVersions.get(sessionID) ?? 0) !== seenMutationVersion) return "skipped" as const
        const currentKnown = bindings.isKnown(sessionID, opts?.directory)
        if (currentKnown !== seenKnown) return "skipped" as const
        if (currentKnown && controlSignature(bindings.read(sessionID, opts?.directory)) !== seenControlSignature) {
          return "skipped" as const
        }
        bindings.write(sessionID, control, opts?.directory)
        return "applied" as const
      })
      .catch((error) => {
        bindings.onError(error)
        return "failed" as const
      })
      .finally(() => {
        if (showLoading && (refreshVersions.get(sessionID) ?? 0) === refreshVersion) {
          bindings.setLoading(sessionID, undefined)
        }
        if (refreshTasks.get(sessionID) === task) refreshTasks.delete(sessionID)
      })

    refreshTasks.set(sessionID, task)
    return task
  }

  const mutate = async (
    sessionID: string,
    reason: PendingBlockReason | undefined,
    task: () => Promise<{ data?: SessionControl }>,
    opts?: PendingMutationOptions,
  ): Promise<PendingActionResult<SessionPending>> => {
    if (reason) return blocked(sessionID, reason, opts)
    if (!bindings.isKnown(sessionID, opts?.directory)) return blocked(sessionID, "pending_unknown", opts)
    if (bindings.isMutating(sessionID)) return blocked(sessionID, "mutation_in_flight", opts)

    nextVersion(mutationVersions, sessionID)
    bindings.setMutating(sessionID, true)

    try {
      const result = await task()
      const next = result.data
      if (next) bindings.write(sessionID, next, opts?.directory)
      return {
        kind: "applied",
        state: next?.pending ?? bindings.emptyState,
      }
    } catch (error) {
      if (!opts?.suppressError?.(error)) bindings.onError(error)
      if (opts?.throwOnError) throw error
      return {
        kind: "failed",
        error,
        state: bindings.isKnown(sessionID, opts?.directory)
          ? pendingFromControl(bindings.read(sessionID, opts?.directory), bindings.emptyState)
          : bindings.emptyState,
      }
    } finally {
      bindings.setMutating(sessionID, undefined)
    }
  }

  return {
    authoritative,
    blocked,
    refresh,
    mutate,
  }
}
