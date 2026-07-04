export * as SessionInput from "./input"

import { and, asc, eq, isNull, lte } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Admitted, Delivery } from "@opencode-ai/schema/session-input"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionInputTable, SessionMessageTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export { Admitted, Delivery }

const decodePrompt = Schema.decodeUnknownSync(Prompt)
const encodePrompt = Schema.encodeSync(Prompt)

const fromRow = (row: typeof SessionInputTable.$inferSelect): Admitted =>
  Admitted.make({
    admittedSeq: row.admitted_seq,
    revisionSeq: row.revision_seq,
    id: SessionMessage.ID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    prompt: decodePrompt(row.prompt),
    delivery: row.delivery,
    timeCreated: DateTime.makeUnsafe(row.time_created),
    ...(row.promoted_seq === null ? {} : { promotedSeq: row.promoted_seq }),
  })

export const find = Effect.fn("SessionInput.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(and(eq(SessionInputTable.id, id), isNull(SessionInputTable.discarded_seq)))
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

export const pending = Effect.fn("SessionInput.pending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.discarded_seq),
      ),
    )
    .orderBy(asc(SessionInputTable.order_seq), asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

export class PendingNotFound extends Schema.TaggedErrorClass<PendingNotFound>()("SessionInput.PendingNotFound", {
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
}) {}

export class PendingOrderConflict extends Schema.TaggedErrorClass<PendingOrderConflict>()(
  "SessionInput.PendingOrderConflict",
  {
    sessionID: SessionSchema.ID,
  },
) {}

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()("SessionInput.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

const pendingWhere = (sessionID: SessionSchema.ID, id?: SessionMessage.ID) =>
  and(
    eq(SessionInputTable.session_id, sessionID),
    ...(id === undefined ? [] : [eq(SessionInputTable.id, id)]),
    isNull(SessionInputTable.promoted_seq),
    isNull(SessionInputTable.discarded_seq),
  )

const pendingRows = Effect.fn("SessionInput.pendingRows")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return yield* db
    .select()
    .from(SessionInputTable)
    .where(pendingWhere(sessionID))
    .orderBy(asc(SessionInputTable.order_seq), asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
})

const pendingRow = Effect.fn("SessionInput.pendingRow")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
) {
  return yield* db.select().from(SessionInputTable).where(pendingWhere(sessionID, id)).get().pipe(Effect.orDie)
})

export const admit = Effect.fn("SessionInput.admit")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) {
  const existing = yield* find(db, input.id)
  if (existing !== undefined) return existing
  const timestamp = yield* DateTime.now
  return yield* events
    .publish(SessionEvent.PromptAdmitted, {
      messageID: input.id,
      sessionID: input.sessionID,
      timestamp,
      prompt: input.prompt,
      delivery: input.delivery,
    })
    .pipe(
      Effect.flatMap((event) =>
        event.durable === undefined
          ? Effect.die("Prompt admission event is missing aggregate sequence")
          : Effect.succeed(
              Admitted.make({
                admittedSeq: event.durable.seq,
                revisionSeq: event.durable.seq,
                id: input.id,
                sessionID: input.sessionID,
                prompt: decodePrompt(encodePrompt(input.prompt)),
                delivery: input.delivery,
                timeCreated: timestamp,
              }),
            ),
      ),
      Effect.catchDefect((defect) =>
        find(db, input.id).pipe(Effect.flatMap((stored) => (stored ? Effect.succeed(stored) : Effect.die(defect)))),
      ),
    )
})

export const projectAdmitted = Effect.fn("SessionInput.projectAdmitted")(function* (
  db: DatabaseService,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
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
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      admitted_seq: input.admittedSeq,
      revision_seq: input.admittedSeq,
      order_seq: input.admittedSeq,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .onConflictDoNothing()
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectPrompted = Effect.fn("SessionInput.projectPrompted")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
    readonly promotedSeq: number
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({ promoted_seq: input.promotedSeq })
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.discarded_seq),
      ),
    )
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (updated) {
    const stored = fromRow(updated)
    if (!matchesProjection(stored, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  const stored = yield* find(db, input.id)
  if (stored) {
    if (!matchesProjection(stored, input) || stored.promotedSeq !== input.promotedSeq)
      return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  yield* db
    .insert(SessionInputTable)
    .values({
      id: input.id,
      session_id: input.sessionID,
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      admitted_seq: input.promotedSeq,
      revision_seq: input.promotedSeq,
      order_seq: input.promotedSeq,
      promoted_seq: input.promotedSeq,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .run()
    .pipe(Effect.orDie)
})

export const hasPending = Effect.fn("SessionInput.hasPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select({ id: SessionInputTable.id })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.discarded_seq),
        eq(SessionInputTable.delivery, delivery),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export const equivalent = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) => input.delivery === expected.delivery && matchesPrompt(input, expected)

const matchesPrompt = (input: Admitted, expected: { readonly sessionID: SessionSchema.ID; readonly prompt: Prompt }) =>
  input.sessionID === expected.sessionID &&
  JSON.stringify(encodePrompt(input.prompt)) === JSON.stringify(encodePrompt(expected.prompt))

const matchesProjection = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) =>
  equivalent(input, expected) &&
  DateTime.toEpochMillis(input.timeCreated) === DateTime.toEpochMillis(expected.timeCreated)

const publish = Effect.fn("SessionInput.publish")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<typeof SessionInputTable.$inferSelect>,
) {
  for (const row of rows) {
    const id = SessionMessage.ID.make(row.id)
    yield* events
      .publish(SessionEvent.Prompted, {
        sessionID,
        timestamp: DateTime.makeUnsafe(row.time_created),
        messageID: id,
        prompt: decodePrompt(row.prompt),
        delivery: row.delivery,
      })
      .pipe(
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? find(db, id).pipe(
                Effect.flatMap((stored) => (stored?.promotedSeq === undefined ? Effect.die(defect) : Effect.void)),
              )
            : Effect.die(defect),
        ),
      )
  }
  return rows.length
})

