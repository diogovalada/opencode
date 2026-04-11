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
      blockedSteers: z.boolean(),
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

  type Entry = {
    info: Info
    blockedSteers: boolean
  }

  type State = {
    items: Map<SessionID, Entry>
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
      blockedSteers: info.blockedSteers,
      editing: info.editing,
      steer: info.steer.map(cloneItem),
      queue: info.queue.map(cloneItem),
    }
  }

  function cloneEntry(entry: Entry): Entry {
    const info = cloneInfo(entry.info)
    info.blockedSteers = entry.blockedSteers
    return {
      blockedSteers: entry.blockedSteers,
      info,
    }
  }

  function empty(): Info {
    return {
      paused: false,
      blockedSteers: false,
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
    readonly pause: (sessionID: SessionID, options?: { blockSteers?: boolean }) => Effect.Effect<Info>
    readonly resume: (sessionID: SessionID) => Effect.Effect<Info>
    readonly moveAllSteersToQueue: (sessionID: SessionID) => Effect.Effect<Info>
    readonly takeSteer: (sessionID: SessionID) => Effect.Effect<Item | undefined>
    readonly takeQueue: (sessionID: SessionID) => Effect.Effect<Item | undefined>
    readonly restore: (sessionID: SessionID, item: Item) => Effect.Effect<Info>
    readonly markSteersBlocked: (sessionID: SessionID) => Effect.Effect<Info>
  }

  export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPending") {}

  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const status = yield* SessionStatus.Service
      const state = yield* InstanceState.make<State>(
        Effect.fn("SessionPending.state")(() => Effect.succeed({ items: new Map<SessionID, Entry>() })),
      )

      const currentEntry = Effect.fn("SessionPending.currentEntry")(function* (sessionID: SessionID) {
        const data = yield* InstanceState.get(state)
        const existing = data.items.get(sessionID)
        if (existing) return cloneEntry(existing)
        return {
          info: empty(),
          blockedSteers: false,
        } satisfies Entry
      })

      const current = Effect.fn("SessionPending.current")(function* (sessionID: SessionID) {
        const entry = yield* currentEntry(sessionID)
        const info = cloneInfo(entry.info)
        info.blockedSteers = entry.blockedSteers
        return info
      })

      const persist = Effect.fn("SessionPending.persist")(function* (sessionID: SessionID, next: Entry) {
        const data = yield* InstanceState.get(state)
        next.info.blockedSteers = next.blockedSteers
        const snapshot = cloneEntry(next)
        if (
          !snapshot.blockedSteers &&
          !snapshot.info.paused &&
          !snapshot.info.editing &&
          snapshot.info.steer.length === 0 &&
          snapshot.info.queue.length === 0
        ) {
          data.items.delete(sessionID)
        } else {
          data.items.set(sessionID, snapshot)
        }
        yield* bus.publish(Event.Updated, { sessionID, pending: snapshot.info })
        return cloneInfo(snapshot.info)
      })

      const mutate = Effect.fn("SessionPending.mutate")(function* (
        sessionID: SessionID,
        fn: (draft: Entry) => void,
      ) {
        const next = yield* currentEntry(sessionID)
        const before = JSON.stringify(next)
        fn(next)
        if (next.info.steer.length === 0) next.blockedSteers = false
        next.info.blockedSteers = next.blockedSteers
        if (before === JSON.stringify(next)) return cloneInfo(next.info)
        return yield* persist(sessionID, next)
      })

      const add = Effect.fn("SessionPending.add")(function* (input: z.infer<typeof AddInput>) {
        if (input.lane === "steer") {
          const currentStatus = yield* status.get(input.sessionID)
          if (currentStatus.type === "idle") throw new Error("Cannot move to steer without an active run")
        }
        return yield* mutate(input.sessionID, (draft) => {
          laneList(draft.info, input.lane).push({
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
          if (draft.info.editing) throw new Error("Cannot delete pending items while editing")
          const removed = removeItem(draft.info, input.itemID)
          if (!removed) throw new Error("Pending item not found")
        })
      })

      const moveUp = Effect.fn("SessionPending.moveUp")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.info.editing) throw new Error("Cannot reorder pending items while editing")
          const list = [draft.info.steer, draft.info.queue].find((lane) => lane.some((item) => item.id === input.itemID))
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
          if (draft.info.editing) throw new Error("Cannot reorder pending items while editing")
          const list = [draft.info.steer, draft.info.queue].find((lane) => lane.some((item) => item.id === input.itemID))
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
          if (draft.info.editing) throw new Error("Cannot move pending items while editing")
          const item = removeItem(draft.info, input.itemID)
          if (!item) throw new Error("Pending item not found")
          item.lane = input.lane
          item.time.updated = Date.now()
          const target = laneList(draft.info, input.lane)
          if (input.lane === "queue") target.unshift(item)
          else target.push(item)
        })
      })

      const startEdit = Effect.fn("SessionPending.startEdit")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.info.editing && draft.info.editing !== input.itemID)
            throw new Error("Another pending item is already being edited")
          const item = [...draft.info.steer, ...draft.info.queue].find((entry) => entry.id === input.itemID)
          if (!item) throw new Error("Pending item not found")
          draft.info.editing = input.itemID
          draft.info.paused = true
        })
      })

      const commitEdit = Effect.fn("SessionPending.commitEdit")(function* (input: z.infer<typeof CommitEditInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.info.editing !== input.itemID) throw new Error("Pending item is not being edited")
          const item = [...draft.info.steer, ...draft.info.queue].find((entry) => entry.id === input.itemID)
          if (!item) throw new Error("Pending item not found")
          item.draft = structuredClone(input.draft)
          item.time.updated = Date.now()
          draft.info.editing = undefined
          draft.info.paused = true
        })
      })

      const cancelEdit = Effect.fn("SessionPending.cancelEdit")(function* (input: z.infer<typeof ItemInput>) {
        return yield* mutate(input.sessionID, (draft) => {
          if (draft.info.editing !== input.itemID) throw new Error("Pending item is not being edited")
          if (![...draft.info.steer, ...draft.info.queue].some((entry) => entry.id === input.itemID)) {
            throw new Error("Pending item not found")
          }
          draft.info.editing = undefined
          draft.info.paused = true
        })
      })

      const pause = Effect.fn("SessionPending.pause")(function* (
        sessionID: SessionID,
        options?: { blockSteers?: boolean },
      ) {
        return yield* mutate(sessionID, (draft) => {
          draft.info.paused = true
          if (options?.blockSteers && draft.info.steer.length > 0) draft.blockedSteers = true
        })
      })

      const resume = Effect.fn("SessionPending.resume")(function* (sessionID: SessionID) {
        return yield* mutate(sessionID, (draft) => {
          if (draft.info.editing) throw new Error("Cannot resume while editing a pending item")
          if (draft.blockedSteers) throw new Error("Resolve steer items before resuming")
          draft.info.paused = false
        })
      })

      const moveAllSteersToQueue = Effect.fn("SessionPending.moveAllSteersToQueue")(function* (sessionID: SessionID) {
        return yield* mutate(sessionID, (draft) => {
          if (draft.info.editing) throw new Error("Cannot resolve steer items while editing")
          if (draft.info.steer.length === 0) return
          const moved = draft.info.steer.splice(0).map((item) => ({
            ...item,
            lane: "queue" as const,
            time: { ...item.time, updated: Date.now() },
          }))
          draft.info.queue.unshift(...moved)
        })
      })

      const takeSteer = Effect.fn("SessionPending.takeSteer")(function* (sessionID: SessionID) {
        let item: Item | undefined
        yield* mutate(sessionID, (draft) => {
          if (draft.info.paused || draft.info.editing || draft.info.steer.length === 0) return
          item = draft.info.steer.shift()
        })
        return item ? cloneItem(item) : undefined
      })

      const takeQueue = Effect.fn("SessionPending.takeQueue")(function* (sessionID: SessionID) {
        const currentStatus = yield* status.get(sessionID)
        let item: Item | undefined
        yield* mutate(sessionID, (draft) => {
          if (draft.info.paused || draft.info.editing || draft.info.queue.length === 0) return
          if (currentStatus.type === "idle" && draft.info.steer.length > 0) return
          item = draft.info.queue.shift()
        })
        return item ? cloneItem(item) : undefined
      })

      const restore = Effect.fn("SessionPending.restore")(function* (sessionID: SessionID, item: Item) {
        return yield* mutate(sessionID, (draft) => {
          const list = laneList(draft.info, item.lane)
          if (list.some((entry) => entry.id === item.id)) return
          list.unshift(cloneItem(item))
        })
      })

      const markSteersBlocked = Effect.fn("SessionPending.markSteersBlocked")(function* (sessionID: SessionID) {
        return yield* mutate(sessionID, (draft) => {
          if (draft.info.steer.length === 0) return
          draft.info.paused = true
          draft.blockedSteers = true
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
        markSteersBlocked,
      })
    }),
  )

  export const defaultLayer = layer.pipe(Layer.provideMerge(SessionStatus.defaultLayer), Layer.provide(Bus.layer))
}
