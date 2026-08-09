export * as SessionPending from "./pending"

import { and, asc, eq, inArray, isNull, or } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import {
  Compaction,
  Delivery,
  Info,
  Message,
  Selection,
  Snapshot,
  Synthetic,
  SyntheticData,
  SyntheticMessage,
  Update,
  User,
  UserData,
} from "@opencode-ai/schema/session-pending"
import { Event } from "@opencode-ai/schema/event"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import { KeyedMutex } from "../effect/keyed-mutex"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionPendingTable, SessionTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export {
  Compaction,
  Delivery,
  Info,
  Message,
  Selection,
  Snapshot,
  Synthetic,
  SyntheticData,
  SyntheticMessage,
  Update,
  User,
  UserData,
}

const decodeUser = Schema.decodeUnknownSync(UserData)
const encodeUser = Schema.encodeSync(UserData)
const encodeSelection = Schema.encodeSync(Selection)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticData)
const encodeSynthetic = Schema.encodeSync(SyntheticData)
const decodeAdmittedEvent = Schema.decodeUnknownOption(SessionEvent.InputAdmitted.data)
const decodeUpdatedEvent = Schema.decodeUnknownOption(SessionEvent.InputUpdated.data)
const decodeRemovedEvent = Schema.decodeUnknownOption(SessionEvent.InputRemoved.data)
const decodePromotedEvent = Schema.decodeUnknownOption(SessionEvent.InputPromoted.data)
const decodePauseChangedEvent = Schema.decodeUnknownOption(SessionEvent.PendingPauseChanged.data)
const admittedEventType = Event.versionedType(
  SessionEvent.InputAdmitted.type,
  SessionEvent.InputAdmitted.durable.version,
)
const updatedEventType = Event.versionedType(SessionEvent.InputUpdated.type, SessionEvent.InputUpdated.durable.version)
const removedEventType = Event.versionedType(SessionEvent.InputRemoved.type, SessionEvent.InputRemoved.durable.version)
const promotedEventType = Event.versionedType(
  SessionEvent.InputPromoted.type,
  SessionEvent.InputPromoted.durable.version,
)
const pauseChangedEventType = Event.versionedType(
  SessionEvent.PendingPauseChanged.type,
  SessionEvent.PendingPauseChanged.durable.version,
)
const inboxLocks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()(
  "SessionPending.LifecycleConflict",
  {
    id: SessionMessage.ID,
  },
) {}

export class PendingNotFound extends Schema.TaggedErrorClass<PendingNotFound>()("SessionPending.PendingNotFound", {
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
}) {}

export class PendingOrderConflict extends Schema.TaggedErrorClass<PendingOrderConflict>()(
  "SessionPending.PendingOrderConflict",
  {
    sessionID: SessionSchema.ID,
  },
) {}

const fromRow = (row: typeof SessionPendingTable.$inferSelect): Info => {
  const base = {
    admittedSeq: row.admitted_seq,
    id: SessionMessage.ID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    timeCreated: DateTime.makeUnsafe(row.time_created),
  }
  if (row.type === "compaction") return Compaction.make({ ...base, type: "compaction" })
  if (!row.delivery) throw new LifecycleConflict({ id: base.id })
  if (row.type === "user")
    return User.make({
      ...base,
      type: "user",
      data: decodeUser(row.data),
      delivery: row.delivery,
    })
  if (row.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      data: decodeSynthetic(row.data),
      delivery: row.delivery,
      promptID: row.prompt_id ? SessionMessage.ID.make(row.prompt_id) : undefined,
    })
  throw new LifecycleConflict({ id: base.id })
}

export const find = Effect.fn("SessionPending.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db
    .select()
    .from(SessionPendingTable)
    .where(eq(SessionPendingTable.id, id))
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

export const compaction = Effect.fn("SessionPending.compaction")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.type, "compaction")))
    .orderBy(asc(SessionPendingTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const entry = fromRow(row)
  return entry.type === "compaction" ? entry : undefined
})

/**
 * Reconstruct an admitted record already consumed by promotion. The projected
 * message proves promotion happened, while the durable input lifecycle retains
 * the latest text and delivery used for retry reconciliation.
 */
