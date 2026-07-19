export * as SessionPending from "./pending"

import { and, asc, eq, inArray } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import {
  Compaction,
  Delivery,
  Info,
  Message,
  Synthetic,
  SyntheticData,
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
import { SessionMessageTable, SessionPendingTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export { Compaction, Delivery, Info, Message, Synthetic, SyntheticData, Update, User, UserData }

const decodeUser = Schema.decodeUnknownSync(UserData)
const encodeUser = Schema.encodeSync(UserData)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticData)
const encodeSynthetic = Schema.encodeSync(SyntheticData)
const decodeAdmittedEvent = Schema.decodeUnknownOption(SessionEvent.InputAdmitted.data)
const decodeUpdatedEvent = Schema.decodeUnknownOption(SessionEvent.InputUpdated.data)
const decodeRemovedEvent = Schema.decodeUnknownOption(SessionEvent.InputRemoved.data)
const admittedEventType = Event.versionedType(
  SessionEvent.InputAdmitted.type,
  SessionEvent.InputAdmitted.durable.version,
)
const updatedEventType = Event.versionedType(SessionEvent.InputUpdated.type, SessionEvent.InputUpdated.durable.version)
const removedEventType = Event.versionedType(SessionEvent.InputRemoved.type, SessionEvent.InputRemoved.durable.version)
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
        inArray(EventTable.type, [admittedEventType, updatedEventType, removedEventType]),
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
    if (row.type === updatedEventType) {
      const decoded = decodeUpdatedEvent(row.data)
      if (decoded._tag !== "Some" || decoded.value.inputID !== id || admitted === undefined) continue
      admitted =
        admitted.type === "user"
          ? User.make({
              ...admitted,
              data: { ...admitted.data, text: decoded.value.text ?? admitted.data.text },
              delivery: decoded.value.delivery ?? admitted.delivery,
            })
          : Synthetic.make({
              ...admitted,
              data: { ...admitted.data, text: decoded.value.text ?? admitted.data.text },
              delivery: decoded.value.delivery ?? admitted.delivery,
            })
      continue
    }
    const decoded = decodeRemovedEvent(row.data)
    if (decoded._tag === "Some" && decoded.value.inputID === id) return yield* Effect.die(new LifecycleConflict({ id }))
  }
  if (admitted !== undefined && message !== undefined && admitted.type === message.type) return admitted
  // A projected message without an admitted event in this aggregate (for
  // example fork-copied history) is not a retryable admission.
  if (message !== undefined || admitted !== undefined) return yield* Effect.die(new LifecycleConflict({ id }))
  return undefined
})

export const admit = Effect.fn("SessionPending.admit")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
  },
) {
  return yield* inboxLocks.withLock(request.sessionID)(
    Effect.gen(function* () {
      const existing = yield* find(db, request.id)
      if (existing !== undefined) {
        if (existing.type === "compaction") return yield* Effect.die(new LifecycleConflict({ id: request.id }))
        return existing
      }
      const admitted = yield* admittedFromHistory(db, request.sessionID, request.id)
      if (admitted !== undefined) return admitted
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
    }),
  )
})