export const update = Effect.fn("SessionInput.update")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt?: Prompt
    readonly delivery?: Delivery
  },
) {
  const current = yield* pendingRow(db, input.sessionID, input.id)
  if (!current) return yield* new PendingNotFound({ sessionID: input.sessionID, id: input.id })
  const prompt = input.prompt ?? decodePrompt(current.prompt)
  const delivery = input.delivery ?? current.delivery
  if (
    delivery === current.delivery &&
    JSON.stringify(encodePrompt(prompt)) === JSON.stringify(current.prompt)
  )
    return yield* pending(db, input.sessionID)
  yield* events.publish(SessionEvent.PromptUpdated, {
    sessionID: input.sessionID,
    messageID: input.id,
    timestamp: yield* DateTime.now,
    prompt,
    delivery,
  })
  return yield* pending(db, input.sessionID)
})

export const discard = Effect.fn("SessionInput.discard")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
  },
) {
  if (!(yield* pendingRow(db, input.sessionID, input.id)))
    return yield* new PendingNotFound({ sessionID: input.sessionID, id: input.id })
  yield* events.publish(SessionEvent.PromptDiscarded, {
    sessionID: input.sessionID,
    messageID: input.id,
    timestamp: yield* DateTime.now,
  })
  return yield* pending(db, input.sessionID)
})

export const reorder = Effect.fn("SessionInput.reorder")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly ids: ReadonlyArray<SessionMessage.ID>
  },
) {
  const rows = yield* pendingRows(db, input.sessionID)
  const currentIDs = rows.map((row) => SessionMessage.ID.make(row.id))
  const current = new Set(currentIDs)
  if (current.size !== input.ids.length || input.ids.some((id) => !current.has(id)))
    return yield* new PendingOrderConflict({ sessionID: input.sessionID })
  if (currentIDs.every((id, index) => id === input.ids[index])) return yield* pending(db, input.sessionID)
  yield* events.publish(SessionEvent.PromptReordered, {
    sessionID: input.sessionID,
    messageIDs: [...input.ids],
    timestamp: yield* DateTime.now,
  })
  return yield* pending(db, input.sessionID)
})

export const projectUpdated = Effect.fn("SessionInput.projectUpdated")(function* (
  db: DatabaseService,
  input: {
    readonly revisionSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({
      prompt: encodePrompt(input.prompt),
      delivery: input.delivery,
      revision_seq: input.revisionSeq,
    })
    .where(pendingWhere(input.sessionID, input.id))
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectDiscarded = Effect.fn("SessionInput.projectDiscarded")(function* (
  db: DatabaseService,
  input: {
    readonly discardedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({ discarded_seq: input.discardedSeq })
    .where(pendingWhere(input.sessionID, input.id))
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectReordered = Effect.fn("SessionInput.projectReordered")(function* (
  db: DatabaseService,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly ids: ReadonlyArray<SessionMessage.ID>
  },
) {
  const rows = yield* pendingRows(db, input.sessionID)
  const current = new Set(rows.map((row) => SessionMessage.ID.make(row.id)))
  if (current.size !== input.ids.length || input.ids.some((id) => !current.has(id)))
    return yield* Effect.die(new LifecycleConflict({ id: input.ids[0] ?? SessionMessage.ID.create() }))
  for (const [index, id] of input.ids.entries()) {
    const updated = yield* db
      .update(SessionInputTable)
      .set({ order_seq: index })
      .where(pendingWhere(input.sessionID, id))
      .returning({ id: SessionInputTable.id })
      .get()
      .pipe(Effect.orDie)
    if (!updated) return yield* Effect.die(new LifecycleConflict({ id }))
  }
})

export const promoteSteers = Effect.fn("SessionInput.promoteSteers")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  cutoff: number,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.discarded_seq),
        eq(SessionInputTable.delivery, "steer"),
        lte(SessionInputTable.revision_seq, cutoff),
      ),
    )
    .orderBy(asc(SessionInputTable.order_seq), asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  return yield* publish(db, events, sessionID, rows)
})

export const promoteNextQueued = Effect.fn("SessionInput.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        isNull(SessionInputTable.discarded_seq),
        eq(SessionInputTable.delivery, "queue"),
      ),
    )
    .orderBy(asc(SessionInputTable.order_seq), asc(SessionInputTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? false : yield* publish(db, events, sessionID, [row]).pipe(Effect.as(true))
})
