import { describe, expect } from "bun:test"
import { DateTime, Effect, Fiber, Layer, Stream } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Prompt } from "@opencode-ai/core/session/prompt"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionPromptInputMaterializer } from "@opencode-ai/core/session/prompt-input-materializer"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { testEffect } from "./lib/effect"

const executionCalls: SessionV2.ID[] = []
const interruptCalls: SessionV2.ID[] = []
const wakeCalls: SessionV2.ID[] = []
const startCalls: SessionV2.ID[] = []
const activeSessions = new Set<SessionV2.ID>()
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.sync(() => new Set(activeSessions)),
    resume: (sessionID) =>
      Effect.sync(() => {
        executionCalls.push(sessionID)
      }),
    start: (sessionID) =>
      Effect.sync(() => {
        startCalls.push(sessionID)
      }),
    interrupt: (sessionID) =>
      Effect.sync(() => {
        interruptCalls.push(sessionID)
      }),
    wake: (sessionID) =>
      Effect.sync(() => {
        wakeCalls.push(sessionID)
      }),
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [[SessionExecution.node, execution]],
  ),
)
let mutableMaterializeCount = 0
const mutableMaterializer = Layer.succeed(
  SessionPromptInputMaterializer.Service,
  SessionPromptInputMaterializer.Service.of({
    materialize: (input) =>
      Effect.sync(() => ({
        ...input,
        text: `${input.text} materialized-${++mutableMaterializeCount}`,
      })),
  }),
)
const itWithMutableMaterializer = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [SessionExecution.node, execution],
      [SessionPromptInputMaterializer.node, mutableMaterializer],
    ],
  ),
)
const sessionID = SessionV2.ID.make("ses_prompt_test")
const messageID = SessionMessage.ID.create()

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: "/project",
      title: "test",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const admitted = (id: SessionMessage.ID) => Database.Service.use(({ db }) => SessionInput.find(db, id))
const admittedCount = Database.Service.use(({ db }) =>
  db
    .select()
    .from(SessionInputTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.length),
    ),
)
const eventCount = (type: string) =>
  Database.Service.use(({ db }) =>
    db
      .select()
      .from(EventTable)
      .where(eq(EventTable.type, type))
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) => rows.length),
      ),
  )