export const admitCompaction = Effect.fn("SessionPending.admitCompaction")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID },
) {
  return yield* inboxLocks.withLock(input.sessionID)(
    Effect.gen(function* () {
      const exact = yield* find(db, input.id)
      if (exact) {
        if (exact.type === "compaction" && exact.sessionID === input.sessionID) return exact
        return yield* Effect.die(new LifecycleConflict({ id: input.id }))
      }
      const pending = yield* compaction(db, input.sessionID)
      if (pending) return pending
      return yield* events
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
  if (!current || current.sessionID !== input.sessionID || current.type === "compaction")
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
})

export const projectRemoved = Effect.fn("SessionPending.projectRemoved")(function* (
  db: DatabaseService,
  input: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID },
) {
  const deleted = yield* db
    .delete(SessionPendingTable)
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted || deleted.type === "compaction") return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectReordered = Effect.fn("SessionPending.projectReordered")(function* (
  db: DatabaseService,
  input: { readonly sessionID: SessionSchema.ID; readonly ids: ReadonlyArray<SessionMessage.ID> },
) {
  const rows = yield* pendingRows(db, input.sessionID)
  if (!validOrder(rows, input.ids))
    return yield* Effect.die(new LifecycleConflict({ id: input.ids[0] ?? SessionMessage.ID.create() }))
  const mutable = rows.filter((row) => row.type !== "compaction")
  yield* Effect.forEach(
    input.ids,
    (id, index) =>
      db
        .update(SessionPendingTable)
        .set({ order_seq: mutable[index]!.order_seq })
        .where(and(eq(SessionPendingTable.id, id), eq(SessionPendingTable.session_id, input.sessionID)))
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
  return rows.map(fromRow)
})

const validOrder = (
  rows: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
  ids: ReadonlyArray<SessionMessage.ID>,
) => {
  const mutable = rows.filter((row) => row.type !== "compaction")
  const byID = new Map(mutable.map((row) => [row.id, row]))
  return (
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
      if (!current || current.sessionID !== input.sessionID || current.type === "compaction")
        return yield* new PendingNotFound(input)
      const text = input.text !== undefined && input.text !== current.data.text ? input.text : undefined
      const delivery = input.delivery !== undefined && input.delivery !== current.delivery ? input.delivery : undefined
      if (text === undefined && delivery === undefined) return yield* list(db, input.sessionID)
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
      return yield* list(db, input.sessionID)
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
      if (!current || current.sessionID !== input.sessionID || current.type === "compaction")
        return yield* new PendingNotFound(input)
      yield* events
        .publish(SessionEvent.InputRemoved, { sessionID: input.sessionID, inputID: input.id })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict ? new PendingNotFound(input) : Effect.die(defect),
          ),
        )
      return yield* list(db, input.sessionID)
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
      const current = rows.filter((row) => row.type !== "compaction").map((row) => SessionMessage.ID.make(row.id))
      if (current.every((id, index) => id === input.ids[index])) return yield* list(db, input.sessionID)
      yield* events
        .publish(SessionEvent.InputReordered, { sessionID: input.sessionID, inputIDs: [...input.ids] })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? new PendingOrderConflict({ sessionID: input.sessionID })
              : Effect.die(defect),
          ),
        )
      return yield* list(db, input.sessionID)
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
    .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, delivery)))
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
    return JSON.stringify(encodeSynthetic(input.data)) === JSON.stringify(encodeSynthetic(expected.input.data))
  return false
}

const publish = Effect.fn("SessionPending.publish")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<typeof SessionPendingTable.$inferSelect>,
) {
  yield* Effect.forEach(
    rows,
    (row) => {
      const entry = fromRow(row)
      if (entry.type === "compaction") return Effect.die(new LifecycleConflict({ id: entry.id }))
      return events
        .publish(SessionEvent.InputPromoted, {
          sessionID,
          inputID: entry.id,
        })
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? admittedFromHistory(db, sessionID, entry.id).pipe(
                  Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                )
              : Effect.die(defect),
          ),
        )
    },
    { discard: true },
  )
  return rows.length
})

export const promoteSteers = Effect.fn("SessionPending.promoteSteers")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* compaction(db, sessionID)) return 0
      const rows = yield* db
        .select()
        .from(SessionPendingTable)
        .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "steer")))
        .orderBy(asc(SessionPendingTable.order_seq), asc(SessionPendingTable.admitted_seq))
        .all()
        .pipe(Effect.orDie)
      return yield* publish(db, events, sessionID, rows)
    }),
  )
})

/**
 * Claims the pending input for one runner boundary under a single inbox lock.
 * Steers take priority over a queued turn that has not been claimed yet.
 */
export const promoteForTurn = Effect.fn("SessionPending.promoteForTurn")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* compaction(db, sessionID)) return 0
      const steers = yield* db
        .select()
        .from(SessionPendingTable)
        .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "steer")))
        .orderBy(asc(SessionPendingTable.order_seq), asc(SessionPendingTable.admitted_seq))
        .all()
        .pipe(Effect.orDie)
      if (steers.length > 0) return yield* publish(db, events, sessionID, steers)
      if (delivery === "steer") return 0

      const queued = yield* db
        .select()
        .from(SessionPendingTable)
        .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "queue")))
        .orderBy(asc(SessionPendingTable.order_seq), asc(SessionPendingTable.admitted_seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      return queued === undefined ? 0 : yield* publish(db, events, sessionID, [queued])
    }),
  )
})

export const promoteNextQueued = Effect.fn("SessionPending.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  return yield* inboxLocks.withLock(sessionID)(
    Effect.gen(function* () {
      if (yield* compaction(db, sessionID)) return false
      const row = yield* db
        .select()
        .from(SessionPendingTable)
        .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "queue")))
        .orderBy(asc(SessionPendingTable.order_seq), asc(SessionPendingTable.admitted_seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      return row === undefined ? false : yield* publish(db, events, sessionID, [row]).pipe(Effect.as(true))
    }),
  )
})
