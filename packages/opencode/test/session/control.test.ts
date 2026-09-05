import { describe, expect, test } from "bun:test"
import { Bus } from "../../src/bus"
import { AppRuntime } from "../../src/effect/app-runtime"
import { Instance } from "../../src/project/instance"
import { SessionControl } from "../../src/session/control"
import { SessionPending } from "../../src/session/pending"
import { SessionRunState } from "../../src/session/run-state"
import { SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { Log } from "../../src/util/log"
import { tmpdir } from "../fixture/fixture"

Log.init({ print: false })

const draft = (): SessionPending.Draft => ({
  kind: "prompt",
  preview: "queued",
  composer: {
    prompt: [{ type: "text", content: "queued", start: 0, end: 6 }],
    context: [],
  },
  request: {
    parts: [{ type: "text", text: "queued" }],
  },
})

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 50; i++) {
    if (fn()) return true
    await Bun.sleep(10)
  }
  return false
}

describe("session.control", () => {
  test("combines runtime status, stop state, and pending lanes", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sessionID = SessionID.make("ses_control_snapshot")

        await AppRuntime.runPromise(SessionStatus.Service.use((svc) => svc.set(sessionID, { type: "busy" })))
        await AppRuntime.runPromise(
          SessionPending.Service.use((svc) =>
            svc.add({
              sessionID,
              lane: "queue",
              draft: draft(),
            }),
          ),
        )
        await AppRuntime.runPromise(SessionRunState.Service.use((svc) => svc.requestStop(sessionID)))

        const control = await AppRuntime.runPromise(SessionControl.Service.use((svc) => svc.get(sessionID)))
        expect(control.status).toEqual({ type: "busy" })
        expect(control.runtime).toBe("busy")
        expect(control.stopRequested).toBe(true)
        expect(control.pending.stopRequested).toBe(true)
        expect(control.pending.queue).toHaveLength(1)

        const list = await AppRuntime.runPromise(SessionControl.Service.use((svc) => svc.list()))
        expect(list.get(sessionID)?.pending.queue).toHaveLength(1)
        expect(list.get(sessionID)?.runtime).toBe("busy")
      },
    })
  })

  test("emits unified control snapshots after status or pending changes", async () => {
    await using tmp = await tmpdir()
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const sessionID = SessionID.make("ses_control_event")
        const events: SessionControl.Info[] = []

        await AppRuntime.runPromise(SessionControl.Service.use((svc) => svc.get(sessionID)))
        const off = await AppRuntime.runPromise(
          Bus.Service.use((svc) =>
            svc.subscribeCallback(SessionControl.Event.Updated, (evt) => {
              events.push(evt.properties.control)
            }),
          ),
        )

        try {
          await AppRuntime.runPromise(SessionStatus.Service.use((svc) => svc.set(sessionID, { type: "busy" })))
          expect(await waitFor(() => events.some((item) => item.runtime === "busy"))).toBe(true)

          await AppRuntime.runPromise(
            SessionPending.Service.use((svc) =>
              svc.add({
                sessionID,
                lane: "queue",
                draft: draft(),
              }),
            ),
          )
          expect(await waitFor(() => events.some((item) => item.pending.queue.length === 1))).toBe(true)
        } finally {
          off()
        }
      },
    })
  })
})