const admittedFromHistory = Effect.fn("SessionPending.admittedFromHistory")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
) {
  const message = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (
    message !== undefined &&
    (message.session_id !== sessionID || (message.type !== "user" && message.type !== "synthetic"))
  )
    return yield* Effect.die(new LifecycleConflict({ id }))
  const rows = yield* db
    .select()
    .from(EventTable)
    .where(
      and(
        eq(EventTable.aggregate_id, sessionID),
        inArray(EventTable.type, [
          admittedEventType,
          updatedEventType,
          removedEventType,
          promotedEventType,
          pauseChangedEventType,
        ]),
      ),
    )
    .orderBy(asc(EventTable.seq))
    .all()
    .pipe(Effect.orDie)
  let admitted: User | Synthetic | undefined
  for (const row of rows) {
    if (row.type === admittedEventType) {
      const decoded = decodeAdmittedEvent(row.data)
      if (decoded._tag !== "Some" || decoded.value.inputID !== id) continue
      const base = {
        admittedSeq: row.seq,
        id,
        sessionID,
        timeCreated: DateTime.makeUnsafe(row.created),
      }
      admitted =
        decoded.value.input.type === "user"
          ? User.make({ ...base, ...decoded.value.input })
          : Synthetic.make({ ...base, ...decoded.value.input })
      continue
    }
    if (admitted === undefined) continue
    if (row.type === promotedEventType) {
      const decoded = decodePromotedEvent(row.data)
      if (decoded._tag === "Some" && decoded.value.inputID === id) break
      continue
    }
    if (row.type === pauseChangedEventType) {
      const decoded = decodePauseChangedEvent(row.data)
      if (decoded._tag !== "Some" || !decoded.value.paused || admitted.delivery === "queue") continue
      admitted =
        admitted.type === "user"
          ? User.make({ ...admitted, delivery: "queue" })
          : Synthetic.make({ ...admitted, delivery: "queue" })
      continue
    }
    if (row.type === updatedEventType) {
      const decoded = decodeUpdatedEvent(row.data)
      if (decoded._tag !== "Some") continue
      const ownUpdate = decoded.value.inputID === id
      const promptUpdate = admitted.type === "synthetic" && admitted.promptID === decoded.value.inputID
      if (!ownUpdate && !promptUpdate) continue
      admitted =
        admitted.type === "user"
          ? User.make({
              ...admitted,
              data: { ...admitted.data, text: decoded.value.text ?? admitted.data.text },
              delivery: decoded.value.delivery ?? admitted.delivery,
            })
          : Synthetic.make({
              ...admitted,
              data: {
                ...admitted.data,
                text: ownUpdate ? (decoded.value.text ?? admitted.data.text) : admitted.data.text,
              },
              delivery: decoded.value.delivery ?? admitted.delivery,
            })
      continue
    }
    const decoded = decodeRemovedEvent(row.data)
    if (
      decoded._tag === "Some" &&
      (decoded.value.inputID === id || (admitted.type === "synthetic" && admitted.promptID === decoded.value.inputID))
    )
      return yield* Effect.die(new LifecycleConflict({ id }))
  }
  if (admitted !== undefined && message !== undefined && admitted.type === message.type) return admitted
  // A projected message without an admitted event in this aggregate (for
  // example fork-copied history) is not a retryable admission.
  if (message !== undefined || admitted !== undefined) return yield* Effect.die(new LifecycleConflict({ id }))
  return undefined
})

const admitUnlocked = Effect.fn("SessionPending.admitUnlocked")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
  },
) {
  const existing = yield* existingAdmission(db, request.sessionID, request.id)
  if (existing !== undefined) {
    return existing
  }
  return yield* events
    .publish(SessionEvent.InputAdmitted, {
      inputID: request.id,
      sessionID: request.sessionID,
      input: request.input,
    })
    .pipe(
      Effect.flatMap((event) => {
        if (event.durable === undefined)
          return Effect.die(new Error("Session input admission event is missing aggregate sequence"))
        const base = {
          admittedSeq: event.durable.seq,
          id: request.id,
          sessionID: request.sessionID,
          timeCreated: event.created,
        }
        return Effect.succeed(
          request.input.type === "user"
            ? User.make({ ...base, ...request.input })
            : Synthetic.make({ ...base, ...request.input }),
        )
      }),
      Effect.catchDefect((defect) =>
        find(db, request.id).pipe(
          Effect.flatMap((stored) =>
            stored?.type === request.input.type ? Effect.succeed(stored) : Effect.die(defect),
          ),
        ),
      ),
    )
})

