export * as SessionPending from "./pending"

import { and, asc, eq, inArray, or, sql } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import {
  Compaction,
  Delivery,
  Edit,
  Info,
  Message,
  Reorder,
  Selection,
  State,
  Synthetic,
  SyntheticData,
  User,
  UserData,
} from "@opencode-ai/schema/session-pending"
import type { Database } from "../database/database"
import { Bus } from "../bus"
import { KeyedMutex } from "../effect/keyed-mutex"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import { SessionMessageTable, SessionPendingTable, SessionTable } from "./sql"

type DatabaseService = Database.Interface["db"]
type PendingRow = typeof SessionPendingTable.$inferSelect
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

export { Compaction, Delivery, Edit, Info, Message, Reorder, Selection, State, Synthetic, SyntheticData, User, UserData }

/** "steer" consumes steers only; "input" may consume one queued item after all steers. */
export type Promotable = "input" | "steer"

export interface Promotion {
  readonly count: number
  readonly pauseSeq?: number
}

const decodeUser = Schema.decodeUnknownSync(UserData)
const encodeUser = Schema.encodeSync(UserData)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticData)
const encodeSynthetic = Schema.encodeSync(SyntheticData)
const decodeMessage = Schema.decodeUnknownSync(SessionMessage.Info)
const inboxLocks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()(
  "SessionPending.LifecycleConflict",
  {
    id: SessionMessage.ID,
  },
) {}

const fromRow = (row: PendingRow): Info => {
  const base = {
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

export const withLock = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
  inboxLocks.withLock(sessionID)(effect)

export const pauseToken = Effect.fn("SessionPending.pauseToken")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({ pauseSeq: SessionTable.pause_seq })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return row?.pauseSeq ?? undefined
})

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

const promotedFromMessage = Effect.fn("SessionPending.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* Effect.die(new LifecycleConflict({ id }))
  const message = decodeMessage({ ...row.data, id: row.id, type: row.type })
  const base = { id, sessionID, timeCreated: message.time.created, delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      data: decodeUser(message),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      data: decodeSynthetic(message),
    })
  return yield* Effect.die(new LifecycleConflict({ id }))
})

