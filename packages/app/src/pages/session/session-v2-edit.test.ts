import { describe, expect, test } from "bun:test"
import { saveSessionV2PendingEdit, type SessionV2EditIdentity } from "./session-v2-edit"

describe("session V2 pending edit", () => {
  test("does not clear a successor edit when an older save settles", async () => {
    const barrier = Promise.withResolvers<boolean>()
    let sessionID = "session-a"
    let edit: SessionV2EditIdentity = { sessionID, id: "edit-a" }
    let clears = 0

    const saving = saveSessionV2PendingEdit({
      sessionID,
      messageID: "edit-a",
      text: "updated",
      currentSession: () => sessionID,
      currentEdit: () => edit,
      hasPending: () => true,
      update: () => barrier.promise,
      refresh: async () => {},
      clear: () => {
        clears++
      },
      fail: () => {},
    })

    sessionID = "session-b"
    edit = { sessionID, id: "edit-b" }
    barrier.resolve(true)

    await expect(saving).resolves.toBe("detached")
    expect(clears).toBe(0)
    expect(edit).toEqual({ sessionID: "session-b", id: "edit-b" })
  })

  test("does not refresh or clear the current session after an older save fails", async () => {
    const barrier = Promise.withResolvers<boolean>()
    let sessionID = "session-a"
    let edit: SessionV2EditIdentity = { sessionID, id: "edit-a" }
    let refreshes = 0
    let clears = 0
    let failures = 0

    const saving = saveSessionV2PendingEdit({
      sessionID,
      messageID: "edit-a",
      text: "updated",
      currentSession: () => sessionID,
      currentEdit: () => edit,
      hasPending: () => true,
      update: () => barrier.promise,
      refresh: async () => {
        refreshes++
      },
      clear: () => {
        clears++
      },
      fail: () => {
        failures++
      },
    })

    sessionID = "session-b"
    edit = { sessionID, id: "edit-b" }
    barrier.reject(new Error("conflict"))

    await expect(saving).resolves.toBe("detached")
    expect(refreshes).toBe(0)
    expect(clears).toBe(0)
    expect(failures).toBe(0)
  })

  test("clears the matching edit after a successful save", async () => {
    let clears = 0
    await expect(
      saveSessionV2PendingEdit({
        sessionID: "session-a",
        messageID: "edit-a",
        text: "updated",
        currentSession: () => "session-a",
        currentEdit: () => ({ sessionID: "session-a", id: "edit-a" }),
        hasPending: () => true,
        update: async () => true,
        refresh: async () => {},
        clear: () => {
          clears++
        },
        fail: () => {},
      }),
    ).resolves.toBe("applied")
    expect(clears).toBe(1)
  })

  test("detaches a consumed edit while preserving the composer draft", async () => {
    let clearOptions: { preserveDraft?: boolean } | undefined

    await expect(
      saveSessionV2PendingEdit({
        sessionID: "session-a",
        messageID: "edit-a",
        text: "unfinished local edit",
        currentSession: () => "session-a",
        currentEdit: () => ({ sessionID: "session-a", id: "edit-a" }),
        hasPending: () => false,
        update: async () => {
          throw new Error("must not update a consumed item")
        },
        refresh: async () => {},
        clear: (options) => {
          clearOptions = options
        },
        fail: () => {},
      }),
    ).resolves.toBe("detached")
    expect(clearOptions).toEqual({ preserveDraft: true })
  })
})