const existingAdmission = Effect.fn("SessionPending.existingAdmission")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
) {
  const existing = yield* find(db, id)
  if (existing !== undefined) {
    if (existing.type === "compaction" || existing.sessionID !== sessionID)
      return yield* Effect.die(new LifecycleConflict({ id }))
    return existing
  }
  return yield* admittedFromHistory(db, sessionID, id)
})

export const admit = Effect.fn("SessionPending.admit")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  request: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID; readonly input: Message },
) {
  return yield* inboxLocks.withLock(request.sessionID)(admitUnlocked(db, events, request))
})

export const admitForeground = Effect.fn("SessionPending.admitForeground")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly resume: boolean
    readonly wake: Effect.Effect<void>
  },
) {
  return yield* admitForegroundAfter(db, events, request, Effect.void)
})

export const admitForegroundAfter = <A, E, R>(
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly resume: boolean
    readonly wake: Effect.Effect<void>
  },
  before: Effect.Effect<A, E, R>,
) =>
  inboxLocks.withLock(request.sessionID)(
    before.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const isPaused = yield* paused(db, request.sessionID)
          const existing = yield* existingAdmission(db, request.sessionID, request.id)
          if (existing !== undefined) {
            const input =
              isPaused && existing.delivery === "queue" && request.input.delivery === "steer"
                ? Message.make({ ...request.input, delivery: "queue" })
                : request.input
            if (!equivalent(existing, { sessionID: request.sessionID, input }))
              return yield* Effect.die(new LifecycleConflict({ id: request.id }))
            if (request.resume && !isPaused) yield* request.wake
            return { admitted: existing, input, resumed: false } as const
          }

          const resumePaused = request.resume && isPaused
          const input = isPaused && !resumePaused ? Message.make({ ...request.input, delivery: "queue" }) : request.input
          const admitted = resumePaused
            ? yield* events
                .publishAll([
                  {
                    definition: SessionEvent.InputAdmitted,
                    data: { inputID: request.id, sessionID: request.sessionID, input },
                  },
                  {
                    definition: SessionEvent.PendingPauseChanged,
                    data: { sessionID: request.sessionID, paused: false },
                  },
                ])
                .pipe(
                  Effect.andThen(existingAdmission(db, request.sessionID, request.id)),
                  Effect.flatMap((stored) =>
                    stored === undefined
                      ? Effect.die(new LifecycleConflict({ id: request.id }))
                      : Effect.succeed(stored),
                  ),
                )
            : yield* admitUnlocked(db, events, { ...request, input })
          if (!equivalent(admitted, { sessionID: request.sessionID, input }))
            return yield* Effect.die(new LifecycleConflict({ id: request.id }))
          if (request.resume) yield* request.wake
          return { admitted, input, resumed: resumePaused } as const
        }),
      ),
    ),
  )

export const admitForegroundPairAfter = <A, E, R>(
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly preceding: {
      readonly id: SessionMessage.ID
      readonly input: SyntheticMessage
    }
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly resume: boolean
    readonly wake: Effect.Effect<void>
  },
  before: Effect.Effect<A, E, R>,
) =>
  inboxLocks.withLock(request.sessionID)(
    before.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const isPaused = yield* paused(db, request.sessionID)
          const existingPreceding = yield* existingAdmission(db, request.sessionID, request.preceding.id)
          const existing = yield* existingAdmission(db, request.sessionID, request.id)

          if (existingPreceding !== undefined || existing !== undefined) {
            const delivery =
              isPaused && existing?.delivery === "queue" && request.input.delivery === "steer"
                ? "queue"
                : request.input.delivery
            const precedingInput = Message.make({ ...request.preceding.input, delivery, promptID: request.id })
            const input = Message.make({ ...request.input, delivery })
            if (
              existingPreceding === undefined ||
              !equivalent(existingPreceding, { sessionID: request.sessionID, input: precedingInput })
            )
              return yield* Effect.die(new LifecycleConflict({ id: request.preceding.id }))
            if (existing === undefined || !equivalent(existing, { sessionID: request.sessionID, input }))
              return yield* Effect.die(new LifecycleConflict({ id: request.id }))
            if (request.resume && !isPaused) yield* request.wake
            return {
              preceding: { admitted: existingPreceding, input: precedingInput },
              admitted: existing,
              input,
              resumed: false,
            } as const
          }

          const resumePaused = request.resume && isPaused
          const delivery = isPaused && !resumePaused ? "queue" : request.input.delivery
          const precedingInput = Message.make({ ...request.preceding.input, delivery, promptID: request.id })
          const input = Message.make({ ...request.input, delivery })
          yield* events.publishAll([
            {
              definition: SessionEvent.InputAdmitted,
              data: { inputID: request.preceding.id, sessionID: request.sessionID, input: precedingInput },
            },
            {
              definition: SessionEvent.InputAdmitted,
              data: { inputID: request.id, sessionID: request.sessionID, input },
            },
            ...(resumePaused
              ? [
                  {
                    definition: SessionEvent.PendingPauseChanged,
                    data: { sessionID: request.sessionID, paused: false },
                  } as const,
                ]
              : []),
          ])
          const admittedPreceding = yield* existingAdmission(db, request.sessionID, request.preceding.id)
          const admitted = yield* existingAdmission(db, request.sessionID, request.id)
          if (admittedPreceding === undefined || admitted === undefined)
            return yield* Effect.die(new LifecycleConflict({ id: request.id }))
          if (
            !equivalent(admittedPreceding, { sessionID: request.sessionID, input: precedingInput }) ||
            !equivalent(admitted, { sessionID: request.sessionID, input })
          )
            return yield* Effect.die(new LifecycleConflict({ id: request.id }))
          if (request.resume) yield* request.wake
          return {
            preceding: { admitted: admittedPreceding, input: precedingInput },
            admitted,
            input,
            resumed: resumePaused,
          } as const
        }),
      ),
    ),
  )

