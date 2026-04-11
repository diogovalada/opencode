import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "./message-v2"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"
import { Context, Effect, Layer } from "effect"
import z from "zod"
import { ulid } from "ulid"

export namespace SessionPending {
  export const Lane = z.enum(["steer", "queue"]).meta({ ref: "SessionPendingLane" })
  export type Lane = z.infer<typeof Lane>

  const Selection = z
    .object({
      startLine: z.number(),
      startChar: z.number(),
      endLine: z.number(),
      endChar: z.number(),
    })
    .meta({ ref: "SessionPendingSelection" })

  const ComposerPromptPart = z.discriminatedUnion("type", [
    z.object({
      type: z.literal("text"),
      content: z.string(),
      start: z.number(),
      end: z.number(),
    }),
    z.object({
      type: z.literal("file"),
      content: z.string(),
      start: z.number(),
      end: z.number(),
      path: z.string(),
      selection: Selection.optional(),
    }),
    z.object({
      type: z.literal("agent"),
      content: z.string(),
      start: z.number(),
      end: z.number(),
      name: z.string(),
    }),
    z.object({
      type: z.literal("image"),
      id: z.string(),
      filename: z.string(),
      mime: z.string(),
      dataUrl: z.string(),
    }),
  ])

  const ComposerContextItem = z.object({
    key: z.string(),
    type: z.literal("file"),
    path: z.string(),
    selection: Selection.optional(),
    comment: z.string().optional(),
    commentID: z.string().optional(),
    commentOrigin: z.enum(["review", "file"]).optional(),
    preview: z.string().optional(),
  })

  export const Composer = z
    .object({
      prompt: z.array(ComposerPromptPart),
      context: z.array(ComposerContextItem),
    })
    .meta({ ref: "SessionPendingComposer" })
  export type Composer = z.infer<typeof Composer>

  const ModelRef = z.object({
    providerID: ProviderID.zod,
    modelID: ModelID.zod,
  })

  const PromptRequestPart = z.discriminatedUnion("type", [
    MessageV2.TextPart.omit({
      messageID: true,
      sessionID: true,
    })
      .partial({
        id: true,
      })
      .meta({
        ref: "SessionPendingTextPartInput",
      }),
    MessageV2.FilePart.omit({
      messageID: true,
      sessionID: true,
    })
      .partial({
        id: true,
      })
      .meta({
        ref: "SessionPendingFilePartInput",
      }),
    MessageV2.AgentPart.omit({
      messageID: true,
      sessionID: true,
    })
      .partial({
        id: true,
      })
      .meta({
        ref: "SessionPendingAgentPartInput",
      }),
    MessageV2.SubtaskPart.omit({
      messageID: true,
      sessionID: true,
    })
      .partial({
        id: true,
      })
      .meta({
        ref: "SessionPendingSubtaskPartInput",
      }),
  ])

  const CommandPart = MessageV2.FilePart.omit({
    messageID: true,
    sessionID: true,
  }).partial({
    id: true,
  })

  export const Draft = z
    .discriminatedUnion("kind", [
      z.object({
        kind: z.literal("prompt"),
        preview: z.string(),
        composer: Composer,
        request: z.object({
          model: ModelRef.optional(),
          agent: z.string().optional(),
          tools: z.record(z.string(), z.boolean()).optional(),
          format: MessageV2.Format.optional(),
          system: z.string().optional(),
          variant: z.string().optional(),
          parts: z.array(PromptRequestPart),
        }),
      }),
      z.object({
        kind: z.literal("command"),
        preview: z.string(),
        composer: Composer,
        request: z.object({
          agent: z.string().optional(),
          model: z.string().optional(),
          arguments: z.string(),
          command: z.string(),
          variant: z.string().optional(),
          parts: z.array(CommandPart).optional(),
        }),
      }),
    ])
    .meta({ ref: "SessionPendingDraft" })
  export type Draft = z.infer<typeof Draft>

  export const Item = z
    .object({
      id: z.string(),
      lane: Lane,
      draft: Draft,
      time: z.object({
        created: z.number(),
        updated: z.number(),
      }),
    })
    .meta({ ref: "SessionPendingItem" })
  export type Item = z.infer<typeof Item>

  export const Info = z
    .object({
      paused: z.boolean(),
      editing: z.string().optional(),
      steer: z.array(Item),
      queue: z.array(Item),
    })
    .meta({ ref: "SessionPending" })
  export type Info = z.infer<typeof Info>

  export const AddInput = z.object({
    sessionID: SessionID.zod,
    lane: Lane,
    draft: Draft,
  })

  export const ItemInput = z.object({
    sessionID: SessionID.zod,
    itemID: z.string(),
  })

  export const CommitEditInput = ItemInput.extend({
    draft: Draft,
  })

  export const MoveLaneInput = ItemInput.extend({
    lane: Lane,
  })

  export const Event = {
    Updated: BusEvent.define(
      "session.pending.updated",
      z.object({
        sessionID: SessionID.zod,
        pending: Info,
      }),
    ),
  }

  type State = {
    items: Map<SessionID, Info>
  }

