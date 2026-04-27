import { describe, expect, test } from "bun:test"
import type { SessionPending } from "@opencode-ai/sdk/v2/client"
import {
  createPendingSnapshotCoordinator,
  derivePendingControllerState,
  getEditCancelBlockReason,
  getEditSaveBlockReason,
  getForegroundSubmitBlockReason,
  getHistoryMutationBlockReason,
  getPendingItemActionBlockReason,
  getPendingMoveLaneBlockReason,
  getQueueSubmitBlockReason,
  getResolveBlockedSteersBlockReason,
  getResumeBlockReason,
  getStartEditBlockReason,
  getSteerSubmitBlockReason,
  getVisibleEditingItemID,
} from "./pending-controller"

const pending = (input: Partial<SessionPending> = {}): SessionPending => ({
  canSteer: false,
  paused: false,
  blockedSteers: false,
  steer: [],
  queue: [],
  ...input,
})

const base = (input: Partial<Parameters<typeof derivePendingControllerState>[0]> = {}) => ({
  existingSession: true,
  runtime: "idle" as const,
  pendingKnowledge: "known" as const,
  pending: pending(),
  localEditID: undefined,
  composerHasDraft: false,
  refreshInFlight: false,
  followupMutationInFlight: false,
  historyMutationInFlight: false,
  stopProjectionActive: false,
  ...input,
})

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe("pending controller", () => {
  test("T1 existing idle session with unknown pending blocks foreground submit", () => {
    expect(getForegroundSubmitBlockReason(base({ pendingKnowledge: "unknown" }))).toBe("pending_unknown")
  })

  test("T2 hydrate resolves empty and enables foreground submit", () => {
    const state = derivePendingControllerState(base())
    expect(state.mode).toBe("idleClear")
    expect(state.canForegroundSubmit).toBe(true)
  })

  test("T3 hydrate resolves queued items and blocks foreground submit", () => {
    expect(
      getForegroundSubmitBlockReason(
        base({
          pending: pending({ queue: [{ id: "q1" } as SessionPending["queue"][number]] }),
        }),
      ),
    ).toBe("blocked_by_pending")
  })

  test("T4 refreshing does not block queue submit", () => {
    expect(
      getQueueSubmitBlockReason(
        base({
          runtime: "busy",
          refreshInFlight: true,
        }),
      ),
    ).toBeUndefined()
  })

  test("T5 refreshing does not block edit save for an active local edit", () => {
    expect(
      getEditSaveBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
          refreshInFlight: true,
        }),
      ),
    ).toBeUndefined()
  })

  test("T6 stale refresh cannot wedge controller into mutating mode", () => {
    const state = derivePendingControllerState(
      base({
        refreshInFlight: true,
      }),
    )
    expect(state.networkAxis).toBe("refreshing")
    expect(state.dockLocked).toBe(false)
  })

  test("T7 history mutation is blocked while editing self", () => {
    expect(
      getHistoryMutationBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBe("editing_in_progress")
  })

  test("history mutation is blocked while pending followups remain", () => {
    expect(
      getHistoryMutationBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
        }),
      ),
    ).toBe("blocked_by_pending")
  })

  test("history mutation is allowed while the scheduler is paused but empty", () => {
    expect(
      getHistoryMutationBlockReason(
        base({
          pending: pending({ paused: true }),
        }),
      ),
    ).toBeUndefined()
  })

  test("T8 stop remains available while editing self during busy runtime", () => {
    const state = derivePendingControllerState(
      base({
        runtime: "busy",
        pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
        localEditID: "item-1",
      }),
    )
    expect(state.mode).toBe("editingSelfBusy")
    expect(state.canStop).toBe(true)
  })

  test("T9 deleting the currently edited item is allowed", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("deleting an unrelated item remains allowed during a local edit", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("deleting the edited item remains allowed when the edit is local", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("T10 busy can steer enables both queue and steer submits", () => {
    const state = derivePendingControllerState(
      base({
        runtime: "busy",
        pending: pending({ canSteer: true }),
      }),
    )
    expect(state.mode).toBe("busyCanSteer")
    expect(state.canQueueSubmit).toBe(true)
    expect(state.canSteerSubmit).toBe(true)
    expect(state.primaryFollowupLane).toBe("steer")
  })

  test("T11 busy without steer capability blocks steer explicitly", () => {
    const state = derivePendingControllerState(
      base({
        runtime: "busy",
        pending: pending({ canSteer: false }),
      }),
    )
    expect(getSteerSubmitBlockReason(base({ runtime: "busy", pending: pending({ canSteer: false }) }))).toBe(
      "cannot_steer_now",
    )
    expect(state.primaryFollowupLane).toBe("queue")
  })

  test("T12 idle with queued items blocks foreground submit", () => {
    expect(
      getForegroundSubmitBlockReason(
        base({
          pending: pending({ queue: [{ id: "q1" } as SessionPending["queue"][number]] }),
        }),
      ),
    ).toBe("blocked_by_pending")
  })

  test("T13 idle with blocked steers blocks resume", () => {
    expect(
      getResumeBlockReason(
        base({
          pending: pending({
            paused: true,
            blockedSteers: true,
            steer: [{ id: "s1" } as SessionPending["steer"][number]],
          }),
        }),
      ),
    ).toBe("blocked_by_pending")
  })

  test("T14 paused idle queue-only state enables resume", () => {
    expect(
      getResumeBlockReason(
        base({
          pending: pending({
            paused: true,
            queue: [{ id: "q1" } as SessionPending["queue"][number]],
          }),
        }),
      ),
    ).toBeUndefined()
  })

  test("resume is blocked while a local edit is active", () => {
    expect(
      getResumeBlockReason(
        base({
          pending: pending({
            paused: true,
            queue: [{ id: "item-1" } as SessionPending["queue"][number]],
          }),
          localEditID: "item-1",
        }),
      ),
    ).toBe("editing_in_progress")
  })

  test("paused idle blocked-steer state enables move-all-steers-to-queue", () => {
    expect(
      getResolveBlockedSteersBlockReason(
        base({
          pending: pending({
            paused: true,
            blockedSteers: true,
            steer: [{ id: "s1" } as SessionPending["steer"][number]],
          }),
        }),
      ),
    ).toBeUndefined()
  })

  test("T15 queue submit is blocked while another followup mutation is in flight", () => {
    expect(
      getQueueSubmitBlockReason(
        base({
          runtime: "busy",
          followupMutationInFlight: true,
        }),
      ),
    ).toBe("mutation_in_flight")
  })

  test("T16 save-edit is blocked while another followup mutation is in flight", () => {
    expect(
      getEditSaveBlockReason(
        base({
          followupMutationInFlight: true,
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBe("mutation_in_flight")
  })

  test("T17 cancel-edit is blocked while another followup mutation is in flight", () => {
    expect(
      getEditCancelBlockReason(
        base({
          followupMutationInFlight: true,
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBe("mutation_in_flight")
  })

  test("existing session with unknown pending keeps dock locked", () => {
    const state = derivePendingControllerState(base({ pendingKnowledge: "unknown" }))
    expect(state.dockLocked).toBe(true)
    expect(state.mode).toBe("hydratingExisting")
  })

  test("local edit stays active while the item remains present", () => {
    const state = derivePendingControllerState(
      base({
        pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
        localEditID: "item-1",
      }),
    )
    expect(state.editAxis).toBe("editingSelf")
    expect(state.mode).toBe("editingSelfIdle")
  })

  test("visible editing item stays visible while pending state is still hydrating", () => {
    expect(
      getVisibleEditingItemID(
        base({
          pendingKnowledge: "unknown",
          localEditID: "item-1",
        }),
      ),
    ).toBe("item-1")
  })

  test("visible editing item clears once the pending item disappears", () => {
    expect(
      getVisibleEditingItemID(
        base({
          pending: pending({ queue: [{ id: "item-2" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("stop projection does not surface blocked-steers recovery UI", () => {
    const state = derivePendingControllerState(
      base({
        runtime: "busy",
        stopProjectionActive: true,
        pending: pending({
          paused: false,
          blockedSteers: false,
          steer: [{ id: "s1" } as SessionPending["steer"][number]],
        }),
      }),
    )
    expect(state.pendingShape).toBe("blockedSteers")
    expect(state.showBlockedSteersRecovery).toBe(false)
  })

  test("server-confirmed stop request blocks follow-up and row actions", () => {
    const input = base({
      runtime: "busy",
      pending: pending({ stopRequested: true, queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
    })
    expect(getQueueSubmitBlockReason(input)).toBe("blocked_by_pending")
    expect(getPendingItemActionBlockReason(input)).toBe("blocked_by_pending")
    expect(getStartEditBlockReason(input)).toBe("blocked_by_pending")
  })

  test("projected stop request blocks starting edit", () => {
    expect(
      getStartEditBlockReason(
        base({
          runtime: "busy",
          stopProjectionActive: true,
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
        }),
      ),
    ).toBe("blocked_by_pending")
  })

  test("starting edit requires an empty composer", () => {
    expect(
      getStartEditBlockReason(
        base({
          composerHasDraft: true,
          pending: pending({ queue: [{ id: "q1" } as SessionPending["queue"][number]] }),
        }),
      ),
    ).toBe("editing_requires_empty_composer")
  })

  test("moving the currently edited item remains allowed", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("moving a different item also remains allowed while a local edit is active", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ queue: [{ id: "item-1" } as SessionPending["queue"][number]] }),
          localEditID: "item-1",
        }),
      ),
    ).toBeUndefined()
  })

  test("moving an item to steer is blocked when steering is unavailable", () => {
    expect(
      getPendingMoveLaneBlockReason(
        base({
          runtime: "busy",
          pending: pending({ canSteer: false }),
        }),
        "item-1",
        "steer",
      ),
    ).toBe("cannot_steer_now")
  })
})

describe("pending snapshot coordinator", () => {
  test("blocked mutations return the current pending snapshot", async () => {
    const state = {
      current: pending({ queue: [{ id: "q1" } as SessionPending["queue"][number]] }),
      loading: false,
      mutating: false,
      known: true,
    }
    const coordinator = createPendingSnapshotCoordinator({
      emptyState: pending(),
      isKnown: () => state.known,
      read: () => state.current,
      write: (_sessionID, next) => {
        state.current = next
      },
      isLoading: () => state.loading,
      setLoading: (_sessionID, next) => {
        state.loading = !!next
      },
      isMutating: () => state.mutating,
      setMutating: (_sessionID, next) => {
        state.mutating = !!next
      },
      fetch: async () => undefined,
      onError: () => undefined,
    })

    const result = await coordinator.mutate("s1", "mutation_in_flight", async () => ({ data: pending() }))
    expect(result).toEqual({
      kind: "blocked",
      reason: "mutation_in_flight",
      state: state.current,
    })
  })

  test("refresh started before a mutation cannot overwrite the mutation snapshot", async () => {
    const refreshResult = deferred<SessionPending | undefined>()
    const state = {
      current: pending({ queue: [{ id: "before" } as SessionPending["queue"][number]] }),
      loading: false,
      mutating: false,
      known: true,
    }
    const coordinator = createPendingSnapshotCoordinator({
      emptyState: pending(),
      isKnown: () => state.known,
      read: () => state.current,
      write: (_sessionID, next) => {
        state.current = next
      },
      isLoading: () => state.loading,
      setLoading: (_sessionID, next) => {
        state.loading = !!next
      },
      isMutating: () => state.mutating,
      setMutating: (_sessionID, next) => {
        state.mutating = !!next
      },
      fetch: async () => refreshResult.promise,
      onError: () => undefined,
    })

    const inflightRefresh = coordinator.refresh("s1", { force: true })
    const mutation = await coordinator.mutate("s1", undefined, async () => ({
      data: pending({ queue: [{ id: "after" } as SessionPending["queue"][number]] }),
    }))

    expect(mutation).toEqual({
      kind: "applied",
      state: pending({ queue: [{ id: "after" } as SessionPending["queue"][number]] }),
    })

    refreshResult.resolve(pending({ queue: [{ id: "stale" } as SessionPending["queue"][number]] }))
    await inflightRefresh

    expect(state.current.queue.map((item) => item.id)).toEqual(["after"])
  })

  test("refresh started before an authoritative write cannot overwrite the newer snapshot", async () => {
    const refreshResult = deferred<SessionPending | undefined>()
    const state = {
      current: pending({ queue: [{ id: "before" } as SessionPending["queue"][number]] }),
      loading: false,
      mutating: false,
      known: true,
    }
    const coordinator = createPendingSnapshotCoordinator({
      emptyState: pending(),
      isKnown: () => state.known,
      read: () => state.current,
      write: (_sessionID, next) => {
        state.current = next
      },
      isLoading: () => state.loading,
      setLoading: (_sessionID, next) => {
        state.loading = !!next
      },
      isMutating: () => state.mutating,
      setMutating: (_sessionID, next) => {
        state.mutating = !!next
      },
      fetch: async () => refreshResult.promise,
      onError: () => undefined,
    })

    const inflightRefresh = coordinator.refresh("s1", { force: true })
    coordinator.authoritative("s1", pending({ queue: [{ id: "after" } as SessionPending["queue"][number]] }))

    refreshResult.resolve(pending({ queue: [{ id: "stale" } as SessionPending["queue"][number]] }))
    await inflightRefresh

    expect(state.current.queue.map((item) => item.id)).toEqual(["after"])
  })

  test("superseding forced refresh starts a new request instead of reusing an in-flight refresh", async () => {
    const firstRefresh = deferred<SessionPending | undefined>()
    const secondRefresh = deferred<SessionPending | undefined>()
    let fetchCount = 0
    const state = {
      current: pending({ queue: [{ id: "before" } as SessionPending["queue"][number]] }),
      loading: false,
      mutating: false,
      known: true,
    }
    const coordinator = createPendingSnapshotCoordinator({
      emptyState: pending(),
      isKnown: () => state.known,
      read: () => state.current,
      write: (_sessionID, next) => {
        state.current = next
      },
      isLoading: () => state.loading,
      setLoading: (_sessionID, next) => {
        state.loading = !!next
      },
      isMutating: () => state.mutating,
      setMutating: (_sessionID, next) => {
        state.mutating = !!next
      },
      fetch: async () => {
        fetchCount += 1
        return fetchCount === 1 ? firstRefresh.promise : secondRefresh.promise
      },
      onError: () => undefined,
    })

    const staleRefresh = coordinator.refresh("s1", { force: true })
    const forcedRefresh = coordinator.refresh("s1", { force: true, supersede: true })

    expect(fetchCount).toBe(2)

    secondRefresh.resolve(pending({ queue: [{ id: "after" } as SessionPending["queue"][number]] }))
    expect(await forcedRefresh).toBe("applied")

    firstRefresh.resolve(pending({ queue: [{ id: "stale" } as SessionPending["queue"][number]] }))
    expect(await staleRefresh).toBe("skipped")

    expect(state.current.queue.map((item) => item.id)).toEqual(["after"])
  })
})