export const admitBackground = Effect.fn("SessionPending.admitBackground")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly resume: boolean
    readonly wake: Effect.Effect<void>
  },
) {
  return yield* inboxLocks.withLock(request.sessionID)(
    Effect.gen(function* () {
      const isPaused = yield* paused(db, request.sessionID)
      const existing = yield* existingAdmission(db, request.sessionID, request.id)
      if (existing !== undefined) {
        const input =
          isPaused && existing.delivery === "queue" && request.input.delivery === "steer"
            ? Message.make({ ...request.input, delivery: "queue" })
            : request.input
        if (!equivalent(existing, { sessionID: request.sessionID, input }))
          return yield* Effect.die(new LifecycleConflict({ id: request.id }))
        if (request.resume && !isPaused) yield* request.wake
        return { admitted: existing, input, paused: isPaused } as const
      }
      const input =
        isPaused && request.input.delivery === "steer"
          ? Message.make({ ...request.input, delivery: "queue" })
          : request.input
      const admitted = yield* admitUnlocked(db, events, { ...request, input })
      if (!equivalent(admitted, { sessionID: request.sessionID, input }))
        return yield* Effect.die(new LifecycleConflict({ id: request.id }))
      if (request.resume && !isPaused) yield* request.wake
      return { admitted, input, paused: isPaused } as const
    }),
  )
})

export const admitCompaction = Effect.fn("SessionPending.admitCompaction")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly wake?: Effect.Effect<void>
  },
) {
  return yield* inboxLocks.withLock(input.sessionID)(
    Effect.gen(function* () {
      const exact = yield* find(db, input.id)
      const isPaused = yield* paused(db, input.sessionID)
      if (exact) {
        if (exact.type === "compaction" && exact.sessionID === input.sessionID) {
          if (!isPaused) yield* input.wake ?? Effect.void
          return exact
        }
        return yield* Effect.die(new LifecycleConflict({ id: input.id }))
      }
      const pending = yield* compaction(db, input.sessionID)
      if (pending) {
        if (!isPaused) yield* input.wake ?? Effect.void
        return pending
      }
      const admitted = yield* events
        .publish(SessionEvent.Compaction.Admitted, {
          inputID: input.id,
          sessionID: input.sessionID,
        })
        .pipe(
          Effect.flatMap((event) => {
            if (event.durable === undefined)
              return Effect.die(new Error("Compaction admission event is missing aggregate sequence"))
            return compaction(db, input.sessionID).pipe(
              Effect.flatMap((stored) =>
                stored ? Effect.succeed(stored) : Effect.die(new LifecycleConflict({ id: input.id })),
              ),
            )
          }),
          Effect.catchDefect((defect) =>
            compaction(db, input.sessionID).pipe(
              Effect.flatMap((stored) => (stored ? Effect.succeed(stored) : Effect.die(defect))),
            ),
          ),
        )
      if (!isPaused) yield* input.wake ?? Effect.void
      return admitted
    }),
  )
})