  function cloneItem(item: Item): Item {
    return {
      ...item,
      draft: structuredClone(item.draft),
      time: { ...item.time },
    }
  }

  function cloneInfo(info: Info): Info {
    return {
      paused: info.paused,
      editing: info.editing,
      steer: info.steer.map(cloneItem),
      queue: info.queue.map(cloneItem),
    }
  }

  function empty(): Info {
    return {
      paused: false,
      steer: [],
      queue: [],
    }
  }

  function laneList(info: Info, lane: Lane) {
    return lane === "steer" ? info.steer : info.queue
  }

  function removeItem(info: Info, itemID: string) {
    for (const lane of [info.steer, info.queue]) {
      const index = lane.findIndex((item) => item.id === itemID)
      if (index === -1) continue
      const [removed] = lane.splice(index, 1)
      if (info.editing === itemID) info.editing = undefined
      return removed
    }
    return
  }

  export interface Interface {
    readonly get: (sessionID: SessionID) => Effect.Effect<Info>
    readonly add: (input: z.infer<typeof AddInput>) => Effect.Effect<Info>
    readonly remove: (input: z.infer<typeof ItemInput>) => Effect.Effect<Info>
    readonly moveUp: (input: z.infer<typeof ItemInput>) => Effect.Effect<Info>
    readonly moveDown: (input: z.infer<typeof ItemInput>) => Effect.Effect<Info>
    readonly moveLane: (input: z.infer<typeof MoveLaneInput>) => Effect.Effect<Info>
    readonly startEdit: (input: z.infer<typeof ItemInput>) => Effect.Effect<Info>
    readonly commitEdit: (input: z.infer<typeof CommitEditInput>) => Effect.Effect<Info>
    readonly cancelEdit: (input: z.infer<typeof ItemInput>) => Effect.Effect<Info>
    readonly pause: (sessionID: SessionID) => Effect.Effect<Info>
    readonly resume: (sessionID: SessionID) => Effect.Effect<Info>
    readonly moveAllSteersToQueue: (sessionID: SessionID) => Effect.Effect<Info>
    readonly takeSteer: (sessionID: SessionID) => Effect.Effect<Item | undefined>
    readonly takeQueue: (sessionID: SessionID) => Effect.Effect<Item | undefined>
    readonly restore: (sessionID: SessionID, item: Item) => Effect.Effect<Info>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPending") {}

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const status = yield* SessionStatus.Service
      const state = yield* InstanceState.make<State>(
        Effect.fn("SessionPending.state")(() => Effect.succeed({ items: new Map<SessionID, Info>() })),
      )

      const current = Effect.fn("SessionPending.current")(function* (sessionID: SessionID) {
        const data = yield* InstanceState.get(state)
        const existing = data.items.get(sessionID)
        if (existing) return cloneInfo(existing)
        return empty()
      })

      const persist = Effect.fn("SessionPending.persist")(function* (sessionID: SessionID, next: Info) {
        const data = yield* InstanceState.get(state)
        const snapshot = cloneInfo(next)
        if (!snapshot.paused && !snapshot.editing && snapshot.steer.length === 0 && snapshot.queue.length === 0) {
          data.items.delete(sessionID)
        } else {
          data.items.set(sessionID, snapshot)
        }
        yield* bus.publish(Event.Updated, { sessionID, pending: snapshot })
        return cloneInfo(snapshot)
      })

      const mutate = Effect.fn("SessionPending.mutate")(function* (
        sessionID: SessionID,
        fn: (draft: Info) => void,
      ) {
        const next = yield* current(sessionID)
        const before = JSON.stringify(next)
        fn(next)
        if (before === JSON.stringify(next)) return next
        return yield* persist(sessionID, next)
      })

      const add = Effect.fn("SessionPending.add")(function* (input: z.infer<typeof AddInput>) {
        if (input.lane === "steer") {
          const currentStatus = yield* status.get(input.sessionID)
          if (currentStatus.type === "idle") throw new Error("Cannot move to steer without an active run")
        }
        return yield* mutate(input.sessionID, (draft) => {
          laneList(draft, input.lane).push({
            id: ulid(),
            lane: input.lane,
            draft: structuredClone(input.draft),
            time: {
              created: Date.now(),
              updated: Date.now(),
            },
          })
        })
      })