describe("SessionV2.prompt", () => {
  it.effect("exposes the execution registry", () =>
    Effect.gen(function* () {
      activeSessions.add(sessionID)
      expect(Array.from(yield* (yield* SessionV2.Service).active)).toEqual([sessionID])
    }).pipe(Effect.ensuring(Effect.sync(() => activeSessions.clear()))),
  )

  it.effect("delegates execution continuation through SessionExecution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0
      yield* session.resume(sessionID)
      expect(executionCalls).toEqual([sessionID])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("delegates registered execution start through SessionExecution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      startCalls.length = 0
      yield* session.start(sessionID)
      expect(startCalls).toEqual([sessionID])
    }),
  )

  it.effect("delegates process-local interruption through SessionExecution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      yield* session.interrupt(sessionID)
      expect(interruptCalls).toEqual([sessionID])
      expect(yield* session.messages({ sessionID })).toEqual([])
    }),
  )

  it.effect("delegates interruption without requiring a recorded Session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      yield* session.interrupt(SessionV2.ID.make("ses_missing"))
      expect(interruptCalls).toEqual([SessionV2.ID.make("ses_missing")])
    }),
  )

  it.effect("demotes pending steers to the front of queue on interruption", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "queued" }),
        delivery: "queue",
        resume: false,
      })
      const steer1 = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "steer 1" }),
        delivery: "steer",
        resume: false,
      })
      const steer2 = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "steer 2" }),
        delivery: "steer",
        resume: false,
      })

      expect(yield* session.pending(sessionID)).toMatchObject([
        { id: queued.id, delivery: "queue" },
        { id: steer1.id, delivery: "steer" },
        { id: steer2.id, delivery: "steer" },
      ])

      activeSessions.add(sessionID)
      yield* session.interrupt(sessionID)

      expect(interruptCalls).toEqual([sessionID])
      expect(yield* session.pending(sessionID)).toMatchObject([
        { id: steer1.id, delivery: "queue" },
        { id: steer2.id, delivery: "queue" },
        { id: queued.id, delivery: "queue" },
      ])
    }).pipe(Effect.ensuring(Effect.sync(() => activeSessions.clear()))),
  )

  it.effect("does not demote pending steers when interrupting an idle session", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "queued" }),
        delivery: "queue",
        resume: false,
      })
      const steer = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "steer" }),
        delivery: "steer",
        resume: false,
      })

      yield* session.interrupt(sessionID)

      expect(interruptCalls).toEqual([sessionID])
      expect(yield* session.pending(sessionID)).toMatchObject([
        { id: queued.id, delivery: "queue" },
        { id: steer.id, delivery: "steer" },
      ])
    }),
  )

  it.effect("durably admits one user message before transcript promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      const message = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })

      expect(message.prompt.text).toBe("Fix the failing tests")
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admitted(message.id)).toMatchObject({
        id: message.id,
        sessionID,
        prompt: { text: "Fix the failing tests" },
        delivery: "steer",
      })
    }),
  )

  it.effect("applies pending prompt model and agent only when the prompt is promoted", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const model = {
        providerID: ProviderV2.ID.make("provider"),
        id: ModelV2.ID.make("model"),
        variant: ModelV2.VariantID.make("high"),
      }

      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run with selected model" }),
        delivery: "queue",
        agent: "plan",
        model,
        resume: false,
      })
      const before = yield* db
        .select({ agent: SessionTable.agent, model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)

      expect(before?.agent).toBeNull()
      expect(before?.model).toBeNull()

      yield* SessionInput.promoteNextQueued(db, events, sessionID)
      const after = yield* db
        .select({ agent: SessionTable.agent, model: SessionTable.model })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)

      expect(after?.agent).toBe("plan")
      expect(after?.model).toEqual(model)
      expect(yield* admitted(queued.id)).toHaveProperty("promotedSeq")
    }),
  )

  it.effect("lists pending inbox inputs in admission order", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Steer first" }),
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Queue second" }),
        delivery: "queue",
        resume: false,
      })

      expect(yield* session.pending(sessionID)).toMatchObject([
        { id: first.id, prompt: { text: "Steer first" }, delivery: "steer" },
        { id: second.id, prompt: { text: "Queue second" }, delivery: "queue" },
      ])

      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)

      expect(yield* session.pending(sessionID)).toMatchObject([
        { id: second.id, prompt: { text: "Queue second" }, delivery: "queue" },
      ])
    }),
  )

  it.effect("updates pending prompt text and delivery before promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Original queue" }),
        delivery: "queue",
        resume: false,
      })

      expect(
        yield* session.updatePending({
          sessionID,
          messageID: queued.id,
          prompt: Prompt.make({ text: "Edited steer" }),
          delivery: "steer",
        }),
      ).toMatchObject([{ id: queued.id, prompt: { text: "Edited steer" }, delivery: "steer" }])

      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)

      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: queued.id, type: "user", text: "Edited steer" },
      ])
      expect(yield* session.pending(sessionID)).toEqual([])
    }),
  )

  it.effect("returns a typed not-found error when a stale pending update loses its projection race", () =>
    Effect.gen(function* () {
      yield* setup
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Original queue" }),
        delivery: "queue",
        resume: false,
      })
      yield* events.project(SessionEvent.PromptUpdated, () =>
        Effect.die(new SessionInput.LifecycleConflict({ id: queued.id })),
      )

      const error = yield* session
        .updatePending({
          sessionID,
          messageID: queued.id,
          prompt: Prompt.make({ text: "Edited" }),
        })
        .pipe(Effect.flip)

      expect(error._tag).toBe("Session.MessageNotFoundError")
      expect(yield* eventCount("session.next.prompt.updated.v1")).toBe(0)
    }),
  )

  it.effect("returns a typed not-found error when a stale pending discard loses its projection race", () =>
    Effect.gen(function* () {
      yield* setup
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Original queue" }),
        delivery: "queue",
        resume: false,
      })
      yield* events.project(SessionEvent.PromptDiscarded, () =>
        Effect.die(new SessionInput.LifecycleConflict({ id: queued.id })),
      )

      const error = yield* session.removePending({ sessionID, messageID: queued.id }).pipe(Effect.flip)

      expect(error._tag).toBe("Session.MessageNotFoundError")
      expect(yield* eventCount("session.next.prompt.discarded.v1")).toBe(0)
    }),
  )

  it.effect("returns a typed conflict error when a stale pending reorder loses its projection race", () =>
    Effect.gen(function* () {
      yield* setup
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First queue" }),
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second queue" }),
        delivery: "queue",
        resume: false,
      })
      yield* events.project(SessionEvent.PromptReordered, () =>
        Effect.die(new SessionInput.LifecycleConflict({ id: first.id })),
      )

      const error = yield* session.reorderPending({ sessionID, ids: [second.id, first.id] }).pipe(Effect.flip)

      expect(error._tag).toBe("Session.PendingInputConflictError")
      expect(yield* eventCount("session.next.prompt.reordered.v1")).toBe(0)
    }),
  )

  it.effect("keeps steer promotion bounded by the latest pending revision", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Queue first" }),
        delivery: "queue",
        resume: false,
      })
      const cutoff = yield* EventV2.latestSequence(db, sessionID)
      yield* session.updatePending({ sessionID, messageID: queued.id, delivery: "steer" })

      yield* SessionInput.promoteSteers(db, events, sessionID, cutoff)

      expect(yield* admitted(queued.id)).not.toHaveProperty("promotedSeq")
      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)
      expect(yield* admitted(queued.id)).toHaveProperty("promotedSeq")
    }),
  )

  it.effect("reorders pending inputs before queue promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First queue" }),
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second queue" }),
        delivery: "queue",
        resume: false,
      })

      expect(yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })).toMatchObject([
        { id: second.id },
        { id: first.id },
      ])
      yield* SessionInput.promoteNextQueued(db, events, sessionID)

      expect(yield* admitted(second.id)).toHaveProperty("promotedSeq")
      expect(yield* admitted(first.id)).not.toHaveProperty("promotedSeq")
    }),
  )

  it.effect("does not promote a different queued input after a stale queue selection", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First queue" }),
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second queue" }),
        delivery: "queue",
        resume: false,
      })
      const cutoff = yield* EventV2.latestSequence(db, sessionID)
      const selection = yield* SessionInput.selectionAfterPromotion(db, sessionID, "queue", cutoff)
      if (selection.queue === undefined) return yield* Effect.die("Expected queue selection")

      yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })

      expect(yield* SessionInput.promoteNextQueued(db, events, sessionID, selection.queue)).toBe(false)
      expect(yield* admitted(first.id)).not.toHaveProperty("promotedSeq")
      expect(yield* admitted(second.id)).not.toHaveProperty("promotedSeq")

      expect(yield* SessionInput.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* admitted(second.id)).toHaveProperty("promotedSeq")
      expect(yield* admitted(first.id)).not.toHaveProperty("promotedSeq")
    }),
  )

  it.effect("rejects stale prompt promotion after a pending reorder", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First queue" }),
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second queue" }),
        delivery: "queue",
        resume: false,
      })
      yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })

      const failure = yield* SessionInput.projectPrompted(db, {
        id: first.id,
        sessionID,
        prompt: first.prompt,
        delivery: first.delivery,
        timeCreated: first.timeCreated,
        promotedSeq: Number.MAX_SAFE_INTEGER,
        expectedRevisionSeq: first.revisionSeq,
        expectedOrderSeq: first.admittedSeq,
      }).pipe(Effect.catchDefect(Effect.succeed))

      expect(failure).toMatchObject({ _tag: "SessionInput.LifecycleConflict", id: first.id })
      expect(yield* admitted(first.id)).not.toHaveProperty("promotedSeq")
    }),
  )

  it.effect("treats reordering as a pending revision for steer cutoffs", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First steer" }),
        delivery: "steer",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second steer" }),
        delivery: "steer",
        resume: false,
      })
      const cutoff = second.admittedSeq

      yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })
      yield* SessionInput.promoteSteers(db, events, sessionID, cutoff)

      expect(yield* admitted(first.id)).not.toHaveProperty("promotedSeq")
      expect(yield* admitted(second.id)).not.toHaveProperty("promotedSeq")

      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)

      expect(yield* admitted(first.id)).toHaveProperty("promotedSeq")
      expect(yield* admitted(second.id)).toHaveProperty("promotedSeq")
    }),
  )

  it.effect("rejects duplicate IDs when reordering pending inputs", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "First queue" }),
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Second queue" }),
        delivery: "queue",
        resume: false,
      })

      const failure = yield* session.reorderPending({ sessionID, ids: [first.id, first.id] }).pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PendingInputConflictError", sessionID })
      expect(yield* session.pending(sessionID)).toMatchObject([{ id: first.id }, { id: second.id }])
    }),
  )

  it.effect("discards pending inputs without allowing message ID reuse", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        id: messageID,
        sessionID,
        prompt: Prompt.make({ text: "Discard me" }),
        resume: false,
      }

      yield* session.prompt(input)
      expect(yield* session.removePending({ sessionID, messageID })).toEqual([])
      const failure = yield* session.prompt(input).pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID, messageID })
      expect(yield* session.pending(sessionID)).toEqual([])
    }),
  )

  it.effect("rejects stale prompt projection after a pending discard", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const queued = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Discard before promote" }),
        delivery: "queue",
        resume: false,
      })
      yield* session.removePending({ sessionID, messageID: queued.id })

      const failure = yield* SessionInput.projectPrompted(db, {
        id: queued.id,
        sessionID,
        prompt: queued.prompt,
        delivery: queued.delivery,
        timeCreated: queued.timeCreated,
        promotedSeq: Number.MAX_SAFE_INTEGER,
        expectedRevisionSeq: queued.revisionSeq,
        expectedOrderSeq: queued.admittedSeq,
      }).pipe(Effect.catchDefect(Effect.succeed))

      expect(failure).toMatchObject({ _tag: "SessionInput.LifecycleConflict", id: queued.id })
      expect(yield* admitted(queued.id)).toBeUndefined()
    }),
  )

  it.effect("resolves attachment MIME before admission", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      const message = yield* session.prompt({
        sessionID,
        prompt: {
          text: "Inspect this image",
          files: [{ uri: "data:image/png;base64,aGVsbG8=", name: "image.png" }],
        },
        resume: false,
      })

      expect(message.prompt.files).toEqual([
        { uri: "data:image/png;base64,aGVsbG8=", name: "image.png", mime: "image/png" },
      ])
      expect((yield* admitted(message.id))?.prompt.files).toEqual(message.prompt.files)
    }),
  )

  it.effect("streams durable Session events after an aggregate sequence", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const fiber = yield* session.events({ sessionID }).pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)
      const streamed = Array.from(yield* Fiber.join(fiber))

      expect(streamed.map((event) => [event.durable?.seq, event.type])).toEqual([
        [0, "session.next.prompt.admitted"],
        [1, "session.next.prompt.admitted"],
        [2, "session.next.prompted"],
        [3, "session.next.prompted"],
      ])
      expect(
        Array.from(
          yield* session
            .events({ sessionID, after: streamed[0]!.durable?.seq })
            .pipe(Stream.take(1), Stream.runCollect),
        ).map((event) => [event.durable?.seq, event.type]),
      ).toEqual([[1, "session.next.prompt.admitted"]])
    }),
  )

  it.effect("resumes through a recorded message without appending another prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const message = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })

      executionCalls.length = 0
      wakeCalls.length = 0
      yield* session.resume(sessionID)

      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admitted(message.id)).not.toHaveProperty("promotedSeq")
      expect(executionCalls).toEqual([sessionID])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("records distinct messages when the ID is omitted", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = { sessionID, prompt: Prompt.make({ text: "Fix the failing tests" }), resume: false }

      const first = yield* session.prompt(input)
      const second = yield* session.prompt(input)

      expect(second.id).not.toBe(first.id)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(2)
    }),
  )

  it.effect("returns the original recorded message when the ID is retried", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      }

      const first = yield* session.prompt(input)
      const retried = yield* session.prompt(input)

      expect(retried).toEqual(first)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("wakes execution when an exact prompt retry recovers a committed message", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Recover committed prompt" }),
        resume: false,
      }
      const first = yield* session.prompt(input)
      wakeCalls.length = 0

      const retried = yield* session.prompt({ ...input, resume: true })

      expect(retried).toEqual(first)
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("rejects reuse of one ID with a different prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      yield* session.prompt({
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
      })
      const failure = yield* session
        .prompt({
          sessionID,
          id: messageID,
          prompt: Prompt.make({ text: "Delete the failing tests" }),
          resume: false,
        })
        .pipe(Effect.flip)

      expect(failure._tag).toBe("Session.PromptConflictError")
      expect(yield* session.messages({ sessionID })).toHaveLength(0)
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("rejects reuse of one ID with a different delivery mode", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      yield* session.prompt({
        id: messageID,
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })
      const failure = yield* session
        .prompt({
          id: messageID,
          sessionID,
          prompt: Prompt.make({ text: "Fix the failing tests" }),
          delivery: "queue",
          resume: false,
        })
        .pipe(Effect.flip)

      expect(failure._tag).toBe("Session.PromptConflictError")
    }),
  )

  it.effect("returns one recorded message to concurrent exact retries", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      }

      const messages = yield* Effect.all([session.prompt(input), session.prompt(input)], { concurrency: "unbounded" })

      expect(messages[1]).toEqual(messages[0])
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.PromptAdmitted.type, 1))).toBe(1)
    }),
  )

  itWithMutableMaterializer.effect("returns the original admission to exact retries without re-materializing", () =>
    Effect.gen(function* () {
      mutableMaterializeCount = 0
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: {
          text: "Use the attached file",
          files: [{ uri: "file:///project/context.txt", name: "context.txt" }],
        },
        resume: false,
      }

      const first = yield* session.prompt(input)
      const second = yield* session.prompt(input)

      expect(second).toEqual(first)
      expect(first).toMatchObject({ prompt: { text: "Use the attached file materialized-1" } })
      expect(mutableMaterializeCount).toBe(1)
      expect(yield* admittedCount).toBe(1)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.PromptAdmitted.type, 1))).toBe(1)
    }),
  )

  it.effect("promotes one message once under concurrent promotion attempts", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "Promote once" }), resume: false })

      yield* Effect.all(
        [
          SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER),
          SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER),
        ],
        { concurrency: "unbounded" },
      )

      expect(yield* eventCount(EventV2.versionedType(SessionEvent.Prompted.type, 1))).toBe(1)
      expect(yield* admitted(messageID)).toMatchObject({ promotedSeq: 1 })
      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: messageID, type: "user", text: "Promote once" },
      ])
    }),
  )

  it.effect("promotes steers only through the captured inbox cutoff", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const first = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Before cutoff" }), resume: false })
      const cutoff = first.admittedSeq
      const second = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "After cutoff" }), resume: false })

      yield* SessionInput.promoteSteers(db, events, sessionID, cutoff)

      expect(yield* admitted(first.id)).toHaveProperty("promotedSeq")
      expect(yield* admitted(second.id)).not.toHaveProperty("promotedSeq")
    }),
  )

  it.effect("reprojects pending inbox input without scheduling execution", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      wakeCalls.length = 0
      yield* session.prompt({
        id: messageID,
        sessionID,
        prompt: Prompt.make({ text: "Replay pending" }),
        resume: false,
      })
      const recorded = yield* db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
        .pipe(Effect.orDie)

      yield* events.remove(sessionID)
      yield* db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, sessionID)).run().pipe(Effect.orDie)
      yield* db
        .delete(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.replayAll(
        recorded.map((event) => ({
          id: event.id,
          aggregateID: event.aggregate_id,
          seq: event.seq,
          type: event.type,
          data: event.data,
        })),
      )

      expect(yield* admitted(messageID)).toMatchObject({ id: messageID, prompt: { text: "Replay pending" } })
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("returns an exact retry of a legacy projected prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const prompt = Prompt.make({ text: "Historical prompt" })
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        prompt,
        delivery: "steer",
      })

      const retried = yield* session.prompt({ id: messageID, sessionID, prompt, resume: false })

      expect(retried).toMatchObject({ id: messageID, prompt: { text: "Historical prompt" } })
      expect(yield* admitted(messageID)).toHaveProperty("promotedSeq")
    }),
  )

  it.effect("returns an exact retry of a legacy projected queued prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const prompt = Prompt.make({ text: "Historical queued prompt" })
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        prompt,
        delivery: "queue",
      })

      const retried = yield* session.prompt({ id: messageID, sessionID, prompt, delivery: "queue", resume: false })

      expect(retried).toMatchObject({ id: messageID, prompt: { text: "Historical queued prompt" } })
      expect(yield* admitted(messageID)).toMatchObject({ delivery: "queue" })
    }),
  )

  it.effect("rejects reuse of one globally unique message ID across sessions", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const other = SessionV2.ID.make("ses_prompt_other")
      yield* db
        .insert(SessionTable)
        .values({
          id: other,
          project_id: Project.ID.global,
          slug: "other",
          directory: "/project",
          title: "other",
          version: "test",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const prompt = Prompt.make({ text: "Fix the failing tests" })

      yield* session.prompt({ id: messageID, sessionID, prompt, resume: false })
      const failure = yield* session
        .prompt({ id: messageID, sessionID: other, prompt, resume: false })
        .pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID: other, messageID })
    }),
  )

  it.effect("rejects a prompt ID already used by visible Session history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        text: "Existing history",
      })

      const failure = yield* session
        .prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "Conflicting prompt" }), resume: false })
        .pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID, messageID })
      expect(yield* admitted(messageID)).toBeUndefined()
    }),
  )

  it.effect("starts execution by default after recording the prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run by default" }) })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("starts execution when resume is explicitly true", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run explicitly" }),
        resume: true,
      })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("only records the prompt when resume is false", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Do not run" }), resume: false })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([])
    }),
  )
})