export const projectAdmitted = Effect.fn("SessionPending.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly timeCreated: DateTime.Utc
  },
) {
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, request.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const stored = yield* db
    .insert(SessionPendingTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.input.type,
      data: request.input.type === "user" ? encodeUser(request.input.data) : encodeSynthetic(request.input.data),
      delivery: request.input.delivery,
      prompt_id: request.input.type === "synthetic" ? request.input.promptID : undefined,
      admitted_seq: request.admittedSeq,
      order_seq: request.admittedSeq,
      time_created: DateTime.toEpochMillis(request.timeCreated),
    })
    .onConflictDoNothing()
    .returning({ id: SessionPendingTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
})

export const projectCompactionAdmitted = Effect.fn("SessionPending.projectCompactionAdmitted")(function* (
  db: DatabaseService,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly timeCreated: DateTime.Utc
  },
) {
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, input.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const stored = yield* db
    .insert(SessionPendingTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      type: "compaction",
      data: {},
      admitted_seq: input.admittedSeq,
      order_seq: input.admittedSeq,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .onConflictDoNothing()
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (stored) {
    const entry = fromRow(stored)
    return entry.type === "compaction" ? entry : yield* Effect.die(new LifecycleConflict({ id: entry.id }))
  }
  const pending = yield* compaction(db, input.sessionID)
  if (pending) return pending
  return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectPromoted = Effect.fn("SessionPending.projectPromoted")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
  },
) {
  if (yield* compaction(db, input.sessionID)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const deleted = yield* db
    .delete(SessionPendingTable)
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const stored = fromRow(deleted)
  if (stored.type === "compaction") return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  return stored
})

export const projectUpdated = Effect.fn("SessionPending.projectUpdated")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly text?: string
    readonly delivery?: Delivery
  },
) {
  const current = yield* find(db, input.id)
  if (
    !current ||
    current.sessionID !== input.sessionID ||
    current.type === "compaction" ||
    (current.type === "synthetic" && current.promptID !== undefined)
  )
    return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  if (input.text === undefined && input.delivery === undefined)
    return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const updated = yield* db
    .update(SessionPendingTable)
    .set({
      data:
        input.text === undefined
          ? current.type === "user"
            ? encodeUser(current.data)
            : encodeSynthetic(current.data)
          : current.type === "user"
            ? encodeUser({ ...current.data, text: input.text })
            : encodeSynthetic({ ...current.data, text: input.text }),
      delivery: input.delivery ?? current.delivery,
    })
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .returning({ id: SessionPendingTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  if (input.delivery !== undefined)
    yield* db
      .update(SessionPendingTable)
      .set({ delivery: input.delivery })
      .where(and(eq(SessionPendingTable.session_id, input.sessionID), eq(SessionPendingTable.prompt_id, input.id)))
      .run()
      .pipe(Effect.orDie)
})

export const projectRemoved = Effect.fn("SessionPending.projectRemoved")(function* (
  db: DatabaseService,
  input: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID },
) {
  const current = yield* find(db, input.id)
  if (
    !current ||
    current.sessionID !== input.sessionID ||
    current.type === "compaction" ||
    (current.type === "synthetic" && current.promptID !== undefined)
  )
    return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const deleted = yield* db
    .delete(SessionPendingTable)
    .where(
      and(
        eq(SessionPendingTable.session_id, input.sessionID),
        or(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.prompt_id, input.id)),
      ),
    )
    .returning()
    .all()
    .pipe(Effect.orDie)
  if (!deleted.some((row) => row.id === input.id)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectReordered = Effect.fn("SessionPending.projectReordered")(function* (
  db: DatabaseService,
  input: { readonly sessionID: SessionSchema.ID; readonly ids: ReadonlyArray<SessionMessage.ID> },
) {
  const rows = yield* pendingRows(db, input.sessionID)
  if (!validOrder(rows, input.ids))
    return yield* Effect.die(new LifecycleConflict({ id: input.ids[0] ?? SessionMessage.ID.create() }))
  const mutable = rows.filter((row) => row.type !== "compaction")
  const byID = new Map(mutable.filter((row) => row.prompt_id === null).map((row) => [row.id, row]))
  const ordered = input.ids.flatMap((id) => {
    const root = byID.get(id)
    return root ? [...mutable.filter((row) => row.prompt_id === root.id), root] : []
  })
  if (ordered.length !== mutable.length)
    return yield* Effect.die(new LifecycleConflict({ id: input.ids[0] ?? SessionMessage.ID.create() }))
  yield* Effect.forEach(
    ordered,
    (row, index) =>
      db
        .update(SessionPendingTable)
        .set({ order_seq: mutable[index]!.order_seq })
        .where(and(eq(SessionPendingTable.id, row.id), eq(SessionPendingTable.session_id, input.sessionID)))
        .run()
        .pipe(Effect.orDie),
    { discard: true },
  )
})

export const settleCompaction = Effect.fn("SessionPending.settleCompaction")(function* (
  db: DatabaseService,
  input: { readonly sessionID: SessionSchema.ID },
) {
  const deleted = yield* db
    .delete(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, input.sessionID), eq(SessionPendingTable.type, "compaction")))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (deleted) {
    const stored = fromRow(deleted)
    return stored.type === "compaction" ? stored : yield* Effect.die(new LifecycleConflict({ id: stored.id }))
  }
  return undefined
})