      const remove = Effect.fn("SessionPending.remove")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          const removed = removeItem(draft, input.itemID)
          if (!removed) throw new Error("Pending item not found")
        })
      })

      const moveUp = Effect.fn("SessionPending.moveUp")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          const list = [draft.steer, draft.queue].find((lane) => lane.some((item) => item.id === input.itemID))
          if (!list) throw new Error("Pending item not found")
          const index = list.findIndex((item) => item.id === input.itemID)
          if (index <= 0) return
          ;[list[index - 1], list[index]] = [list[index], list[index - 1]]
          list[index - 1].time.updated = Date.now()
          list[index].time.updated = Date.now()
        })
      })

      const moveDown = Effect.fn("SessionPending.moveDown")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          const list = [draft.steer, draft.queue].find((lane) => lane.some((item) => item.id === input.itemID))
          if (!list) throw new Error("Pending item not found")
          const index = list.findIndex((item) => item.id === input.itemID)
          if (index < 0 || index >= list.length - 1) return
          ;[list[index], list[index + 1]] = [list[index + 1], list[index]]
          list[index].time.updated = Date.now()
          list[index + 1].time.updated = Date.now()
        })
      })

      const moveLane = Effect.fn("SessionPending.moveLane")(function* (input: z.infer<typeof MoveLaneInput>) {
        if (input.lane === "steer") {
          const currentStatus = yield* status.get(input.sessionID)
          if (currentStatus.type === "idle") throw new Error("Cannot move to steer without an active run")
        }
        return yield* mutate(input.sessionID, (draft) => {
          const item = removeItem(draft, input.itemID)
          if (!item) throw new Error("Pending item not found")
          item.lane = input.lane
          item.time.updated = Date.now()
          const target = laneList(draft, input.lane)
          if (input.lane === "queue") target.unshift(item)
          else target.push(item)
        })
      })

      const startEdit = Effect.fn("SessionPending.startEdit")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.editing && draft.editing !== input.itemID) throw new Error("Another pending item is already being edited")
          const item = [...draft.steer, ...draft.queue].find((entry) => entry.id === input.itemID)
          if (!item) throw new Error("Pending item not found")
          draft.editing = input.itemID
          draft.paused = true
        })
      })

      const commitEdit = Effect.fn("SessionPending.commitEdit")(function* (input: z.infer<typeof CommitEditInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.editing !== input.itemID) throw new Error("Pending item is not being edited")
          const item = [...draft.steer, ...draft.queue].find((entry) => entry.id === input.itemID)
          if (!item) throw new Error("Pending item not found")
          item.draft = structuredClone(input.draft)
          item.time.updated = Date.now()
          draft.editing = undefined
          draft.paused = true
        })
      })

      const cancelEdit = Effect.fn("SessionPending.cancelEdit")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.editing !== input.itemID) throw new Error("Pending item is not being edited")
          if (![...draft.steer, ...draft.queue].some((entry) => entry.id === input.itemID)) {
            throw new Error("Pending item not found")
          }
          draft.editing = undefined
          draft.paused = true
        })
      })

      const pause = Effect.fn("SessionPending.pause")(function* (sessionID: SessionID) {
        return yield* mutate(sessionID, (draft) => {
          draft.paused = true
        })
      })

      const resume = Effect.fn("SessionPending.resume")(function* (sessionID: SessionID) {
        const currentStatus = yield* status.get(sessionID)
        return yield* mutate(sessionID, (draft) => {
          if (draft.editing) throw new Error("Cannot resume while editing a pending item")
          if (currentStatus.type === "idle" && draft.steer.length > 0) {
            throw new Error("Resolve steer items before resuming")
          }
          draft.paused = false
        })
      })

      const moveAllSteersToQueue = Effect.fn("SessionPending.moveAllSteersToQueue")(function* (sessionID: SessionID) {
        return yield* mutate(sessionID, (draft) => {
          if (draft.steer.length === 0) return
          const moved = draft.steer.splice(0).map((item) => ({
            ...item,
            lane: "queue" as const,
            time: { ...item.time, updated: Date.now() },
          }))
          draft.queue.unshift(...moved)
          if (draft.editing && moved.some((item) => item.id === draft.editing)) {
            draft.editing = undefined
          }
        })
      })

      const takeSteer = Effect.fn("SessionPending.takeSteer")(function* (sessionID: SessionID) {
        let item: Item | undefined
        yield* mutate(sessionID, (draft) => {
          if (draft.paused || draft.editing || draft.steer.length === 0) return
          item = draft.steer.shift()
        })
        return item ? cloneItem(item) : undefined
      })

      const takeQueue = Effect.fn("SessionPending.takeQueue")(function* (sessionID: SessionID) {
        const currentStatus = yield* status.get(sessionID)
        let item: Item | undefined
        yield* mutate(sessionID, (draft) => {
          if (draft.paused || draft.editing || draft.queue.length === 0) return
          if (currentStatus.type === "idle" && draft.steer.length > 0) return
          item = draft.queue.shift()
        })
        return item ? cloneItem(item) : undefined
      })

      const restore = Effect.fn("SessionPending.restore")(function* (sessionID: SessionID, item: Item) {
        return yield* mutate(sessionID, (draft) => {
          const list = laneList(draft, item.lane)
          if (list.some((entry) => entry.id === item.id)) return
          list.unshift(cloneItem(item))
        })
      })

      return Service.of({
        get: current,
        add,
        remove,
        moveUp,
        moveDown,
        moveLane,
        startEdit,
        commitEdit,
        cancelEdit,
        pause,
        resume,
        moveAllSteersToQueue,
        takeSteer,
        takeQueue,
        restore,
      })
    }),
  )

  export const defaultLayer = layer.pipe(Layer.provideMerge(SessionStatus.defaultLayer), Layer.provide(Bus.layer))
}
