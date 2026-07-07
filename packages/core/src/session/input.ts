export * as SessionInput from "./input"

import { and, asc, eq, isNull, lte } from "drizzle-orm"
import { DateTime, Effect, Schema } from "effect"
import { Admitted, Delivery } from "@opencode-ai/schema/session-input"
import { PromptInput } from "@opencode-ai/schema/prompt-input"
import type { Database } from "../database/database"
import type { EventV2 } from "../event"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionInputTable, SessionMessageTable } from "./sql"
import type { ModelV2 } from "../model"
import { Hash } from "../util/hash"

type DatabaseService = Database.Interface["db"]

export { Admitted, Delivery }
export type PromotionCandidate = typeof SessionInputTable.$inferSelect

const decodePrompt = Schema.decodeUnknownSync(Prompt)
const encodePrompt = Schema.encodeSync(Prompt)
const encodePromptInput = Schema.encodeSync(PromptInput.Prompt)

export const inputFingerprint = (input: PromptInput.Prompt) =>
  Hash.sha256(JSON.stringify(encodePromptInput(input)))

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

const findRow = Effect.fn("SessionInput.findRow")(function* (db: DatabaseService, id: SessionMessage.ID) {
  return yield* db
    .select()
    .from(SessionInputTable)
    .where(and(eq(SessionInputTable.id, id), isNull(SessionInputTable.discarded_seq)))
    .get()
    .pipe(Effect.orDie)
})

const findAnyRow = Effect.fn("SessionInput.findAnyRow")(function* (db: DatabaseService, id: SessionMessage.ID) {
  return yield* db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get().pipe(Effect.orDie)
})

export const find = Effect.fn("SessionInput.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* findRow(db, id)
  return row === undefined ? undefined : fromRow(row)
})

export const pending = Effect.fn("SessionInput.pending")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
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

const pendingRows = Effect.fn("SessionInput.pendingRows")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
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

type AdmitInput = {
  readonly id: SessionMessage.ID
  readonly sessionID: SessionSchema.ID
  readonly prompt: Prompt
  readonly delivery: Delivery
  readonly agent?: string
  readonly model?: ModelV2.Ref
  readonly inputFingerprint?: string
}

type AdmissionIdentityInput = Omit<AdmitInput, "prompt">

export type AdmittedWithState = {
  readonly admitted: Admitted
  readonly created: boolean
}

export type AdmissionLookup =
  | { readonly _tag: "missing" }
  | { readonly _tag: "matched"; readonly admitted: Admitted }
  | { readonly _tag: "conflict" }

export const lookupAdmission = Effect.fn("SessionInput.lookupAdmission")(function* (
  db: DatabaseService,
  input: AdmissionIdentityInput,
) {
  const existing = yield* findRow(db, input.id)
  if (existing === undefined) return { _tag: "missing" } as const
  if (existing.input_fingerprint === null || input.inputFingerprint === undefined) return { _tag: "missing" } as const
  if (!matchesAdmissionEnvelope(existing, input) || existing.input_fingerprint !== input.inputFingerprint)
    return { _tag: "conflict" } as const
  return { _tag: "matched", admitted: fromRow(existing) } as const
})

export const admitWithState = Effect.fn("SessionInput.admitWithState")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: AdmitInput,
) {
  const existing = yield* findRow(db, input.id)
  if (existing !== undefined) {
    if (!matchesAdmission(existing, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return { admitted: fromRow(existing), created: false }
  }
  const timestamp = yield* DateTime.now
  return yield* events
    .publish(SessionEvent.PromptAdmitted, {
      messageID: input.id,
      sessionID: input.sessionID,
      timestamp,
      prompt: input.prompt,
      delivery: input.delivery,
      agent: input.agent,
      model: input.model,
      inputFingerprint: input.inputFingerprint,
    })
    .pipe(
      Effect.flatMap((event) =>
        event.durable === undefined
          ? Effect.die("Prompt admission event is missing aggregate sequence")
          : Effect.succeed({
              admitted: Admitted.make({
                admittedSeq: event.durable.seq,
                revisionSeq: event.durable.seq,
                id: input.id,
                sessionID: input.sessionID,
                prompt: decodePrompt(encodePrompt(input.prompt)),
                delivery: input.delivery,
                timeCreated: timestamp,
              }),
              created: true,
            }),
      ),
      Effect.catchDefect((defect) =>
        findRow(db, input.id).pipe(
          Effect.flatMap((stored) =>
            stored && matchesAdmission(stored, input)
              ? Effect.succeed({ admitted: fromRow(stored), created: false })
              : Effect.die(defect),
          ),
        ),
      ),
    )
})

export const admit = Effect.fn("SessionInput.admit")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: AdmitInput,
) {
  return (yield* admitWithState(db, events, input)).admitted
})