const pendingRows = Effect.fn("SessionPending.rows")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select()
    .from(SessionPendingTable)
    .where(eq(SessionPendingTable.session_id, sessionID))
    .orderBy(asc(SessionPendingTable.order_seq), asc(SessionPendingTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
})

export const list = Effect.fn("SessionPending.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const rows = yield* pendingRows(db, sessionID)
  return rows.filter((row) => row.prompt_id === null).map(fromRow)
})

export const paused = Effect.fn("SessionPending.paused")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* db
    .select({ paused: SessionTable.pending_paused })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row?.paused ?? false
})

const snapshotUnlocked = Effect.fn("SessionPending.snapshotUnlocked")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return Snapshot.make({ paused: yield* paused(db, sessionID), items: yield* list(db, sessionID) })
})

export const snapshot = Effect.fn("SessionPending.snapshot")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return yield* inboxLocks.withLock(sessionID)(snapshotUnlocked(db, sessionID))
})

export const wakeIfUnpaused = Effect.fn("SessionPending.wakeIfUnpaused")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  wake: Effect.Effect<void>,
) {
  return yield* inboxLocks.withLock(sessionID)(
    paused(db, sessionID).pipe(Effect.flatMap((isPaused) => (isPaused ? Effect.void : wake))),
  )
})

export const pauseWhile = <A, E, R>(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  effect: Effect.Effect<A, E, R>,
) =>
  inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      const exists = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!exists) {
        yield* effect
        return Snapshot.make({ paused: false, items: [] })
      }
      yield* events.publish(SessionEvent.PendingPauseChanged, { sessionID, paused: true })
      yield* effect
      return yield* snapshotUnlocked(db, sessionID)
    }),
  )

export const resume = Effect.fn("SessionPending.resume")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  wake: Effect.Effect<void>,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* paused(db, sessionID))
        yield* events.publish(SessionEvent.PendingPauseChanged, { sessionID, paused: false })
      yield* wake
      return yield* snapshotUnlocked(db, sessionID)
    }),
  )
})

export const resumeAfter = <A, E, R, WakeA, WakeE, WakeR>(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  before: Effect.Effect<A, E, R>,
  wake: (wasPaused: boolean) => Effect.Effect<WakeA, WakeE, WakeR>,
) =>
  Effect.uninterruptible(
    inboxLocks.withLock(sessionID)(
      Effect.gen(function* () {
        yield* before
        const wasPaused = yield* paused(db, sessionID)
        if (wasPaused) yield* events.publish(SessionEvent.PendingPauseChanged, { sessionID, paused: false })
        const wakeResult = yield* wake(wasPaused)
        const current = yield* snapshotUnlocked(db, sessionID)
        return [current, wakeResult] as const
      }),
    ),
  )

export const withLifecycleLock = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
  inboxLocks.withLock(sessionID)(effect)

const validOrder = (
  rows: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
  ids: ReadonlyArray<SessionMessage.ID>,
) => {
  const mutable = rows.filter((row) => row.type !== "compaction" && row.prompt_id === null)
  const contexts = rows.filter((row) => row.prompt_id !== null)
  const byID = new Map(mutable.map((row) => [row.id, row]))
  return (
    contexts.every(
      (context) =>
        context.type === "synthetic" &&
        mutable.some(
          (root) => root.id === context.prompt_id && root.type === "user" && root.delivery === context.delivery,
        ),
    ) &&
    new Set(ids).size === ids.length &&
    mutable.length === ids.length &&
    ids.every((id, index) => byID.get(id)?.delivery === mutable[index]?.delivery)
  )
}

