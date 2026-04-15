import type { SessionPending } from "@opencode-ai/sdk/v2/client"

export type PendingRuntime = "idle" | "busy"
export type PendingKnowledge = "unknown" | "known"
export type PendingShape = "empty" | "queueOnly" | "steerOnly" | "mixed" | "blockedSteers"
export type PendingEditAxis = "none" | "editingSelf" | "editingOther"
export type PendingNetworkAxis = "quiescent" | "refreshing" | "mutating" | "historyMutating"
export type PendingProjectionAxis = "none" | "stopProjected"
export type PendingControllerMode =
  | "hydratingExisting"
  | "idleClear"
  | "idlePending"
  | "idleBlockedSteers"
  | "busyCanSteer"
  | "busyCannotSteer"
  | "editingSelfIdle"
  | "editingSelfBusy"
  | "editingOther"
  | "mutating"
  | "historyMutating"
export type PendingBlockReason =
  | "pending_unknown"
  | "mutation_in_flight"
  | "history_mutation_in_flight"
  | "editing_other"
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
  isKnown: (sessionID: string) => boolean
  read: (sessionID: string) => SessionPending
  write: (sessionID: string, pending: SessionPending) => void
  isLoading: (sessionID: string) => boolean
  setLoading: (sessionID: string, next: boolean | undefined) => void
  isMutating: (sessionID: string) => boolean
  setMutating: (sessionID: string, next: boolean | undefined) => void
  fetch: (sessionID: string) => Promise<SessionPending | undefined>
  onError: (error: unknown) => void
}

export type PendingMutationOptions = {
  throwOnError?: boolean
  suppressError?: (error: unknown) => boolean
}

export type PendingControllerInput = {
  existingSession: boolean
  runtime: PendingRuntime
  pendingKnowledge: PendingKnowledge
  pending?: SessionPending
  localEditID?: string
  editorID?: string
  composerHasDraft: boolean
  refreshInFlight: boolean
  followupMutationInFlight: boolean
  historyMutationInFlight: boolean
  stopProjectionActive: boolean
}

export type PendingControllerState = {
  runtime: PendingRuntime
  pendingKnowledge: PendingKnowledge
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
  canResolveBlockedSteers: boolean
  canStop: boolean
  dockLocked: boolean
  showBlockedSteersRecovery: boolean
  submitBlockedReason?: PendingBlockReason
}

type PendingItemAction = "delete" | "move"
type PendingLane = "steer" | "queue"

const projectedPending = (input: PendingControllerInput) => {
  if (input.pendingKnowledge !== "known" || !input.pending) return undefined
  if (!input.stopProjectionActive) return input.pending
  return {
    ...input.pending,
    paused: true,
    canSteer: false,
    blockedSteers: input.pending.blockedSteers || input.pending.steer.length > 0,
  } satisfies SessionPending
}

const networkAxis = (input: PendingControllerInput): PendingNetworkAxis => {
  if (input.historyMutationInFlight) return "historyMutating"
  if (input.followupMutationInFlight) return "mutating"
  if (input.refreshInFlight) return "refreshing"
  return "quiescent"
}

const editAxis = (input: PendingControllerInput, pending?: SessionPending): PendingEditAxis => {
  if (!pending?.editing) return "none"
  if (pending.editingOwner === input.editorID) return "editingSelf"
  return "editingOther"
}

export const getVisibleEditingItemID = (input: PendingControllerInput): string | undefined => {
  const effectivePending = projectedPending(input)
  switch (editAxis(input, effectivePending)) {
    case "editingSelf":
      return effectivePending?.editing ?? input.localEditID
    case "editingOther":
      return effectivePending?.editing
    default:
      return undefined
  }
}

const pendingShape = (pending?: SessionPending): PendingShape => {
  if (!pending) return "empty"
  if (pending.blockedSteers) return "blockedSteers"
  if (pending.steer.length > 0 && pending.queue.length > 0) return "mixed"
  if (pending.steer.length > 0) return "steerOnly"
  if (pending.queue.length > 0) return "queueOnly"
  return "empty"
}

