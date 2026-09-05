import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { EffectLogger } from "@/effect/logger"
import { InstanceState } from "@/effect/instance-state"
import { SessionPending } from "./pending"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"
import { Context, Effect, Layer } from "effect"
import z from "zod"

export namespace SessionControl {
  export const Runtime = z.enum(["idle", "busy"]).meta({ ref: "SessionControlRuntime" })
  export type Runtime = z.infer<typeof Runtime>

  export const Info = z
    .object({
      status: SessionStatus.Info,
      runtime: Runtime,
      stopRequested: z.boolean(),
      pending: SessionPending.Info,
    })
    .meta({
      ref: "SessionControl",
    })
  export type Info = z.infer<typeof Info>

  export const Event = {
    Updated: BusEvent.define(
      "session.control.updated",
      z.object({
        sessionID: SessionID.zod,
        control: Info,
      }),
    ),
  }

  export interface Interface {
    readonly get: (sessionID: SessionID) => Effect.Effect<Info>
    readonly list: () => Effect.Effect<Map<SessionID, Info>>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/SessionControl") {}

  const runtime = (status: SessionStatus.Info): Runtime => (status.type === "idle" ? "idle" : "busy")

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const status = yield* SessionStatus.Service
      const pending = yield* SessionPending.Service

      const snapshot = Effect.fn("SessionControl.snapshot")(function* (
        sessionID: SessionID,
        overrides?: {
          status?: SessionStatus.Info
          pending?: SessionPending.Info
        },
      ) {
        const currentStatus = overrides?.status ?? (yield* status.get(sessionID))
        const currentPending = overrides?.pending ?? (yield* pending.get(sessionID))
        const stopRequested = !!currentPending.stopRequested
        return {
          status: currentStatus,
          runtime: runtime(currentStatus),
          stopRequested,
          pending: {
            ...currentPending,
            stopRequested,
          },
        } satisfies Info
      })

      const publish = Effect.fn("SessionControl.publish")(function* (
        sessionID: SessionID,
        overrides?: {
          status?: SessionStatus.Info
          pending?: SessionPending.Info
        },
      ) {
        yield* bus.publish(Event.Updated, { sessionID, control: yield* snapshot(sessionID, overrides) })
      })

      const subscriptions = yield* InstanceState.make<void, never, never>(() =>
        Effect.gen(function* () {
          const off = yield* bus.subscribeAllCallback(
            InstanceState.bind((evt) => {
              if (evt.type === SessionStatus.Event.Status.type) {
                return Effect.runPromise(
                  publish(evt.properties.sessionID, { status: evt.properties.status }).pipe(
                    Effect.provide(EffectLogger.layer),
                  ),
                )
              }
              if (evt.type === SessionPending.Event.Updated.type) {
                return Effect.runPromise(
                  publish(evt.properties.sessionID, { pending: evt.properties.pending }).pipe(
                    Effect.provide(EffectLogger.layer),
                  ),
                )
              }
            }),
          )
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              off()
            }),
          )
        }),
      )

      const ensure = Effect.fn("SessionControl.ensure")(function* () {
        yield* InstanceState.get(subscriptions)
      })

      const get = Effect.fn("SessionControl.get")(function* (sessionID: SessionID) {
        yield* ensure()
        return yield* snapshot(sessionID)
      })

      const list = Effect.fn("SessionControl.list")(function* () {
        yield* ensure()
        const statuses = yield* status.list()
        const pendings = yield* pending.list()
        const ids = new Set<SessionID>([...statuses.keys(), ...pendings.keys()])
        const result = new Map<SessionID, Info>()
        for (const sessionID of ids) {
          result.set(sessionID, yield* snapshot(sessionID))
        }
        return result
      })

      return Service.of({ get, list })
    }),
  )

  export const defaultLayer = layer.pipe(
    Layer.provideMerge(SessionPending.defaultLayer),
    Layer.provideMerge(SessionStatus.defaultLayer),
    Layer.provide(Bus.layer),
  )
}