export const update = Effect.fn("SessionPending.update")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly text?: string
    readonly delivery?: Delivery
  },
) {
  return yield* inboxLocks.withLock(input.sessionID)(
    Effect.gen(function* () {
      const current = yield* find(db, input.id)
      if (
        !current ||
        current.sessionID !== input.sessionID ||
        current.type === "compaction" ||
        (current.type === "synthetic" && current.promptID !== undefined)
      )
        return yield* new PendingNotFound(input)
      const text = input.text !== undefined && input.text !== current.data.text ? input.text : undefined
      const requestedDelivery =
        input.delivery === "steer" && (yield* paused(db, input.sessionID)) ? "queue" : input.delivery
      const delivery =
        requestedDelivery !== undefined && requestedDelivery !== current.delivery ? requestedDelivery : undefined
      if (text === undefined && delivery === undefined) return yield* snapshotUnlocked(db, input.sessionID)
      yield* events
        .publish(SessionEvent.InputUpdated, {
          sessionID: input.sessionID,
          inputID: input.id,
          text,
          delivery,
        })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict ? new PendingNotFound(input) : Effect.die(defect),
          ),
        )
      return yield* snapshotUnlocked(db, input.sessionID)
    }),
  )
})

export const remove = Effect.fn("SessionPending.remove")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID },
) {
  return yield* inboxLocks.withLock(input.sessionID)(
    Effect.gen(function* () {
      const current = yield* find(db, input.id)
      if (
        !current ||
        current.sessionID !== input.sessionID ||
        current.type === "compaction" ||
        (current.type === "synthetic" && current.promptID !== undefined)
      )
        return yield* new PendingNotFound(input)
      yield* events
        .publish(SessionEvent.InputRemoved, { sessionID: input.sessionID, inputID: input.id })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict ? new PendingNotFound(input) : Effect.die(defect),
          ),
        )
      return yield* snapshotUnlocked(db, input.sessionID)
    }),
  )
})

export const reorder = Effect.fn("SessionPending.reorder")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: { readonly sessionID: SessionSchema.ID; readonly ids: ReadonlyArray<SessionMessage.ID> },
) {
  return yield* inboxLocks.withLock(input.sessionID)(
    Effect.gen(function* () {
      const rows = yield* pendingRows(db, input.sessionID)
      if (!validOrder(rows, input.ids)) return yield* new PendingOrderConflict({ sessionID: input.sessionID })
      const current = rows
        .filter((row) => row.type !== "compaction" && row.prompt_id === null)
        .map((row) => SessionMessage.ID.make(row.id))
      if (current.every((id, index) => id === input.ids[index])) return yield* snapshotUnlocked(db, input.sessionID)
      yield* events
        .publish(SessionEvent.InputReordered, { sessionID: input.sessionID, inputIDs: [...input.ids] })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? new PendingOrderConflict({ sessionID: input.sessionID })
              : Effect.die(defect),
          ),
        )
      return yield* snapshotUnlocked(db, input.sessionID)
    }),
  )
})