export const admit = Effect.fn("SessionPending.admit")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly input: Message
    readonly foreground?: boolean
  },
) {
  return yield* withLock(
    request.sessionID,
    Effect.gen(function* () {
      const existing = yield* find(db, request.id)
      if (existing !== undefined) {
        if (existing.type === "compaction") return yield* Effect.die(new LifecycleConflict({ id: request.id }))
        return existing
      }
      const promoted = yield* promotedFromMessage(db, request.sessionID, request.id, request.input.delivery)
      if (promoted !== undefined) return promoted
      const foregroundPauseSeq = request.foreground ? yield* pauseToken(db, request.sessionID) : undefined
      return yield* bus
        .publish(SessionEvent.InputAdmitted, {
          inputID: request.id,
          sessionID: request.sessionID,
          input: request.input,
          foregroundPauseSeq,
        })
        .pipe(
          Effect.flatMap((event) => {
            const base = {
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
  bus: Bus.Interface,
  input: { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID },
) {
  return yield* withLock(
    input.sessionID,
    Effect.gen(function* () {
      const exact = yield* find(db, input.id)
      if (exact) {
        if (exact.type === "compaction" && exact.sessionID === input.sessionID) return exact
        return yield* Effect.die(new LifecycleConflict({ id: input.id }))
      }
      const pending = yield* compaction(db, input.sessionID)
      if (pending) return pending
      return yield* bus
        .publish(SessionEvent.Compaction.Admitted, {
          inputID: input.id,
          sessionID: input.sessionID,
        })
        .pipe(
          Effect.flatMap(() =>
            compaction(db, input.sessionID).pipe(
              Effect.flatMap((stored) =>
                stored ? Effect.succeed(stored) : Effect.die(new LifecycleConflict({ id: input.id })),
              ),
            ),
          ),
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
    readonly foregroundPauseSeq?: number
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
      delivery_seq: request.admittedSeq,
      foreground_pause_seq: request.foregroundPauseSeq,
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
      delivery_seq: input.admittedSeq,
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

/** Consumes one pending row inside the promotion event transaction. */
export const projectPromoted = Effect.fn("SessionPending.projectPromoted")(function* (
  db: DatabaseService,
  input: PendingRef,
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

export const projectCancelled = Effect.fn("SessionPending.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionPendingTable)
    .where(
      and(
        eq(SessionPendingTable.id, input.id),
        eq(SessionPendingTable.session_id, input.sessionID),
        or(eq(SessionPendingTable.delivery, "queue"), eq(SessionPendingTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionPendingTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectEdited = Effect.fn("SessionPending.projectEdited")(function* (
  db: DatabaseService,
  input: PendingRef & Edit,
) {
  const row = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const item = fromRow(row)
  if (item.type === "compaction") return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* db
    .update(SessionPendingTable)
    .set({
      data:
        item.type === "user"
          ? encodeUser({ ...item.data, text: input.text })
          : encodeSynthetic({ ...item.data, text: input.text }),
    })
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .run()
    .pipe(Effect.orDie)
})

export const projectReordered = Effect.fn("SessionPending.projectReordered")(function* (
  db: DatabaseService,
  input: PendingRef & Reorder,
) {
  const target = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.id, input.id), eq(SessionPendingTable.session_id, input.sessionID)))
    .get()
    .pipe(Effect.orDie)
  if (!target?.delivery) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  if (input.beforeInputID === input.id) return

  const anchor = input.beforeInputID
    ? yield* db
        .select()
        .from(SessionPendingTable)
        .where(eq(SessionPendingTable.id, input.beforeInputID))
        .get()
        .pipe(Effect.orDie)
    : undefined
  if (
    input.beforeInputID &&
    (!anchor || anchor.session_id !== input.sessionID || anchor.delivery !== target.delivery)
  )
    return yield* Effect.die(new LifecycleConflict({ id: input.id }))

  const lane = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, input.sessionID), eq(SessionPendingTable.delivery, target.delivery)))
    .orderBy(asc(SessionPendingTable.delivery_seq), asc(SessionPendingTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  const remaining = lane.filter((row) => row.id !== input.id)
  const index = input.beforeInputID ? remaining.findIndex((row) => row.id === input.beforeInputID) : remaining.length
  if (index < 0) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const ordered = [...remaining.slice(0, index), target, ...remaining.slice(index)]
  yield* Effect.forEach(
    ordered,
    (row, deliverySeq) =>
      db
        .update(SessionPendingTable)
        .set({ delivery_seq: deliverySeq })
        .where(eq(SessionPendingTable.id, row.id))
        .run()
        .pipe(Effect.orDie),
    { discard: true },
  )
})

const projectDelivery = Effect.fn("SessionPending.projectDelivery")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly from: Delivery; readonly to: Delivery },
) {
  const last = yield* db
    .select({ deliverySeq: sql<number>`coalesce(max(${SessionPendingTable.delivery_seq}), -1)` })
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, input.sessionID), eq(SessionPendingTable.delivery, input.to)))
    .get()
    .pipe(Effect.orDie)
  const updated = yield* db
    .update(SessionPendingTable)
    .set({ delivery: input.to, delivery_seq: (last?.deliverySeq ?? -1) + 1, foreground_pause_seq: null })
    .where(
      and(
        eq(SessionPendingTable.id, input.id),
        eq(SessionPendingTable.session_id, input.sessionID),
        eq(SessionPendingTable.delivery, input.from),
      ),
    )
    .returning({ id: SessionPendingTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectSteered = Effect.fn("SessionPending.projectSteered")((db: DatabaseService, input: PendingRef) =>
  projectDelivery(db, { ...input, from: "queue", to: "steer" }),
)

export const projectQueued = Effect.fn("SessionPending.projectQueued")((db: DatabaseService, input: PendingRef) =>
  projectDelivery(db, { ...input, from: "steer", to: "queue" }),
)

export const projectPaused = Effect.fn("SessionPending.projectPaused")(function* (
  db: DatabaseService,
  input: { readonly sessionID: SessionSchema.ID; readonly pauseSeq: number },
) {
  const rows = yield* db
    .select()
    .from(SessionPendingTable)
    .where(
      and(
        eq(SessionPendingTable.session_id, input.sessionID),
        or(eq(SessionPendingTable.delivery, "steer"), eq(SessionPendingTable.delivery, "queue")),
      ),
    )
    .orderBy(asc(SessionPendingTable.delivery_seq), asc(SessionPendingTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  const ordered = [...rows.filter((row) => row.delivery === "steer"), ...rows.filter((row) => row.delivery === "queue")]
  yield* Effect.forEach(
    ordered,
    (row, deliverySeq) =>
      db
        .update(SessionPendingTable)
        .set({ delivery: "queue", delivery_seq: deliverySeq, foreground_pause_seq: null })
        .where(eq(SessionPendingTable.id, row.id))
        .run()
        .pipe(Effect.orDie),
    { discard: true },
  )
  yield* db
    .update(SessionTable)
    .set({ pause_seq: input.pauseSeq })
    .where(eq(SessionTable.id, input.sessionID))
    .run()
    .pipe(Effect.orDie)
})

export const projectResumed = Effect.fn("SessionPending.projectResumed")((db: DatabaseService, sessionID: SessionSchema.ID) =>
  db.update(SessionTable).set({ pause_seq: null }).where(eq(SessionTable.id, sessionID)).run().pipe(Effect.orDie),
)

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

export const list = Effect.fn("SessionPending.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const rows = yield* db
    .select()
    .from(SessionPendingTable)
    .where(eq(SessionPendingTable.session_id, sessionID))
    .orderBy(
      sql`case ${SessionPendingTable.delivery} when 'steer' then 0 when 'queue' then 1 else 2 end`,
      asc(SessionPendingTable.delivery_seq),
      asc(SessionPendingTable.admitted_seq),
    )
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

export const state = Effect.fn("SessionPending.state")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return State.make({ paused: (yield* pauseToken(db, sessionID)) !== undefined, items: yield* list(db, sessionID) })
})

/** "any" includes compaction while unpaused; paused scopes expose foreground work only. */
export type Scope = "any" | "input" | Delivery

export const has = Effect.fn("SessionPending.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  const paused = yield* pauseToken(db, sessionID)
  if (paused === undefined && scope !== "any" && (yield* compaction(db, sessionID))) return false
  const row = yield* db
    .select({ id: SessionPendingTable.id })
    .from(SessionPendingTable)
    .where(
      and(
        eq(SessionPendingTable.session_id, sessionID),
        paused === undefined ? undefined : eq(SessionPendingTable.foreground_pause_seq, paused),
        paused !== undefined
          ? or(eq(SessionPendingTable.delivery, "steer"), eq(SessionPendingTable.delivery, "queue"))
          : scope === "any"
            ? undefined
            : scope === "input"
              ? or(eq(SessionPendingTable.delivery, "steer"), eq(SessionPendingTable.delivery, "queue"))
              : eq(SessionPendingTable.delivery, scope),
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
    return JSON.stringify(encodeSynthetic(input.data)) === JSON.stringify(encodeSynthetic(expected.input.data))
  return false
}

const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
  withLock(input.sessionID, effect).pipe(Effect.asVoid)

export const cancel = Effect.fn("SessionPending.cancel")((bus: Bus.Interface, input: PendingRef) =>
  publishMutation(
    input,
    bus.publish(SessionEvent.InputCancelled, {
      sessionID: input.sessionID,
      inputID: input.id,
    }),
  ),
)

export const edit = Effect.fn("SessionPending.edit")((bus: Bus.Interface, input: PendingRef & Edit) =>
  publishMutation(
    input,
    bus.publish(SessionEvent.InputEdited, {
      sessionID: input.sessionID,
      inputID: input.id,
      text: input.text,
    }),
  ),
)

export const reorder = Effect.fn("SessionPending.reorder")((bus: Bus.Interface, input: PendingRef & Reorder) =>
  publishMutation(
    input,
    bus.publish(SessionEvent.InputReordered, {
      sessionID: input.sessionID,
      inputID: input.id,
      beforeInputID: input.beforeInputID,
    }),
  ),
)

export const steer = Effect.fn("SessionPending.steer")((bus: Bus.Interface, input: PendingRef) =>
  publishMutation(
    input,
    bus.publish(SessionEvent.InputSteered, {
      sessionID: input.sessionID,
      inputID: input.id,
    }),
  ),
)

export const queue = Effect.fn("SessionPending.queue")((bus: Bus.Interface, input: PendingRef) =>
  publishMutation(
    input,
    bus.publish(SessionEvent.InputQueued, {
      sessionID: input.sessionID,
      inputID: input.id,
    }),
  ),
)

export const pause = Effect.fn("SessionPending.pause")(function* (
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  return yield* withLock(
    sessionID,
    bus.publish(SessionEvent.Paused, { sessionID }).pipe(
      Effect.map((event) => {
        if (!event.durable) throw new Error("Durable Session pause event is missing aggregate sequence")
        return event.durable.seq
      }),
    ),
  )
})

export const resume = Effect.fn("SessionPending.resume")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  expectedPauseSeq?: number,
) {
  return yield* withLock(
    sessionID,
    Effect.gen(function* () {
      const paused = yield* pauseToken(db, sessionID)
      if (paused === undefined || (expectedPauseSeq !== undefined && paused !== expectedPauseSeq)) return false
      yield* bus.publish(SessionEvent.Resumed, { sessionID })
      return true
    }),
  )
})

const sameModel = (left: Selection["model"], right: Selection["model"]) =>
  left?.providerID === right?.providerID &&
  left?.id === right?.id &&
  (left?.variant ?? "default") === (right?.variant ?? "default")

const applySelection = Effect.fn("SessionPending.applySelection")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<PendingRow>,
) {
  const selection = rows
    .flatMap((row) => {
      if (row.type !== "user") return []
      const value = decodeUser(row.data).selection
      return value ? [value] : []
    })
    .at(-1)
  if (!selection) return
  const current = yield* db
    .select({ agent: SessionTable.agent, model: SessionTable.model })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!current) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
  if (selection.agent !== undefined && current.agent !== selection.agent)
    yield* bus.publish(SessionEvent.AgentSelected, { sessionID, agent: selection.agent })
  if (selection.model !== undefined && !sameModel(current.model ?? undefined, selection.model))
    yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: selection.model })
})

const publish = Effect.fn("SessionPending.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<PendingRow>,
) {
  if (rows.length === 0) return 0
  const current = yield* db
    .select({ id: SessionPendingTable.id })
    .from(SessionPendingTable)
    .where(
      and(eq(SessionPendingTable.session_id, sessionID), inArray(SessionPendingTable.id, rows.map((row) => row.id))),
    )
    .all()
    .pipe(Effect.orDie)
  if (current.length !== rows.length) return yield* Effect.die(new LifecycleConflict({ id: rows[0]!.id }))
  yield* applySelection(db, bus, sessionID, rows)
  yield* Effect.forEach(
    rows,
    (row) =>
      bus.publish(SessionEvent.InputPromoted, {
        sessionID,
        inputID: SessionMessage.ID.make(row.id),
      }),
    { discard: true },
  )
  return rows.length
})

const promoteLocked = Effect.fn("SessionPending.promoteLocked")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  const paused = yield* pauseToken(db, sessionID)
  if (paused !== undefined) {
    const foreground = yield* db
      .select()
      .from(SessionPendingTable)
      .where(
        and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.foreground_pause_seq, paused)),
      )
      .orderBy(asc(SessionPendingTable.admitted_seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    return { count: foreground ? yield* publish(db, bus, sessionID, [foreground]) : 0, pauseSeq: paused }
  }
  if (yield* compaction(db, sessionID)) return { count: 0 }
  const steers = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "steer")))
    .orderBy(asc(SessionPendingTable.delivery_seq), asc(SessionPendingTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  if (steers.length > 0 || scope === "steer") return { count: yield* publish(db, bus, sessionID, steers) }

  const queued = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "queue")))
    .orderBy(asc(SessionPendingTable.delivery_seq), asc(SessionPendingTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!queued) return { count: 0 }
  const promoted = yield* publish(db, bus, sessionID, [queued])
  const arrivedSteers = yield* db
    .select()
    .from(SessionPendingTable)
    .where(and(eq(SessionPendingTable.session_id, sessionID), eq(SessionPendingTable.delivery, "steer")))
    .orderBy(asc(SessionPendingTable.delivery_seq), asc(SessionPendingTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  return { count: promoted + (yield* publish(db, bus, sessionID, arrivedSteers)) }
})

export const promoteWith = <A, E, R>(
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
  continuation: (promotion: Promotion) => Effect.Effect<A, E, R>,
) => withLock(sessionID, promoteLocked(db, bus, sessionID, scope).pipe(Effect.flatMap(continuation)))

export const promote = Effect.fn("SessionPending.promote")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  return (yield* withLock(sessionID, promoteLocked(db, bus, sessionID, scope))).count
})