export const projectAdmitted = Effect.fn("SessionInput.projectAdmitted")(function* (
  db: DatabaseService,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly agent?: string
    readonly model?: ModelV2.Ref
    readonly inputFingerprint?: string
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
      input_fingerprint: input.inputFingerprint ?? null,
      delivery: input.delivery,
      agent: input.agent,
      model: input.model,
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
    readonly expectedRevisionSeq?: number
    readonly expectedOrderSeq?: number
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
        ...(input.expectedRevisionSeq === undefined
          ? []
          : [eq(SessionInputTable.revision_seq, input.expectedRevisionSeq)]),
        ...(input.expectedOrderSeq === undefined ? [] : [eq(SessionInputTable.order_seq, input.expectedOrderSeq)]),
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

  const storedRow = yield* findAnyRow(db, input.id)
  if (storedRow) {
    const stored = fromRow(storedRow)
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

const modelKey = (model: ModelV2.Ref | null | undefined) =>
  model === null || model === undefined ? undefined : `${model.providerID}\0${model.id}\0${model.variant ?? ""}`

const matchesSelection = (
  row: typeof SessionInputTable.$inferSelect,
  expected: { readonly agent?: string; readonly model?: ModelV2.Ref },
) => (row.agent ?? undefined) === expected.agent && modelKey(row.model) === modelKey(expected.model)

const matchesAdmissionEnvelope = (row: typeof SessionInputTable.$inferSelect, expected: AdmissionIdentityInput) =>
  row.session_id === expected.sessionID && row.delivery === expected.delivery && matchesSelection(row, expected)

const matchesAdmission = (
  row: typeof SessionInputTable.$inferSelect,
  expected: AdmitInput,
) =>
  matchesAdmissionEnvelope(row, expected) &&
  (row.input_fingerprint !== null && expected.inputFingerprint !== undefined
    ? row.input_fingerprint === expected.inputFingerprint
    : JSON.stringify(row.prompt) === JSON.stringify(encodePrompt(expected.prompt)))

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
  let count = 0
  for (const row of rows) {
    const id = SessionMessage.ID.make(row.id)
    const promoted = yield* events
      .publish(SessionEvent.Prompted, {
        sessionID,
        timestamp: DateTime.makeUnsafe(row.time_created),
        messageID: id,
        prompt: decodePrompt(row.prompt),
        delivery: row.delivery,
        revisionSeq: row.revision_seq,
        orderSeq: row.order_seq,
        ...(row.agent === null ? {} : { agent: row.agent }),
        ...(row.model === null ? {} : { model: row.model }),
      })
      .pipe(
        Effect.as(true),
        Effect.catchDefect((defect) =>
          defect instanceof LifecycleConflict
            ? find(db, id).pipe(Effect.map((stored) => stored?.promotedSeq !== undefined))
            : Effect.die(defect),
        ),
      )
    if (promoted) count++
  }
  return count
})

export const update = Effect.fn("SessionInput.update")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt?: Prompt
    readonly delivery?: Delivery
    readonly inputFingerprint?: string
  },
) {
  const current = yield* pendingRow(db, input.sessionID, input.id)
  if (!current) return yield* new PendingNotFound({ sessionID: input.sessionID, id: input.id })
  const prompt = input.prompt ?? decodePrompt(current.prompt)
  const delivery = input.delivery ?? current.delivery
  const inputFingerprint = input.prompt === undefined ? (current.input_fingerprint ?? undefined) : input.inputFingerprint
  const fingerprintChanged =
    input.prompt !== undefined &&
    input.inputFingerprint !== undefined &&
    input.inputFingerprint !== current.input_fingerprint
  if (
    delivery === current.delivery &&
    JSON.stringify(encodePrompt(prompt)) === JSON.stringify(current.prompt) &&
    !fingerprintChanged
  )
    return yield* pending(db, input.sessionID)
  yield* events
    .publish(SessionEvent.PromptUpdated, {
      sessionID: input.sessionID,
      messageID: input.id,
      timestamp: yield* DateTime.now,
      prompt,
      delivery,
      inputFingerprint,
    })
    .pipe(
      Effect.catchDefect((defect) =>
        defect instanceof LifecycleConflict
          ? new PendingNotFound({ sessionID: input.sessionID, id: input.id })
          : Effect.die(defect),
      ),
    )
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
  yield* events
    .publish(SessionEvent.PromptDiscarded, {
      sessionID: input.sessionID,
      messageID: input.id,
      timestamp: yield* DateTime.now,
    })
    .pipe(
      Effect.catchDefect((defect) =>
        defect instanceof LifecycleConflict
          ? new PendingNotFound({ sessionID: input.sessionID, id: input.id })
          : Effect.die(defect),
      ),
    )
  return yield* pending(db, input.sessionID)
})