export const has = Effect.fn("SessionPending.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  if (yield* compaction(db, sessionID)) return false
  const row = yield* db
    .select({ id: SessionPendingTable.id })
    .from(SessionPendingTable)
    .where(
      and(
        eq(SessionPendingTable.session_id, sessionID),
        eq(SessionPendingTable.delivery, delivery),
        isNull(SessionPendingTable.prompt_id),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export const equivalent = (
  input: User | Synthetic,
  expected: { readonly sessionID: SessionSchema.ID; readonly input: Message },
) => {
  if (
    input.type !== expected.input.type ||
    input.delivery !== expected.input.delivery ||
    input.sessionID !== expected.sessionID
  )
    return false
  if (input.type === "user" && expected.input.type === "user")
    return JSON.stringify(encodeUser(input.data)) === JSON.stringify(encodeUser(expected.input.data))
  if (input.type === "synthetic" && expected.input.type === "synthetic")
    return (
      input.promptID === expected.input.promptID &&
      JSON.stringify(encodeSynthetic(input.data)) === JSON.stringify(encodeSynthetic(expected.input.data))
    )
  return false
}

const requestedSelection = (entries: ReadonlyArray<Info>) => {
  const selections = new Map(
    entries.flatMap((entry) => {
      if (entry.type !== "user" || !entry.data.selection) return []
      return [[JSON.stringify(encodeSelection(entry.data.selection)), entry.data.selection] as const]
    }),
  )
  // Co-promoted steers share one continuation. Apply a requested selection only
  // when every explicit request agrees; conflicting requests preserve the active run.
  return selections.size === 1 ? selections.values().next().value : undefined
}

const publish = <E = never, R = never>(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
  before?: (selection: Selection | undefined) => Effect.Effect<void, E, R>,
): Effect.Effect<number, E, R> =>
  Effect.gen(function* () {
    const entries = rows.map(fromRow)
    const conflict = entries.find((entry) => entry.type === "compaction")
    if (conflict) return yield* Effect.die(new LifecycleConflict({ id: conflict.id }))
    const selection = requestedSelection(entries)
    if (before) yield* before(selection)
    yield* events
      .publishAll([
        ...(selection?.agent
          ? [
              {
                definition: SessionEvent.AgentSelected,
                data: { sessionID, agent: selection.agent },
              },
            ]
          : []),
        ...(selection?.model
          ? [
              {
                definition: SessionEvent.ModelSelected,
                data: { sessionID, model: selection.model },
              },
            ]
          : []),
        ...entries.map((entry) => ({
          definition: SessionEvent.InputPromoted,
          data: { sessionID, inputID: entry.id },
        })),
      ])
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? Effect.forEach(
                entries,
                (entry) =>
                  admittedFromHistory(db, sessionID, entry.id).pipe(
                    Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                  ),
                { discard: true },
              )
            : Effect.die(defect),
        ),
      )
    return rows.length
  })

const expandRoots = Effect.fn("SessionPending.expandRoots")(function* (
  rows: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
  roots: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
) {
  return yield* Effect.forEach(roots, (root) => {
    const contexts = rows.filter((row) => row.prompt_id === root.id)
    if (
      contexts.some(
        (context) => root.type !== "user" || context.type !== "synthetic" || context.delivery !== root.delivery,
      )
    )
      return Effect.die(new LifecycleConflict({ id: root.id }))
    return Effect.succeed([...contexts.toSorted((left, right) => left.admitted_seq - right.admitted_seq), root])
  }).pipe(Effect.map((groups) => groups.flat()))
})

export const promoteSteers = Effect.fn("SessionPending.promoteSteers")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* paused(db, sessionID)) return 0
      if (yield* compaction(db, sessionID)) return 0
      const rows = yield* pendingRows(db, sessionID)
      const roots = rows.filter((row) => row.delivery === "steer" && row.prompt_id === null)
      return yield* publish(db, events, sessionID, yield* expandRoots(rows, roots))
    }),
  )
})

/**
 * Claims the pending input for one runner boundary under a single inbox lock.
 * Steers take priority over a queued turn that has not been claimed yet.
 */
export const promoteForTurn = <E = never, R = never>(
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
  before?: (selection: Selection | undefined) => Effect.Effect<void, E, R>,
): Effect.Effect<number, E, R> =>
  inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* paused(db, sessionID)) return 0
      if (yield* compaction(db, sessionID)) return 0
      const rows = yield* pendingRows(db, sessionID)
      const steers = rows.filter((row) => row.delivery === "steer" && row.prompt_id === null)
      if (steers.length > 0)
        return yield* publish(db, events, sessionID, yield* expandRoots(rows, steers), before)
      if (delivery === "steer") return 0

      const queued = rows.find((row) => row.delivery === "queue" && row.prompt_id === null)
      return queued === undefined
        ? 0
        : yield* publish(db, events, sessionID, yield* expandRoots(rows, [queued]), before)
    }),
  )

export const promoteNextQueued = Effect.fn("SessionPending.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* paused(db, sessionID)) return false
      if (yield* compaction(db, sessionID)) return false
      const rows = yield* pendingRows(db, sessionID)
      const root = rows.find((row) => row.delivery === "queue" && row.prompt_id === null)
      return root === undefined
        ? false
        : yield* publish(db, events, sessionID, yield* expandRoots(rows, [root])).pipe(Effect.as(true))
    }),
  )
})
