export * as SessionPending from "./session-pending.js"

import { Schema } from "effect"
import { Agent } from "./agent.js"
import { Model } from "./model.js"
import { optional } from "./schema.js"
import { Prompt } from "./prompt.js"
import { DateTimeUtcFromMillis, NonNegativeInt } from "./schema.js"
import { SessionDelivery } from "./session-delivery.js"
import { SessionID } from "./session-id.js"
import { SessionMessage } from "./session-message.js"

export const Delivery = SessionDelivery.Delivery
export type Delivery = SessionDelivery.Delivery

export interface Selection extends Schema.Schema.Type<typeof Selection> {}
export const Selection = Schema.Struct({
  agent: Agent.ID.pipe(optional),
  model: Model.Ref.pipe(optional),
}).annotate({ identifier: "SessionPending.Selection" })

export interface UserData extends Schema.Schema.Type<typeof UserData> {}
export const UserData = Schema.Struct({
  ...Prompt.fields,
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
  selection: Selection.pipe(optional),
}).annotate({ identifier: "SessionPending.UserData" })

export interface SyntheticData extends Schema.Schema.Type<typeof SyntheticData> {}
export const SyntheticData = Schema.Struct({
  text: Schema.String,
  description: Schema.String.pipe(optional),
  metadata: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
}).annotate({ identifier: "SessionPending.SyntheticData" })

export interface UserMessage extends Schema.Schema.Type<typeof UserMessage> {}
export const UserMessage = Schema.Struct({
  type: Schema.tag("user"),
  data: UserData,
  delivery: Delivery,
}).annotate({ identifier: "SessionPending.UserMessage" })

export interface SyntheticMessage extends Schema.Schema.Type<typeof SyntheticMessage> {}
export const SyntheticMessage = Schema.Struct({
  type: Schema.tag("synthetic"),
  data: SyntheticData,
  delivery: Delivery,
  promptID: SessionMessage.ID.pipe(optional),
}).annotate({ identifier: "SessionPending.SyntheticMessage" })

export const Message = Schema.Union([UserMessage, SyntheticMessage]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "SessionPending.Message" }),
)
export type Message = typeof Message.Type

export interface Update extends Schema.Schema.Type<typeof Update> {}
export const Update = Schema.Struct({
  text: Schema.String.pipe(optional),
  delivery: Delivery.pipe(optional),
}).annotate({ identifier: "SessionPending.Update" })

export const Order = Schema.Array(SessionMessage.ID).annotate({ identifier: "SessionPending.Order" })
export type Order = typeof Order.Type

const Admitted = {
  admittedSeq: NonNegativeInt,
  id: SessionMessage.ID,
  sessionID: SessionID,
  timeCreated: DateTimeUtcFromMillis,
}

export interface User extends Schema.Schema.Type<typeof User> {}
export const User = Schema.Struct({
  ...Admitted,
  ...UserMessage.fields,
}).annotate({ identifier: "SessionPending.User" })

export interface Synthetic extends Schema.Schema.Type<typeof Synthetic> {}
export const Synthetic = Schema.Struct({
  ...Admitted,
  ...SyntheticMessage.fields,
}).annotate({ identifier: "SessionPending.Synthetic" })

export interface Compaction extends Schema.Schema.Type<typeof Compaction> {}
export const Compaction = Schema.Struct({
  ...Admitted,
  type: Schema.tag("compaction"),
}).annotate({ identifier: "SessionPending.Compaction" })

export const Info = Schema.Union([User, Synthetic, Compaction]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "SessionPending.Info" }),
)
export type Info = typeof Info.Type

export interface Snapshot extends Schema.Schema.Type<typeof Snapshot> {}
export const Snapshot = Schema.Struct({
  paused: Schema.Boolean,
  items: Schema.Array(Info),
}).annotate({ identifier: "SessionPending.Snapshot" })