const controllerMode = (input: PendingControllerInput, effectivePending?: SessionPending): PendingControllerMode => {
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "historyMutating"
  if (net === "mutating") return "mutating"
  if (edit === "editingOther") return "editingOther"
  if (edit === "editingSelf") return input.runtime === "busy" ? "editingSelfBusy" : "editingSelfIdle"
  if (input.existingSession && input.pendingKnowledge === "unknown") return "hydratingExisting"
  if (input.runtime === "busy") return effectivePending?.canSteer ? "busyCanSteer" : "busyCannotSteer"
  if (shape === "blockedSteers") return "idleBlockedSteers"
  if (shape === "empty") return "idleClear"
  return "idlePending"
}

export const getForegroundSubmitBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (edit === "editingOther") return "editing_other"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.existingSession && input.pendingKnowledge === "unknown") return "pending_unknown"
  if (input.runtime !== "idle") return "blocked_by_pending"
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
  if (input.pendingKnowledge === "unknown") return "pending_unknown"
  if (edit === "editingOther") return "editing_other"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.runtime !== "busy") return "blocked_by_pending"
  return undefined
}

export const getSteerSubmitBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const queueReason = getQueueSubmitBlockReason(input)
  if (queueReason) return queueReason
  const effectivePending = projectedPending(input)
  if (!effectivePending?.canSteer) return "cannot_steer_now"
  return undefined
}

export const getStartEditBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)
  const shape = pendingShape(effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (input.pendingKnowledge === "unknown") return "pending_unknown"
  if (edit === "editingOther") return "editing_other"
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
  if (edit === "editingOther") return "editing_other"
  if (edit !== "editingSelf") return "blocked_by_pending"
  return undefined
}

export const getEditCancelBlockReason = getEditSaveBlockReason

export const getHistoryMutationBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (edit === "editingOther") return "editing_other"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.existingSession && input.pendingKnowledge === "unknown") return "pending_unknown"
  return undefined
}

export const getResumeBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (input.pendingKnowledge === "unknown") return "pending_unknown"
  if (edit === "editingOther") return "editing_other"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.runtime !== "idle") return "blocked_by_pending"
  if (!effectivePending?.paused) return "blocked_by_pending"
  if (effectivePending.blockedSteers) return "blocked_by_pending"
  return undefined
}

export const getResolveBlockedSteersBlockReason = (input: PendingControllerInput): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (input.pendingKnowledge === "unknown") return "pending_unknown"
  if (edit === "editingOther") return "editing_other"
  if (edit === "editingSelf") return "editing_in_progress"
  if (input.runtime !== "idle") return "blocked_by_pending"
  if (!effectivePending?.paused) return "blocked_by_pending"
  if (!effectivePending.blockedSteers) return "blocked_by_pending"
  return undefined
}

export const getPendingItemActionBlockReason = (
  input: PendingControllerInput,
  action: PendingItemAction,
  itemID?: string,
): PendingBlockReason | undefined => {
  const effectivePending = projectedPending(input)
  const net = networkAxis(input)
  const edit = editAxis(input, effectivePending)

  if (net === "historyMutating") return "history_mutation_in_flight"
  if (net === "mutating") return "mutation_in_flight"
  if (input.pendingKnowledge === "unknown") return "pending_unknown"
  if (action === "delete") {
    if (edit === "editingOther" && effectivePending?.editing === itemID) return "editing_other"
    return undefined
  }
  if (edit === "editingOther") return "editing_other"
  if (action === "move" && edit === "editingSelf") return "editing_in_progress"
  return undefined
}

export const getPendingMoveLaneBlockReason = (
  input: PendingControllerInput,
  itemID: string,
  lane: PendingLane,
): PendingBlockReason | undefined => {
  const reason = getPendingItemActionBlockReason(input, "move", itemID)
  if (reason) return reason
  if (lane !== "steer") return undefined
  const effectivePending = projectedPending(input)
  if (input.pendingKnowledge === "known" && !effectivePending?.canSteer) return "cannot_steer_now"
  return undefined
}

