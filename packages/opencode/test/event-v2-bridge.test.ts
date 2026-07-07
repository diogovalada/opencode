import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { DateTime, Deferred, Effect, Layer, Schema } from "effect"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { EventV2Bridge } from "@/event-v2-bridge"
import { awaitWithTimeout, testEffect } from "./lib/effect"

const LocationBridgeEvent = EventV2.define({
  type: "test.location.bridge",
  schema: {
    text: Schema.String,
  },
})

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2Bridge.eventNode])))

describe("EventV2Bridge", () => {
  it.live("emits location-scoped EventV2 payloads to the global bus without an instance ref", () =>
    Effect.gen(function* () {
      const dir = `/tmp/opencode-event-v2-bridge-${Math.random().toString(36).slice(2)}`
      const ref = Location.Ref.make({ directory: AbsolutePath.make(dir) })
      const locationLayer = Layer.succeed(
        Location.Service,
        Location.Service.of({
          directory: ref.directory,
          project: { id: Project.ID.global, directory: ref.directory },
        }),
      )
      const received = yield* Deferred.make<GlobalEvent>()

      const listener = (event: GlobalEvent) => {
        if (event.payload?.type === LocationBridgeEvent.type) {
          Deferred.doneUnsafe(received, Effect.succeed(event))
        }
      }
      GlobalBus.on("event", listener)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))

      yield* Effect.gen(function* () {
        const events = yield* EventV2.Service
        yield* events.publish(LocationBridgeEvent, { text: "queued follow-up" })
      }).pipe(Effect.provide(locationLayer))

      const event = yield* awaitWithTimeout(
        Deferred.await(received),
        "timed out waiting for location-scoped EventV2 global bus event",
      )

      expect(event.directory).toBe(ref.directory)
      expect(event.payload).toMatchObject({
        type: LocationBridgeEvent.type,
        properties: { text: "queued follow-up" },
      })
    }),
  )

  it.live("projects location-scoped durable session events into pending input storage", () =>
    Effect.gen(function* () {
      const dir = `/tmp/opencode-event-v2-bridge-${Math.random().toString(36).slice(2)}`
      const ref = Location.Ref.make({ directory: AbsolutePath.make(dir) })
      const locationLayer = Layer.succeed(
        Location.Service,
        Location.Service.of({
          directory: ref.directory,
          project: { id: Project.ID.global, directory: ref.directory },
        }),
      )
      const { db } = yield* Database.Service
      const sessionID = SessionSchema.ID.create()
      const messageID = SessionMessage.ID.create()
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: ref.directory, sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: ref.directory,
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)

      yield* Effect.gen(function* () {
        const events = yield* EventV2.Service
        yield* events.publish(SessionEvent.PromptAdmitted, {
          messageID,
          sessionID,
          timestamp: yield* DateTime.now,
          prompt: Prompt.make({ text: "queued follow-up" }),
          delivery: "queue",
        })
      }).pipe(Effect.provide(locationLayer))

      const pending = yield* SessionInput.pending(db, sessionID)

      expect(pending).toHaveLength(1)
      expect(pending[0]).toMatchObject({
        id: messageID,
        sessionID,
        delivery: "queue",
      })
      expect(pending[0]?.prompt.text).toBe("queued follow-up")
    }),
  )

  it.live("includes durable sequence metadata on location-scoped browser events", () =>
    Effect.gen(function* () {
      const dir = `/tmp/opencode-event-v2-bridge-${Math.random().toString(36).slice(2)}`
      const ref = Location.Ref.make({ directory: AbsolutePath.make(dir) })
      const locationLayer = Layer.succeed(
        Location.Service,
        Location.Service.of({
          directory: ref.directory,
          project: { id: Project.ID.global, directory: ref.directory },
        }),
      )
      const { db } = yield* Database.Service
      const sessionID = SessionSchema.ID.create()
      const messageID = SessionMessage.ID.create()
      const received = yield* Deferred.make<GlobalEvent>()
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: ref.directory, sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: Project.ID.global,
          slug: "test",
          directory: ref.directory,
          title: "test",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)

      const listener = (event: GlobalEvent) => {
        if (event.payload?.type === SessionEvent.PromptAdmitted.type) {
          Deferred.doneUnsafe(received, Effect.succeed(event))
        }
      }
      GlobalBus.on("event", listener)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))

      yield* Effect.gen(function* () {
        const events = yield* EventV2.Service
        yield* events.publish(SessionEvent.PromptAdmitted, {
          messageID,
          sessionID,
          timestamp: yield* DateTime.now,
          prompt: Prompt.make({ text: "queued follow-up" }),
          delivery: "queue",
        })
      }).pipe(Effect.provide(locationLayer))

      const event = yield* awaitWithTimeout(
        Deferred.await(received),
        "timed out waiting for durable location-scoped EventV2 global bus event",
      )

      expect(event.payload).toMatchObject({
        type: SessionEvent.PromptAdmitted.type,
        durable: { aggregateID: sessionID, version: 1 },
      })
      expect(event.payload.durable?.seq).toBeGreaterThanOrEqual(0)
    }),
  )
})
