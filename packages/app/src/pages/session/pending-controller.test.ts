import { describe, expect, test } from "bun:test"
import type { SessionPending } from "@opencode-ai/sdk/v2/client"
import {
  derivePendingControllerState,
  getEditCancelBlockReason,
  getEditSaveBlockReason,
  getForegroundSubmitBlockReason,
  getHistoryMutationBlockReason,
  getPendingItemActionBlockReason,
  getQueueSubmitBlockReason,
  getResumeBlockReason,
  getStartEditBlockReason,
  getSteerSubmitBlockReason,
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
  editorID: "editor-self",
  composerHasDraft: false,
  refreshInFlight: false,
  followupMutationInFlight: false,
  historyMutationInFlight: false,
  stopProjectionActive: false,
  ...input,
})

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

  test("T5 refreshing does not block edit save for active self edit", () => {
    expect(
      getEditSaveBlockReason(
        base({
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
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
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
          localEditID: "item-1",
        }),
      ),
    ).toBe("editing_in_progress")
  })

  test("T8 stop remains available while editing self during busy runtime", () => {
    const state = derivePendingControllerState(
      base({
        runtime: "busy",
        pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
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
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
          localEditID: "item-1",
        }),
        "delete",
        "item-1",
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
  })

  test("T11 busy without steer capability blocks steer explicitly", () => {
    expect(
      getSteerSubmitBlockReason(
        base({
          runtime: "busy",
          pending: pending({ canSteer: false }),
        }),
      ),
    ).toBe("cannot_steer_now")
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
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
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
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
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

  test("starting edit requires an empty composer", () => {
    expect(getStartEditBlockReason(base({ composerHasDraft: true, pending: pending({ queue: [{ id: "q1" } as SessionPending["queue"][number]] }) }))).toBe(
      "editing_requires_empty_composer",
    )
  })

  test("moving the currently edited item is blocked", () => {
    expect(
      getPendingItemActionBlockReason(
        base({
          pending: pending({ editing: "item-1", editingOwner: "editor-self" }),
          localEditID: "item-1",
        }),
        "move",
        "item-1",
      ),
    ).toBe("editing_in_progress")
  })
})