export const derivePendingControllerState = (input: PendingControllerInput): PendingControllerState => {
  const effectivePending = projectedPending(input)
  const state: PendingControllerState = {
    runtime: input.runtime,
    pendingKnowledge: input.pendingKnowledge,
    networkAxis: networkAxis(input),
    projectionAxis: input.stopProjectionActive ? "stopProjected" : "none",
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
    canResolveBlockedSteers: false,
    canStop: input.runtime === "busy",
    dockLocked: false,
    showBlockedSteersRecovery: false,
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
  state.canResolveBlockedSteers = !getResolveBlockedSteersBlockReason(input)
  state.primaryFollowupLane =
    input.runtime === "busy" ? (state.canSteerSubmit ? "steer" : state.canQueueSubmit ? "queue" : undefined) : undefined
  state.showBlockedSteersRecovery = !input.stopProjectionActive && !!input.pending?.blockedSteers
  state.dockLocked =
    (input.existingSession && input.pendingKnowledge === "unknown") ||
    state.networkAxis === "mutating" ||
    state.networkAxis === "historyMutating" ||
    state.editAxis === "editingOther"

  return state
}

const nextVersion = (versions: Map<string, number>, sessionID: string) => {
  const next = (versions.get(sessionID) ?? 0) + 1
  versions.set(sessionID, next)
  return next
}

export function createPendingSnapshotCoordinator(bindings: PendingSnapshotCoordinatorBindings) {
  const refreshVersions = new Map<string, number>()
  const mutationVersions = new Map<string, number>()
  const refreshTasks = new Map<string, Promise<void>>()

  const blocked = (sessionID: string, reason?: PendingBlockReason): PendingActionResult<SessionPending> => ({
    kind: "blocked",
    reason: reason ?? "blocked_by_pending",
    state: bindings.isKnown(sessionID) ? bindings.read(sessionID) : bindings.emptyState,
  })

  const refresh = (sessionID: string, opts?: { force?: boolean }) => {
    if (!opts?.force) {
      if (bindings.isMutating(sessionID)) return refreshTasks.get(sessionID)
      if (bindings.isLoading(sessionID)) return refreshTasks.get(sessionID)
      if (bindings.isKnown(sessionID)) return refreshTasks.get(sessionID)
    } else if (bindings.isMutating(sessionID)) {
      return refreshTasks.get(sessionID)
    }

    const refreshVersion = nextVersion(refreshVersions, sessionID)
    const seenMutationVersion = mutationVersions.get(sessionID) ?? 0
    bindings.setLoading(sessionID, true)

    let task: Promise<void>
    task = bindings
      .fetch(sessionID)
      .then((pending) => {
        if (!pending) return
        if ((refreshVersions.get(sessionID) ?? 0) !== refreshVersion) return
        if ((mutationVersions.get(sessionID) ?? 0) !== seenMutationVersion) return
        bindings.write(sessionID, pending)
      })
      .catch((error) => {
        bindings.onError(error)
      })
      .finally(() => {
        if ((refreshVersions.get(sessionID) ?? 0) === refreshVersion) {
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
    task: () => Promise<{ data?: SessionPending }>,
    opts?: PendingMutationOptions,
  ): Promise<PendingActionResult<SessionPending>> => {
    if (reason) return blocked(sessionID, reason)
    if (!bindings.isKnown(sessionID)) return blocked(sessionID, "pending_unknown")
    if (bindings.isMutating(sessionID)) return blocked(sessionID, "mutation_in_flight")

    nextVersion(mutationVersions, sessionID)
    bindings.setMutating(sessionID, true)

    try {
      const result = await task()
      const next = result.data ?? bindings.emptyState
      bindings.write(sessionID, next)
      return {
        kind: "applied",
        state: next,
      }
    } catch (error) {
      if (!opts?.suppressError?.(error)) bindings.onError(error)
      if (opts?.throwOnError) throw error
      return {
        kind: "failed",
        error,
        state: bindings.isKnown(sessionID) ? bindings.read(sessionID) : bindings.emptyState,
      }
    } finally {
      bindings.setMutating(sessionID, undefined)
    }
  }

  return {
    blocked,
    refresh,
    mutate,
  }
}