const hasDuplicateIDs = (ids: ReadonlyArray<SessionMessage.ID>) => new Set(ids).size !== ids.length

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
  if (hasDuplicateIDs(input.ids) || current.size !== input.ids.length || input.ids.some((id) => !current.has(id)))
    return yield* new PendingOrderConflict({ sessionID: input.sessionID })
  if (currentIDs.every((id, index) => id === input.ids[index])) return yield* pending(db, input.sessionID)
  yield* events
    .publish(SessionEvent.PromptReordered, {
      sessionID: input.sessionID,
      messageIDs: [...input.ids],
      timestamp: yield* DateTime.now,
    })
    .pipe(
      Effect.catchDefect((defect) =>
        defect instanceof LifecycleConflict
          ? new PendingOrderConflict({ sessionID: input.sessionID })
          : Effect.die(defect),
      ),
    )
  return yield* pending(db, input.sessionID)
})

export const demoteSteersToQueueFront = Effect.fn("SessionInput.demoteSteersToQueueFront")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
) {
  const rows = yield* pendingRows(db, sessionID)
  const steers = rows.filter((row) => row.delivery === "steer")
  if (steers.length === 0) return yield* pending(db, sessionID)

  for (const row of steers) {
    yield* update(db, events, {
      sessionID,
      id: SessionMessage.ID.make(row.id),
      delivery: "queue",
    }).pipe(Effect.catchTag("SessionInput.PendingNotFound", () => Effect.void))
  }

  const current = yield* pending(db, sessionID)
  const steersByID = new Set(steers.map((row) => row.id))
  const currentByID = new Set(current.map((item) => item.id))
  const ids = [
    ...steers.map((row) => SessionMessage.ID.make(row.id)).filter((id) => currentByID.has(id)),
    ...current.filter((item) => !steersByID.has(item.id)).map((item) => item.id),
  ]
  if (ids.length === 0) return current
  return yield* reorder(db, events, { sessionID, ids }).pipe(
    Effect.catchTag("SessionInput.PendingOrderConflict", () => pending(db, sessionID)),
  )
})

export const projectUpdated = Effect.fn("SessionInput.projectUpdated")(function* (
  db: DatabaseService,
  input: {
    readonly revisionSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly inputFingerprint?: string
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({
      prompt: encodePrompt(input.prompt),
      input_fingerprint: input.inputFingerprint ?? null,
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
    readonly revisionSeq: number
    readonly sessionID: SessionSchema.ID
    readonly ids: ReadonlyArray<SessionMessage.ID>
  },
) {
  const rows = yield* pendingRows(db, input.sessionID)
  const current = new Set(rows.map((row) => SessionMessage.ID.make(row.id)))
  if (hasDuplicateIDs(input.ids) || current.size !== input.ids.length || input.ids.some((id) => !current.has(id)))
    return yield* Effect.die(new LifecycleConflict({ id: input.ids[0] ?? SessionMessage.ID.create() }))
  for (const [index, id] of input.ids.entries()) {
    const updated = yield* db
      .update(SessionInputTable)
      .set({ order_seq: index, revision_seq: input.revisionSeq })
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

export const selectionAfterPromotion = Effect.fn("SessionInput.selectionAfterPromotion")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
  cutoff: number,
) {
  const steerRows =
    delivery === "steer" || delivery === "queue"
      ? yield* db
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
      : []
  const queueRows =
    delivery === "queue"
      ? [
          yield* db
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
            .pipe(Effect.orDie),
        ].filter((row): row is typeof SessionInputTable.$inferSelect => row !== undefined)
      : []
  const rows = delivery === "queue" ? [...queueRows, ...steerRows] : steerRows
  let agent: string | undefined
  let model: ModelV2.Ref | undefined
  for (const row of rows) {
    if (row.agent !== null) agent = row.agent
    if (row.model !== null) model = row.model
  }
  return { count: rows.length, agent, model, queue: queueRows[0], steers: steerRows }
})

export const promoteNextQueued = Effect.fn("SessionInput.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  expected?: PromotionCandidate,
) {
  if (expected !== undefined) return (yield* publish(db, events, sessionID, [expected])) > 0

  for (let attempt = 0; attempt < 5; attempt++) {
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
    if (row === undefined) return false
    if ((yield* publish(db, events, sessionID, [row])) > 0) return true
  }
  return false
})
