import { describe, expect } from "bun:test"
import { LLMClient, Model, type LLMClientShape, type LLMRequest } from "@opencode-ai/llm"
import * as OpenAIChat from "@opencode-ai/llm/protocols/openai-chat"
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Schema, Stream } from "effect"
import { mkdtemp, rm } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { pathToFileURL } from "url"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode-ai/core/effect/app-node-platform"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionPending } from "@opencode-ai/core/session/pending"
import { SessionRunner } from "@opencode-ai/core/session/runner"
import * as SessionRunnerLLM from "@opencode-ai/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode-ai/core/session/runner/model"
import { SessionPendingTable, SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { Config } from "@opencode-ai/core/config"
import { Instructions } from "@opencode-ai/core/instructions"
import { InstructionBuiltIns } from "@opencode-ai/core/instructions/builtins"
import { InstructionDiscovery } from "@opencode-ai/core/instruction-discovery"
import { Location } from "@opencode-ai/core/location"
import { McpGuidance } from "@opencode-ai/core/mcp/guidance"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PluginSupervisor } from "@opencode-ai/core/plugin/supervisor"
import { ReferenceGuidance } from "@opencode-ai/core/reference/guidance"
import { SkillGuidance } from "@opencode-ai/core/skill/guidance"
import { SkillV2 } from "@opencode-ai/core/skill"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { testEffect } from "./lib/effect"

const executionCalls: SessionV2.ID[] = []
const executionPrepareOptions: Array<{ readonly wakeActive?: boolean; readonly force?: boolean } | undefined> = []
const interruptCalls: SessionV2.ID[] = []
const wakeCalls: SessionV2.ID[] = []
let executionWakeEffect: (sessionID: SessionV2.ID) => Effect.Effect<void> = () => Effect.void
let executionPrepareEffect: (sessionID: SessionV2.ID) => Effect.Effect<Effect.Effect<void>> = () =>
  Effect.succeed(Effect.void)
const activeSessions = new Set<SessionV2.ID>()
const projectDirectory = AbsolutePath.make(process.cwd())
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    active: Effect.sync(() => new Set(activeSessions)),
    resume: (sessionID) =>
      Effect.sync(() => {
        executionCalls.push(sessionID)
      }),
    prepareResume: (sessionID, options) =>
      Effect.sync(() => {
        executionCalls.push(sessionID)
        executionPrepareOptions.push(options)
      }).pipe(Effect.andThen(Effect.suspend(() => executionPrepareEffect(sessionID)))),
    interrupt: (sessionID) =>
      Effect.sync(() => {
        interruptCalls.push(sessionID)
      }),
    wake: (sessionID) =>
      Effect.sync(() => {
        wakeCalls.push(sessionID)
      }).pipe(Effect.andThen(Effect.suspend(() => executionWakeEffect(sessionID)))),
    awaitIdle: () => Effect.void,
  }),
)
const testSkill = SkillV2.Info.make({
  id: SkillV2.ID.make("test"),
  name: SkillV2.Name.make("Test"),
  location: AbsolutePath.make("/skills/test/SKILL.md"),
  content: "Test skill guidance",
})
const skills = Layer.mock(SkillV2.Service, {
  list: () => Effect.succeed([testSkill]),
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [SessionExecution.node, execution],
      [SkillV2.node, skills],
    ],
  ),
)

const runnerRequests: LLMRequest[] = []
const runnerClient = Layer.succeed(
  LLMClient.Service,
  LLMClient.Service.of({
    prepare: () => Effect.die("unused"),
    stream: ((request: LLMRequest) => {
      runnerRequests.push(request)
      return Stream.empty
    }) as unknown as LLMClientShape["stream"],
    generate: () => Effect.die("unused"),
  }),
)
const runnerModel = Model.make({ id: "pending-race", provider: "test", route: OpenAIChat.route })
const runnerModels = SessionRunnerModel.layerWith(() => Effect.succeed(SessionRunnerModel.resolved(runnerModel)))
const runnerBuiltIns = Layer.mock(InstructionBuiltIns.Service, {
  load: () => Effect.succeed(Instructions.empty),
})
const runnerDiscovery = Layer.mock(InstructionDiscovery.Service, {
  load: () => Effect.succeed(Instructions.empty),
})
const runnerSkillGuidance = Layer.mock(SkillGuidance.Service, {
  load: () => Effect.succeed(Instructions.empty),
})
const runnerReferenceGuidance = Layer.mock(ReferenceGuidance.Service, {
  load: () => Effect.succeed(Instructions.empty),
})
const runnerMcpGuidance = Layer.mock(McpGuidance.Service, {
  load: () => Effect.succeed(Instructions.empty),
})
const runnerPermission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    assert: () => Effect.die("unused"),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)
const runnerConfig = Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))
let runnerPluginFlush: Effect.Effect<void> = Effect.void
const runnerPlugins = Layer.succeed(
  PluginSupervisor.Service,
  PluginSupervisor.Service.of({ flush: Effect.suspend(() => runnerPluginFlush) }),
)
const runnerIt = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, AgentV2.node, SessionRunnerLLM.node]),
    [
      [LayerNodePlatform.llmClient, runnerClient],
      [PermissionV2.node, runnerPermission],
      [SessionRunnerModel.node, runnerModels],
      [InstructionBuiltIns.node, runnerBuiltIns],
      [InstructionDiscovery.node, runnerDiscovery],
      [Location.node, Location.boundNode({ directory: projectDirectory })],
      [SkillGuidance.node, runnerSkillGuidance],
      [ReferenceGuidance.node, runnerReferenceGuidance],
      [McpGuidance.node, runnerMcpGuidance],
      [Snapshot.node, Snapshot.noopLayer],
      [Config.node, runnerConfig],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
      [PluginSupervisor.node, runnerPlugins],
    ],
  ),
)
const sessionID = SessionV2.ID.make("ses_prompt_test")
const messageID = SessionMessage.ID.create()

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: projectDirectory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: projectDirectory,
      title: "test",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const admitted = (id: SessionMessage.ID) => Database.Service.use(({ db }) => SessionPending.find(db, id))
const admittedCount = Database.Service.use(({ db }) =>
  db
    .select()
    .from(SessionPendingTable)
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

const encodeMessage = Schema.encodeSync(SessionMessage.Info)
const assistantRow = (id: SessionMessage.ID, seq: number) => {
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(
    SessionMessage.Assistant.make({
      id,
      type: "assistant",
      agent: AgentV2.ID.make("build"),
      model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
      content: [],
      time: { created: DateTime.makeUnsafe(0) },
    }),
  )
  return { id, session_id: sessionID, type, seq, time_created: 0, data }
}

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

  it.effect("registers Resume as active before revert staging can acquire the lifecycle lock", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const boundary = yield* session.prompt({ sessionID, text: "resume boundary", resume: false })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      yield* session.interrupt(sessionID)
      const release = yield* Deferred.make<void>()
      executionPrepareEffect = (id) =>
        Effect.sync(() => activeSessions.add(id)).pipe(
          Effect.as(Deferred.await(release).pipe(Effect.ensuring(Effect.sync(() => activeSessions.delete(id))))),
        )

      const resume = yield* session.resume(sessionID).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const failure = yield* session.revert.stage({ sessionID, messageID: boundary.id, files: false }).pipe(Effect.flip)

      expect(failure._tag).toBe("Session.BusyError")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(resume)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          executionPrepareEffect = () => Effect.succeed(Effect.void)
          activeSessions.delete(sessionID)
        }),
      ),
    ),
  )

  it.effect("resumes a paused skill activation even without pending inbox rows", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.interrupt(sessionID)
      executionCalls.length = 0

      yield* session.skill({ sessionID, skill: testSkill.id })

      expect((yield* session.pending(sessionID)).paused).toBe(false)
      expect(executionCalls).toEqual([sessionID])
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
      const before = yield* eventCount(EventV2.versionedType(SessionEvent.PendingPauseChanged.type, 1))

      yield* session.interrupt(SessionV2.ID.make("ses_missing"))
      expect(interruptCalls).toEqual([SessionV2.ID.make("ses_missing")])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.PendingPauseChanged.type, 1))).toBe(before)
    }),
  )

  it.effect("serializes Stop after a foreground wake and leaves delivery paused", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const reachedWake = yield* Deferred.make<void>()
      const releaseWake = yield* Deferred.make<void>()
      executionWakeEffect = () =>
        Deferred.succeed(reachedWake, undefined).pipe(Effect.andThen(Deferred.await(releaseWake)))
      wakeCalls.length = 0
      interruptCalls.length = 0

      const prompt = yield* session
        .prompt({ sessionID, text: "Wake before Stop" })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reachedWake)
      const stop = yield* session.interrupt(sessionID).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(interruptCalls).toEqual([])

      yield* Deferred.succeed(releaseWake, undefined)
      yield* Fiber.join(prompt)
      yield* Fiber.join(stop)

      expect(wakeCalls).toEqual([sessionID])
      expect(interruptCalls).toEqual([sessionID])
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: true,
        items: [{ delivery: "queue", data: { text: "Wake before Stop" } }],
      })
    }).pipe(Effect.ensuring(Effect.sync(() => (executionWakeEffect = () => Effect.void)))),
  )

  it.effect("keeps prompt-only admission unchanged without synthetic context", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      const message = yield* session.prompt({
        sessionID,
        text: "Fix the failing tests",
        resume: false,
      })

      expect(message.data.text).toBe("Fix the failing tests")
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: false,
        items: [{ id: message.id, type: "user", data: { text: "Fix the failing tests" }, delivery: "steer" }],
      })
      expect(yield* admitted(message.id)).toMatchObject({
        id: message.id,
        sessionID,
        type: "user",
        data: { text: "Fix the failing tests" },
        delivery: "steer",
      })
    }),
  )

  it.effect("atomically resumes synthetic context before its prompt while paused", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const contextID = SessionMessage.ID.make("msg_editor_context_paused")
      const promptID = SessionMessage.ID.make("msg_editor_prompt_paused")
      yield* session.interrupt(sessionID)
      wakeCalls.length = 0

      const prompt = yield* session.prompt({
        id: promptID,
        sessionID,
        text: "Explain this selection",
        synthetic: {
          id: contextID,
          text: "Selected editor context",
          description: "editor selection",
        },
      })

      expect(prompt.id).toBe(promptID)
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: false,
        items: [{ id: promptID, type: "user", data: { text: "Explain this selection" }, delivery: "steer" }],
      })
      expect(yield* SessionPending.find(db, contextID)).toMatchObject({
        id: contextID,
        type: "synthetic",
        promptID,
        data: { text: "Selected editor context" },
      })
      expect(wakeCalls).toEqual([sessionID])

      yield* SessionPending.promoteSteers(db, events, sessionID)
      expect(
        (yield* session.messages({ sessionID, order: "asc" })).map((message) => ({
          type: message.type,
          text: message.type === "user" || message.type === "synthetic" ? message.text : undefined,
        })),
      ).toEqual([
        { type: "synthetic", text: "Selected editor context" },
        { type: "user", text: "Explain this selection" },
      ])
    }),
  )

  it.effect("preserves an explicit queue lane when admitting a prompt resumes pending delivery", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({ sessionID, text: "Queue first", delivery: "queue", resume: false })
      yield* session.interrupt(sessionID)
      wakeCalls.length = 0

      const second = yield* session.prompt({ sessionID, text: "Queue second", delivery: "queue" })

      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: false,
        items: [
          { id: first.id, delivery: "queue" },
          { id: second.id, delivery: "queue" },
        ],
      })
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("preserves an explicit queue lane for compound prompt admission while paused", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      const contextID = SessionMessage.ID.make("msg_editor_context_explicit_queue")
      yield* session.interrupt(sessionID)

      const prompt = yield* session.prompt({
        id: SessionMessage.ID.make("msg_editor_prompt_explicit_queue"),
        sessionID,
        text: "Queue this selection",
        delivery: "queue",
        synthetic: { id: contextID, text: "Queued selection" },
      })

      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: false,
        items: [{ id: prompt.id, delivery: "queue" }],
      })
      expect(yield* SessionPending.find(db, contextID)).toMatchObject({ promptID: prompt.id, delivery: "queue" })
    }),
  )

  it.effect("keeps paired synthetic context ordered and paused when resume is false", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      const contextID = SessionMessage.ID.make("msg_editor_context_queued")
      const promptID = SessionMessage.ID.make("msg_editor_prompt_queued")
      yield* session.interrupt(sessionID)
      wakeCalls.length = 0

      yield* session.prompt({
        id: promptID,
        sessionID,
        text: "Queue this question",
        synthetic: { id: contextID, text: "Queued editor context" },
        resume: false,
      })

      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: true,
        items: [{ id: promptID, type: "user", data: { text: "Queue this question" }, delivery: "queue" }],
      })
      expect(yield* SessionPending.find(db, contextID)).toMatchObject({ promptID, delivery: "queue" })
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("reconciles an exact context prompt retry before and after compound promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const contextID = SessionMessage.ID.make("msg_editor_context_retry")
      const promptID = SessionMessage.ID.make("msg_editor_prompt_retry")
      const input = {
        id: promptID,
        sessionID,
        text: "Retry this question",
        delivery: "queue" as const,
        synthetic: { id: contextID, text: "Retry editor context" },
        resume: false,
      }

      const admitted = yield* session.prompt(input)
      const retried = yield* session.prompt(input)

      expect(retried).toEqual(admitted)
      expect((yield* session.pending(sessionID)).items).toMatchObject([{ id: promptID, type: "user" }])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputAdmitted.type, 1))).toBe(2)

      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* session.messages({ sessionID, order: "asc" })).toMatchObject([
        { id: contextID, type: "synthetic", text: "Retry editor context" },
        { id: promptID, type: "user", text: "Retry this question" },
      ])
      expect((yield* session.pending(sessionID)).items).toEqual([])

      expect(yield* session.prompt(input)).toEqual(admitted)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputAdmitted.type, 1))).toBe(2)
    }),
  )

  it.effect("rolls back synthetic context when paired prompt admission fails", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const contextID = SessionMessage.ID.make("msg_editor_context_rollback")
      const promptID = SessionMessage.ID.make("msg_editor_prompt_rollback")
      yield* events.project(SessionEvent.InputAdmitted, (event) =>
        event.data.inputID === promptID ? Effect.die("prompt admission failed") : Effect.void,
      )

      const exit = yield* session
        .prompt({
          id: promptID,
          sessionID,
          text: "Do not admit partially",
          synthetic: { id: contextID, text: "Rollback editor context" },
          resume: false,
        })
        .pipe(Effect.exit)

      expect(String(exit)).toContain("prompt admission failed")
      expect(yield* admitted(contextID)).toBeUndefined()
      expect(yield* admitted(promptID)).toBeUndefined()
      expect(yield* session.pending(sessionID)).toMatchObject({ paused: false, items: [] })
    }),
  )

  it.effect("commits a staged revert before admitting a new prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service

      const boundary = yield* session.prompt({
        sessionID,
        text: "boundary",
        resume: false,
      })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      const stale = SessionMessage.ID.make("msg_stale_assistant")
      yield* db.insert(SessionMessageTable).values(assistantRow(stale, 100)).run().pipe(Effect.orDie)
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        revert: { messageID: boundary.id, files: [] },
      })
      expect((yield* session.get(sessionID)).revert?.messageID).toBe(boundary.id)

      yield* session.prompt({ sessionID, text: "after revert", resume: false })

      expect((yield* session.get(sessionID)).revert).toBeUndefined()
      expect(
        (yield* db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).all().pipe(Effect.orDie)).map(
          (row) => row.id,
        ),
      ).not.toContainAnyValues([boundary.id, stale])
      expect(yield* SessionPending.find(db, boundary.id)).toBeUndefined()
    }),
  )

  it.effect("serializes prompt admission after a concurrently staged revert", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const boundary = yield* session.prompt({ sessionID, text: "boundary", resume: false })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      const stageStarted = yield* Deferred.make<void>()
      const releaseStage = yield* Deferred.make<void>()
      yield* events.listen((event) =>
        event.type === SessionEvent.RevertEvent.Staged.type
          ? Deferred.succeed(stageStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseStage)))
          : Effect.void,
      )

      const stage = yield* SessionPending.withLifecycleLock(
        sessionID,
        events
          .publish(SessionEvent.RevertEvent.Staged, {
            sessionID,
            revert: { messageID: boundary.id, files: [] },
          })
          .pipe(Effect.asVoid),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(stageStarted)
      const prompt = yield* session
        .prompt({ sessionID, text: "after concurrent revert", resume: false })
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(prompt.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(releaseStage, undefined)
      yield* Fiber.join(stage)
      const admitted = yield* Fiber.join(prompt)

      expect((yield* session.get(sessionID)).revert).toBeUndefined()
      expect(yield* SessionPending.find(db, admitted.id)).toMatchObject({ data: { text: "after concurrent revert" } })
      expect(yield* SessionPending.find(db, boundary.id)).toBeUndefined()
    }),
  )

  it.effect("keeps pending paused when a staged revert wins a concurrent Resume", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const boundary = yield* session.prompt({ sessionID, text: "boundary", resume: false })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      yield* session.interrupt(sessionID)
      const stageStarted = yield* Deferred.make<void>()
      const releaseStage = yield* Deferred.make<void>()
      yield* events.listen((event) =>
        event.type === SessionEvent.RevertEvent.Staged.type
          ? Deferred.succeed(stageStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseStage)))
          : Effect.void,
      )

      const stage = yield* SessionPending.withLifecycleLock(
        sessionID,
        events
          .publish(SessionEvent.RevertEvent.Staged, {
            sessionID,
            revert: { messageID: boundary.id, files: [] },
          })
          .pipe(Effect.asVoid),
      ).pipe(Effect.forkChild)
      yield* Deferred.await(stageStarted)
      const resume = yield* session.resumePending(sessionID).pipe(Effect.exit, Effect.forkChild)
      yield* Effect.yieldNow
      expect(resume.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(releaseStage, undefined)
      yield* Fiber.join(stage)
      const exit = yield* Fiber.join(resume)

      expect(Exit.isFailure(exit)).toBeTrue()
      expect(yield* session.pending(sessionID)).toMatchObject({ paused: true })
      expect((yield* session.get(sessionID)).revert?.messageID).toBe(boundary.id)
    }),
  )

  it.effect("holds synthetic input behind a staged revert and discards it when committed", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const boundary = yield* session.prompt({
        sessionID,
        text: "boundary",
        resume: false,
      })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        revert: { messageID: boundary.id, files: [] },
      })
      wakeCalls.length = 0

      const completion = yield* session.synthetic({ sessionID, text: "stale completion" })

      expect(wakeCalls).toEqual([])
      expect(yield* SessionPending.find(db, completion.id)).toMatchObject({ type: "synthetic" })

      yield* session.interrupt(sessionID)
      const resumeError = yield* Effect.flip(session.resumePending(sessionID))

      expect(resumeError._tag).toBe("Session.BusyError")
      expect(wakeCalls).toEqual([])
      expect(yield* session.pending(sessionID)).toMatchObject({ paused: true })

      yield* session.revert.commit(sessionID)

      expect(yield* SessionPending.find(db, completion.id)).toBeUndefined()
    }),
  )

  it.effect("resolves attachment MIME before admission", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const uri =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="

      const message = yield* session.prompt({
        sessionID,
        text: "Inspect this image",
        files: [{ uri, name: "image.png", mention: { start: 8, end: 17, text: "[Image 1]" } }],
        resume: false,
      })

      expect(message.data.files).toEqual([
        {
          data: uri.slice(uri.indexOf(",") + 1),
          mime: "image/png",
          source: { type: "inline" },
          name: "image.png",
          mention: { start: 8, end: 17, text: "[Image 1]" },
        },
      ])
      const stored = yield* admitted(message.id)
      expect(stored?.type).toBe("user")
      if (stored?.type === "user") expect(stored.data.files).toEqual(message.data.files)
    }),
  )

  it.effect("materializes selected source file content", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const directory = import.meta.dir
      const source = path.join(directory, "session-prompt.test.ts")
      const sourceUri = pathToFileURL(source)
      sourceUri.searchParams.set("start", "1")
      sourceUri.searchParams.set("end", "1")

      const message = yield* session.prompt({
        sessionID,
        text: "Inspect this",
        files: [{ uri: sourceUri.href, name: "main.ts" }],
        resume: false,
      })

      expect(message.data.files).toHaveLength(1)
      expect(message.data.files?.[0]).toMatchObject({
        mime: "text/plain",
        source: { type: "uri", uri: sourceUri.href },
        name: "main.ts",
      })
      expect(
        Buffer.from(message.data.files?.[0]?.data ?? "", "base64")
          .toString("utf8")
          .replace(/\r$/, ""),
      ).toBe('import { describe, expect } from "bun:test"')
    }),
  )

  it.effect("materializes directories as directory attachments", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const uri = pathToFileURL(import.meta.dir).href

      const message = yield* session.prompt({
        sessionID,
        text: "Inspect this",
        files: [{ uri, name: "source" }],
        resume: false,
      })

      expect(message.data.files).toHaveLength(1)
      expect(message.data.files?.[0]).toMatchObject({
        mime: "application/x-directory",
        source: { type: "uri", uri },
        name: "source",
      })
      expect(Buffer.from(message.data.files?.[0]?.data ?? "", "base64").toString("utf8")).toContain(
        "session-prompt.test.ts",
      )
    }),
  )

  it.effect("materializes local image content before admission", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(path.join(tmpdir(), "opencode-session-prompt-"))),
        (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
      )
      const source = path.join(directory, "image.png")
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      )
      yield* Effect.promise(() => Bun.write(source, bytes))

      const message = yield* session.prompt({
        sessionID,
        text: "Inspect this image",
        files: [{ uri: pathToFileURL(source).href }],
        resume: false,
      })

      expect(message.data.files).toEqual([
        {
          data: bytes.toString("base64"),
          mime: "image/png",
          source: { type: "uri", uri: pathToFileURL(source).href },
          name: "image.png",
        },
      ])
      const stored = yield* admitted(message.id)
      expect(stored?.type === "user" ? stored.data.files : undefined).toEqual(message.data.files)
    }),
  )

  it.effect("sniffs data URL content instead of trusting its declared MIME", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const uri = `data:video/mp2t;base64,${Buffer.from("export const value = 1\n").toString("base64")}`

      const message = yield* session.prompt({
        sessionID,
        text: "Inspect this",
        files: [{ uri, name: "main.ts" }],
        resume: false,
      })

      expect(message.data.files).toEqual([
        {
          data: Buffer.from("export const value = 1\n").toString("base64"),
          mime: "text/plain",
          source: { type: "inline" },
          name: "main.ts",
        },
      ])
    }),
  )

  it.effect("rejects malformed base64 data URLs", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const uri = "data:image/png;base64,not-base64"

      const error = yield* session
        .prompt({
          sessionID,
          text: "Inspect this",
          files: [{ uri, name: "image.png" }],
          resume: false,
        })
        .pipe(Effect.flip)

      expect(error).toMatchObject({
        _tag: "Session.AttachmentError",
        uri,
        message: "Invalid attachment data URL",
      })
    }),
  )

  it.effect("streams durable Session events after an aggregate sequence", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const publicEvents = (input: { sessionID: SessionV2.ID; after?: number }) =>
        session
          .log({ ...input, follow: true })
          .pipe(Stream.filter((item): item is SessionEvent.DurableEvent => !EventV2.isSynced(item)))
      const fiber = yield* publicEvents({ sessionID }).pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* session.prompt({ sessionID, text: "First", resume: false })
      yield* session.prompt({ sessionID, text: "Second", resume: false })
      yield* SessionPending.promoteSteers(db, events, sessionID)
      const streamed = Array.from(yield* Fiber.join(fiber))

      expect(streamed.map((event): [number | undefined, string] => [event.durable?.seq, event.type])).toEqual([
        [0, "session.input.admitted"],
        [1, "session.input.admitted"],
        [2, "session.input.promoted"],
        [3, "session.input.promoted"],
      ])
      expect(
        Array.from(
          yield* publicEvents({ sessionID, after: streamed[0].durable?.seq }).pipe(Stream.take(1), Stream.runCollect),
        ).map((event): [number | undefined, string] => [event.durable?.seq, event.type]),
      ).toEqual([[1, "session.input.admitted"]])
    }),
  )

  it.effect("resumes through a recorded message without appending another prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const message = yield* session.prompt({
        sessionID,
        text: "Fix the failing tests",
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
      const input = { sessionID, text: "Fix the failing tests", resume: false }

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
        text: "Fix the failing tests",
        resume: false,
      }

      const first = yield* session.prompt(input)
      const retried = yield* session.prompt(input)

      expect(retried).toEqual(first)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("keeps an exact retry paused after Stop without mutating durable state", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        text: "Retry after Stop",
        resume: false,
      }
      yield* session.prompt(input)
      yield* session.interrupt(sessionID)
      wakeCalls.length = 0

      const retried = yield* session.prompt({ ...input, resume: true })

      expect(retried).toMatchObject({ id: messageID, delivery: "queue", data: { text: input.text } })
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: true,
        items: [{ id: messageID, delivery: "queue", data: { text: input.text } }],
      })
      expect(wakeCalls).toEqual([])

      const failure = yield* session.prompt({ ...input, text: "Conflicting retry", resume: true }).pipe(Effect.flip)
      expect(failure._tag).toBe("Session.PromptConflictError")
      expect((yield* session.pending(sessionID)).paused).toBe(true)
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("wakes execution when an exact prompt retry recovers a committed message", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        text: "Recover committed prompt",
        resume: false,
      }
      const first = yield* session.prompt(input)
      wakeCalls.length = 0

      const retried = yield* session.prompt({ ...input, resume: true })

      expect(retried).toEqual(first)
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("reconciles a promoted retry with the delivery demoted by Stop", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const input = { id: messageID, sessionID, text: "Demoted before promotion", resume: false }
      yield* session.prompt(input)
      yield* session.interrupt(sessionID)
      yield* session.resumePending(sessionID)
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)

      const retried = yield* session.prompt({ ...input, delivery: "queue" })

      expect(retried).toMatchObject({ id: messageID, delivery: "queue", data: { text: input.text } })
    }),
  )

  it.effect("preserves promoted selection through exact retry and fork", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const firstInput = {
        id: SessionMessage.ID.make("msg_selected_fork_first"),
        sessionID,
        text: "Use the reviewer",
        selection: {
          agent: AgentV2.ID.make("reviewer"),
          model: {
            id: ModelV2.ID.make("model-b"),
            providerID: ProviderV2.ID.make("provider"),
            variant: ModelV2.VariantID.make("high"),
          },
        },
        delivery: "queue" as const,
        resume: false,
      }
      const secondInput = {
        id: SessionMessage.ID.make("msg_selected_fork_second"),
        sessionID,
        text: "Return to build",
        selection: {
          agent: AgentV2.ID.make("build"),
          model: { id: ModelV2.ID.make("model-c"), providerID: ProviderV2.ID.make("provider") },
        },
        delivery: "queue" as const,
        resume: false,
      }

      const first = yield* session.prompt(firstInput)
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* session.prompt(firstInput)).toEqual(first)
      yield* session.prompt(secondInput)
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)

      const forked = yield* session.fork({ sessionID, messageID: first.id })

      expect(forked).toMatchObject({ agent: "reviewer", model: firstInput.selection.model })
      expect(yield* session.get(sessionID)).toMatchObject({ agent: "build", model: secondInput.selection.model })
    }),
  )

  it.effect("rejects reuse of one ID with a different prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      yield* session.prompt({
        sessionID,
        id: messageID,
        text: "Fix the failing tests",
      })
      const failure = yield* session
        .prompt({
          sessionID,
          id: messageID,
          text: "Delete the failing tests",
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
        text: "Fix the failing tests",
        resume: false,
      })
      const failure = yield* session
        .prompt({
          id: messageID,
          sessionID,
          text: "Fix the failing tests",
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
        text: "Fix the failing tests",
        resume: false,
      }

      const messages = yield* Effect.all([session.prompt(input), session.prompt(input)], { concurrency: "unbounded" })

      expect(messages[1]).toEqual(messages[0])
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputAdmitted.type, 1))).toBe(1)
    }),
  )

  it.effect("promotes one message once under concurrent promotion attempts", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({
        id: messageID,
        sessionID,
        text: "Promote once",
        resume: false,
      })

      yield* Effect.all(
        [SessionPending.promoteSteers(db, events, sessionID), SessionPending.promoteSteers(db, events, sessionID)],
        { concurrency: "unbounded" },
      )

      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputPromoted.type, 1))).toBe(1)
      expect(yield* admitted(messageID)).toBeUndefined()
      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: messageID, type: "user", text: "Promote once" },
      ])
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
        text: "Replay pending",
        resume: false,
      })
      const syntheticID = SessionMessage.ID.create()
      yield* session.synthetic({ id: syntheticID, sessionID, text: "Replay synthetic", resume: false })
      const recorded = yield* db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
        .pipe(Effect.orDie)

      yield* events.remove(sessionID)
      yield* db
        .delete(SessionPendingTable)
        .where(eq(SessionPendingTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* db
        .delete(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.replayAll(
        recorded.map((event) => ({
          id: event.id,
          created: DateTime.makeUnsafe(event.created),
          aggregateID: event.aggregate_id,
          seq: event.seq,
          type: event.type,
          data: event.data,
        })),
      )

      expect(yield* admitted(messageID)).toMatchObject({
        id: messageID,
        type: "user",
        data: { text: "Replay pending" },
      })
      expect(yield* admitted(syntheticID)).toMatchObject({
        id: syntheticID,
        type: "synthetic",
        data: { text: "Replay synthetic" },
      })
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(wakeCalls).toEqual([])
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
          directory: projectDirectory,
          title: "other",
          version: "test",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* session.prompt({ id: messageID, sessionID, text: "Fix the failing tests", resume: false })
      const failure = yield* session
        .prompt({ id: messageID, sessionID: other, text: "Fix the failing tests", resume: false })
        .pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID: other, messageID })
    }),
  )

  it.effect("rejects a prompt ID already used by visible Session history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service
      const {
        id: _,
        type,
        ...data
      } = encodeMessage({
        id: messageID,
        type: "synthetic",
        text: "Existing history",
        time: { created: DateTime.makeUnsafe(0) },
      })
      yield* db
        .insert(SessionMessageTable)
        .values({ id: messageID, session_id: sessionID, type, seq: 0, time_created: 0, data })
        .run()
        .pipe(Effect.orDie)

      const failure = yield* session
        .prompt({
          id: messageID,
          sessionID,
          text: "Conflicting prompt",
          resume: false,
        })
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

      yield* session.prompt({ sessionID, text: "Run by default" })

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
        text: "Run explicitly",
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

      yield* session.prompt({ sessionID, text: "Do not run", resume: false })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("treats prompt metadata as durable retry identity", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        id: messageID,
        sessionID,
        text: "Deploy",
        metadata: { source: "api" },
        resume: false,
      }

      const first = yield* session.prompt(input)
      const retried = yield* session.prompt(input)
      const failure = yield* session.prompt({ ...input, metadata: { source: "plugin" } }).pipe(Effect.flip)

      expect(retried).toEqual(first)
      expect(first.data.metadata).toEqual({ source: "api" })
      expect(failure._tag).toBe("Session.PromptConflictError")
    }),
  )

  it.effect("queues background input admitted while pending delivery is paused", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      yield* session.interrupt(sessionID)
      wakeCalls.length = 0

      const input = yield* session.synthetic({ sessionID, text: "Background completion after Stop" })

      expect(input.delivery).toBe("queue")
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: true,
        items: [{ id: input.id, type: "synthetic", delivery: "queue" }],
      })
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("durably admits synthetic input before transcript promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service

      const input = yield* session.synthetic({
        id: messageID,
        sessionID,
        text: "Background work completed",
        description: "shell completion",
        metadata: { job: "shell" },
        resume: false,
      })

      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admitted(input.id)).toMatchObject({
        type: "synthetic",
        sessionID,
        delivery: "steer",
        data: {
          text: "Background work completed",
          description: "shell completion",
          metadata: { job: "shell" },
        },
      })

      yield* SessionPending.promoteSteers(db, events, sessionID)

      expect(yield* session.messages({ sessionID })).toMatchObject([
        {
          id: messageID,
          type: "synthetic",
          text: "Background work completed",
          description: "shell completion",
          metadata: { job: "shell" },
        },
      ])
    }),
  )

  it.effect("reconciles exact synthetic retries and rejects conflicting reuse", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const database = yield* Database.Service
      const input = { id: messageID, sessionID, text: "Completed", resume: false }

      const entries = yield* Effect.all([session.synthetic(input), session.synthetic(input)], {
        concurrency: "unbounded",
      })
      yield* SessionPending.promoteSteers(database.db, events, sessionID)
      const promotedRetry = yield* session.synthetic(input)
      const failure = yield* session.synthetic({ ...input, text: "Different completion" }).pipe(Effect.flip)

      expect(entries[1]).toEqual(entries[0])
      expect(promotedRetry).toMatchObject({ id: messageID, type: "synthetic", data: { text: "Completed" } })
      expect(failure).toMatchObject({ _tag: "Session.SyntheticConflictError", sessionID, inputID: messageID })
      expect(yield* admittedCount).toBe(0)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputAdmitted.type, 1))).toBe(1)
    }),
  )

  it.effect("keeps synthetic queue input pending until the queue boundary", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service

      const input = yield* session.synthetic({
        sessionID,
        text: "Queued completion",
        delivery: "queue",
        resume: false,
      })

      expect(input.delivery).toBe("queue")
      expect(yield* SessionPending.promoteSteers(db, events, sessionID)).toBe(0)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: input.id, type: "synthetic", text: "Queued completion" },
      ])
    }),
  )

  it.effect("promotes prompt and synthetic steers in admission order", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service

      yield* session.prompt({
        sessionID,
        text: "First prompt",
        resume: false,
      })
      yield* session.synthetic({ sessionID, text: "Background completion", resume: false })
      yield* session.prompt({
        sessionID,
        text: "Second prompt",
        resume: false,
      })

      yield* SessionPending.promoteSteers(db, events, sessionID)

      expect(
        (yield* session.messages({ sessionID, order: "asc" })).map((message) =>
          message.type === "user" || message.type === "synthetic" ? message.text : message.type,
        ),
      ).toEqual(["First prompt", "Background completion", "Second prompt"])
    }),
  )

  it.effect("rolls back every Steer when a later promotion projector fails", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const first = yield* session.prompt({ sessionID, text: "First steer", resume: false })
      const second = yield* session.prompt({ sessionID, text: "Second steer", resume: false })
      yield* events.project(SessionEvent.InputPromoted, (event) =>
        event.data.inputID === second.id ? Effect.die("second promotion failed") : Effect.void,
      )

      const exit = yield* SessionPending.promoteSteers(db, events, sessionID).pipe(Effect.exit)

      expect(String(exit)).toContain("second promotion failed")
      expect((yield* session.pending(sessionID)).items.map((item) => item.id)).toEqual([first.id, second.id])
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputPromoted.type, 1))).toBe(0)
    }),
  )
})

describe("SessionV2.pending", () => {
  it.effect("fails for an unknown session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      expect(yield* session.pending(SessionV2.ID.make("ses_missing")).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.NotFoundError",
      })
    }),
  )

  it.effect("lists admitted work in admission order until promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service

      const first = yield* session.prompt({ sessionID, text: "First steer", resume: false })
      const queued = yield* session.synthetic({
        sessionID,
        text: "Queued completion",
        delivery: "queue",
        resume: false,
      })
      const second = yield* session.prompt({ sessionID, text: "Second steer", resume: false })

      expect((yield* session.pending(sessionID)).items).toMatchObject([
        { id: first.id, type: "user", delivery: "steer" },
        { id: queued.id, type: "synthetic", delivery: "queue" },
        { id: second.id, type: "user", delivery: "steer" },
      ])

      yield* SessionPending.promoteSteers(db, events, sessionID)
      expect((yield* session.pending(sessionID)).items).toMatchObject([{ id: queued.id, type: "synthetic" }])

      yield* SessionPending.promoteNextQueued(db, events, sessionID)
      expect((yield* session.pending(sessionID)).items).toEqual([])
    }),
  )

  it.effect("lists an unhandled compaction barrier until it settles", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const { db } = yield* Database.Service

      const barrier = yield* session.compact({ sessionID })
      expect((yield* session.pending(sessionID)).items).toMatchObject([{ id: barrier.id, type: "compaction" }])

      yield* SessionPending.settleCompaction(db, { sessionID })
      expect((yield* session.pending(sessionID)).items).toEqual([])
    }),
  )

  it.effect("updates pending text and delivery before promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const queued = yield* session.prompt({
        sessionID,
        text: "Original queue",
        delivery: "queue",
        resume: false,
      })

      expect(
        (yield* session.updatePending({
          sessionID,
          messageID: queued.id,
          text: "Edited steer",
          delivery: "steer",
        })).items,
      ).toMatchObject([{ id: queued.id, data: { text: "Edited steer" }, delivery: "steer" }])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputUpdated.type, 1))).toBe(1)

      yield* SessionPending.promoteSteers(db, events, sessionID)

      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: queued.id, type: "user", text: "Edited steer" },
      ])
      expect(
        yield* session.updatePending({ sessionID, messageID: queued.id, text: "Too late" }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.MessageNotFoundError", messageID: queued.id })
      expect(
        yield* session
          .prompt({ id: queued.id, sessionID, text: "Original queue", delivery: "queue", resume: false })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.PromptConflictError", messageID: queued.id })
      expect(
        yield* session.prompt({ id: queued.id, sessionID, text: "Edited steer", delivery: "steer", resume: false }),
      ).toMatchObject({ id: queued.id, data: { text: "Edited steer" }, delivery: "steer" })
    }),
  )

  it.effect("keeps paused inputs queued and repeated Stop restores the invariant", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const queued = yield* session.prompt({
        sessionID,
        text: "Stay queued",
        delivery: "queue",
        resume: false,
      })
      yield* session.interrupt(sessionID)

      expect(
        (yield* session.updatePending({ sessionID, messageID: queued.id, delivery: "steer" })).items,
      ).toMatchObject([{ id: queued.id, delivery: "queue" }])

      yield* events.publish(SessionEvent.InputUpdated, {
        sessionID,
        inputID: queued.id,
        delivery: "steer",
      })
      expect((yield* session.pending(sessionID)).items).toMatchObject([{ id: queued.id, delivery: "steer" }])

      yield* session.interrupt(sessionID)
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: true,
        items: [{ id: queued.id, delivery: "queue" }],
      })
    }),
  )

  it.effect("rolls back foreground admission when atomic unpause projection fails", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const inputID = SessionMessage.ID.create()
      let fail = true
      yield* session.interrupt(sessionID)
      yield* events.project(SessionEvent.PendingPauseChanged, (event) =>
        !event.data.paused && fail ? Effect.die("unpause projection failed") : Effect.void,
      )
      wakeCalls.length = 0

      const defect = yield* session
        .prompt({ id: inputID, sessionID, text: "Foreground bypass" })
        .pipe(Effect.catchDefect(Effect.succeed))

      expect(String(defect)).toContain("unpause projection failed")
      expect(yield* session.pending(sessionID)).toMatchObject({ paused: true, items: [] })
      expect(wakeCalls).toEqual([])

      fail = false
      expect(yield* session.prompt({ id: inputID, sessionID, text: "Foreground bypass" })).toMatchObject({
        id: inputID,
        delivery: "steer",
      })
      expect(yield* session.pending(sessionID)).toMatchObject({
        paused: false,
        items: [{ id: inputID, delivery: "steer" }],
      })
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("rings an already unpaused execution with a non-forced pending resume", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionPrepareOptions.length = 0

      yield* session.resumePending(sessionID)

      expect(executionPrepareOptions).toEqual([{ force: false }])
    }),
  )

  it.effect("returns a coherent pending snapshot after an in-flight mutation commits", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const input = yield* session.prompt({ sessionID, text: "before", delivery: "queue", resume: false })
      const mutationStarted = yield* Deferred.make<void>()
      const releaseMutation = yield* Deferred.make<void>()
      yield* events.project(SessionEvent.InputUpdated, (event) =>
        event.data.inputID === input.id
          ? Deferred.succeed(mutationStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseMutation)))
          : Effect.void,
      )

      const mutation = yield* session
        .updatePending({ sessionID, messageID: input.id, text: "after" })
        .pipe(Effect.forkChild)
      yield* Deferred.await(mutationStarted)
      const snapshot = yield* session.pending(sessionID).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      expect(snapshot.pollUnsafe()).toBeUndefined()

      yield* Deferred.succeed(releaseMutation, undefined)
      expect(yield* Fiber.join(mutation)).toMatchObject({ items: [{ id: input.id, data: { text: "after" } }] })
      expect(yield* Fiber.join(snapshot)).toMatchObject({ items: [{ id: input.id, data: { text: "after" } }] })
    }),
  )

  it.effect("removes pending input durably and prevents message ID reuse", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = { id: messageID, sessionID, text: "Discard me", resume: false }

      yield* session.prompt(input)
      expect((yield* session.removePending({ sessionID, messageID })).items).toEqual([])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputRemoved.type, 1))).toBe(1)
      expect(yield* session.prompt(input).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.PromptConflictError",
        sessionID,
        messageID,
      })
      expect(yield* session.removePending({ sessionID, messageID }).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.MessageNotFoundError",
        messageID,
      })
    }),
  )

  it.effect("reorders complete pending snapshots only within delivery lanes", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const first = yield* session.prompt({ sessionID, text: "Queue first", delivery: "queue", resume: false })
      const steer = yield* session.prompt({ sessionID, text: "Steer", resume: false })
      const second = yield* session.prompt({ sessionID, text: "Queue second", delivery: "queue", resume: false })

      expect(
        yield* session.reorderPending({ sessionID, ids: [steer.id, second.id, first.id] }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.PendingInputConflictError", sessionID })
      expect(
        yield* session.reorderPending({ sessionID, ids: [first.id, first.id, steer.id] }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.PendingInputConflictError", sessionID })

      expect((yield* session.reorderPending({ sessionID, ids: [second.id, steer.id, first.id] })).items).toMatchObject([
        { id: second.id, delivery: "queue" },
        { id: steer.id, delivery: "steer" },
        { id: first.id, delivery: "queue" },
      ])
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.InputReordered.type, 1))).toBe(1)

      yield* SessionPending.promoteNextQueued(db, events, sessionID)
      expect(yield* session.messages({ sessionID })).toMatchObject([{ id: second.id, text: "Queue second" }])
    }),
  )

  it.effect("preserves selection through edit, Stop, Resume, reorder, and exact retry", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const selectionB = {
        agent: AgentV2.ID.make("reviewer"),
        model: {
          id: ModelV2.ID.make("model-b"),
          providerID: ProviderV2.ID.make("provider"),
          variant: ModelV2.VariantID.make("high"),
        },
      }
      const selectionC = {
        agent: AgentV2.ID.make("build"),
        model: { id: ModelV2.ID.make("model-c"), providerID: ProviderV2.ID.make("provider") },
      }
      const first = yield* session.prompt({
        id: SessionMessage.ID.make("msg_selection_preserved_first"),
        sessionID,
        text: "First steer",
        selection: selectionB,
        resume: false,
      })
      const second = yield* session.prompt({
        id: SessionMessage.ID.make("msg_selection_preserved_second"),
        sessionID,
        text: "Second queue",
        selection: selectionC,
        delivery: "queue",
        resume: false,
      })

      yield* session.interrupt(sessionID)
      yield* session.updatePending({ sessionID, messageID: first.id, text: "Edited first" })
      const reordered = yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })
      expect(reordered).toMatchObject({
        paused: true,
        items: [
          { id: second.id, delivery: "queue", data: { selection: selectionC } },
          { id: first.id, delivery: "queue", data: { text: "Edited first", selection: selectionB } },
        ],
      })

      const resumed = yield* session.resumePending(sessionID)
      expect(resumed).toMatchObject({
        paused: false,
        items: [
          { id: second.id, data: { selection: selectionC } },
          { id: first.id, data: { selection: selectionB } },
        ],
      })
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(
        yield* session.prompt({
          id: second.id,
          sessionID,
          text: "Second queue",
          selection: selectionC,
          delivery: "queue",
          resume: false,
        }),
      ).toMatchObject({ id: second.id, data: { selection: selectionC } })
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(
        yield* session.prompt({
          id: first.id,
          sessionID,
          text: "Edited first",
          selection: selectionB,
          delivery: "queue",
          resume: false,
        }),
      ).toMatchObject({ id: first.id, data: { selection: selectionB } })
      expect(
        yield* session
          .prompt({
            id: first.id,
            sessionID,
            text: "Edited first",
            selection: selectionC,
            delivery: "queue",
            resume: false,
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.PromptConflictError", messageID: first.id })
    }),
  )

  it.effect("reorders a hidden context and prompt as one pending item", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const first = yield* session.prompt({ sessionID, text: "Queue first", delivery: "queue", resume: false })
      const contextID = SessionMessage.ID.make("msg_reordered_context")
      const prompt = yield* session.prompt({
        id: SessionMessage.ID.make("msg_reordered_prompt"),
        sessionID,
        text: "Queue compound second",
        delivery: "queue",
        synthetic: { id: contextID, text: "Hidden reordered context" },
        resume: false,
      })

      expect(
        yield* session.reorderPending({ sessionID, ids: [contextID, prompt.id, first.id] }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "Session.PendingInputConflictError", sessionID })
      expect((yield* session.reorderPending({ sessionID, ids: [prompt.id, first.id] })).items).toMatchObject([
        { id: prompt.id, data: { text: "Queue compound second" } },
        { id: first.id, data: { text: "Queue first" } },
      ])

      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* session.messages({ sessionID, order: "asc" })).toMatchObject([
        { id: contextID, type: "synthetic", text: "Hidden reordered context" },
        { id: prompt.id, type: "user", text: "Queue compound second" },
      ])
      expect((yield* session.pending(sessionID)).items).toMatchObject([{ id: first.id }])
    }),
  )

  it.effect("removes hidden context only through its prompt root", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const contextID = SessionMessage.ID.make("msg_removed_context")
      const prompt = yield* session.prompt({
        id: SessionMessage.ID.make("msg_removed_context_prompt"),
        sessionID,
        text: "Remove this prompt",
        delivery: "queue",
        synthetic: { id: contextID, text: "Never execute this context alone" },
        resume: false,
      })

      expect(yield* session.removePending({ sessionID, messageID: contextID }).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.MessageNotFoundError",
        messageID: contextID,
      })
      expect((yield* session.removePending({ sessionID, messageID: prompt.id })).items).toEqual([])
      expect(yield* SessionPending.find(db, contextID)).toBeUndefined()
      expect(yield* SessionPending.promoteNextQueued(db, events, sessionID)).toBe(false)
      expect(yield* session.messages({ sessionID })).toEqual([])
    }),
  )

  it.effect("keeps compaction barriers fixed while reordering mutable inputs", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const first = yield* session.prompt({ sessionID, text: "Queue first", delivery: "queue", resume: false })
      const barrier = yield* session.compact({ sessionID })
      const second = yield* session.synthetic({
        sessionID,
        text: "Queue second",
        delivery: "queue",
        resume: false,
      })

      expect((yield* session.reorderPending({ sessionID, ids: [second.id, first.id] })).items).toMatchObject([
        { id: second.id },
        { id: barrier.id, type: "compaction" },
        { id: first.id },
      ])
      expect(yield* session.removePending({ sessionID, messageID: barrier.id }).pipe(Effect.flip)).toMatchObject({
        _tag: "Session.MessageNotFoundError",
        messageID: barrier.id,
      })
    }),
  )

  it.effect("serializes pending updates against queue promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const queued = yield* session.prompt({
        sessionID,
        text: "Original queue",
        delivery: "queue",
        resume: false,
      })

      const [mutation] = yield* Effect.all(
        [
          session
            .updatePending({ sessionID, messageID: queued.id, text: "Edited steer", delivery: "steer" })
            .pipe(Effect.catch(Effect.succeed)),
          SessionPending.promoteNextQueued(db, events, sessionID),
        ],
        { concurrency: "unbounded" },
      )
      const pending = yield* session.pending(sessionID)
      const messages = yield* session.messages({ sessionID })

      expect(pending.items.length + messages.filter((item) => item.id === queued.id).length).toBe(1)
      if (pending.items.length > 0)
        expect(pending.items).toMatchObject([{ id: queued.id, data: { text: "Edited steer" } }])
      if (messages.some((item) => item.id === queued.id))
        expect(mutation).toMatchObject({ _tag: "Session.MessageNotFoundError", messageID: queued.id })
    }),
  )
})

describe("SessionRunnerLLM pending eligibility", () => {
  runnerIt.effect("does not request an inputless forced turn when pending work disappears before promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) =>
        draft.update(AgentV2.defaultID, (agent) => {
          agent.mode = "primary"
        }),
      )
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const inputID = SessionMessage.ID.create()
      yield* SessionPending.admit(db, events, {
        id: inputID,
        sessionID,
        input: { type: "user", data: { text: "Remove before forced promotion" }, delivery: "queue" },
      })
      const reachedPromotion = yield* Deferred.make<void>()
      const releasePromotion = yield* Deferred.make<void>()
      runnerPluginFlush = Deferred.succeed(reachedPromotion, undefined).pipe(
        Effect.andThen(Deferred.await(releasePromotion)),
      )
      runnerRequests.length = 0

      const runner = yield* SessionRunner.Service
      const running = yield* runner.drain({ sessionID, force: true }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reachedPromotion)
      yield* SessionPending.remove(db, events, { id: inputID, sessionID })
      yield* Deferred.succeed(releasePromotion, undefined)
      yield* Fiber.join(running)

      expect(runnerRequests).toHaveLength(0)
      expect(yield* SessionPending.list(db, sessionID)).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => (runnerPluginFlush = Effect.void)))),
  )

  runnerIt.effect("prioritizes all steers over a queued boundary atomically", () =>
    Effect.gen(function* () {
      yield* setup
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const queuedID = SessionMessage.ID.create()
      const steerID = SessionMessage.ID.create()
      yield* SessionPending.admit(db, events, {
        id: queuedID,
        sessionID,
        input: { type: "user", data: { text: "queue later" }, delivery: "queue" },
      })
      yield* SessionPending.admit(db, events, {
        id: steerID,
        sessionID,
        input: { type: "user", data: { text: "steer now" }, delivery: "steer" },
      })

      expect(yield* SessionPending.promoteForTurn(db, events, sessionID, "queue")).toBe(1)
      expect((yield* SessionPending.list(db, sessionID)).map((item) => item.id)).toEqual([queuedID])
      const messages = yield* db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(messages.filter((item) => item.id === steerID)).toHaveLength(1)
      expect(messages.filter((item) => item.id === queuedID)).toHaveLength(0)

      expect(yield* SessionPending.promoteForTurn(db, events, sessionID, "queue")).toBe(1)
      expect(yield* SessionPending.list(db, sessionID)).toEqual([])
    }),
  )

  runnerIt.effect("applies only one unambiguous selection for co-promoted steers", () =>
    Effect.gen(function* () {
      yield* setup
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const current = () =>
        db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get().pipe(Effect.orDie)
      const initial = yield* current()
      const selectionB = {
        agent: AgentV2.ID.make("reviewer"),
        model: { id: ModelV2.ID.make("model-b"), providerID: ProviderV2.ID.make("provider") },
      }
      const selectionC = {
        agent: AgentV2.ID.make("build"),
        model: { id: ModelV2.ID.make("model-c"), providerID: ProviderV2.ID.make("provider") },
      }
      yield* SessionPending.admit(db, events, {
        id: SessionMessage.ID.create(),
        sessionID,
        input: { type: "user", data: { text: "Conflicting B", selection: selectionB }, delivery: "steer" },
      })
      yield* SessionPending.admit(db, events, {
        id: SessionMessage.ID.create(),
        sessionID,
        input: { type: "user", data: { text: "Conflicting C", selection: selectionC }, delivery: "steer" },
      })

      expect(yield* SessionPending.promoteSteers(db, events, sessionID)).toBe(2)
      expect(yield* current()).toMatchObject({ agent: initial?.agent, model: initial?.model })

      yield* SessionPending.admit(db, events, {
        id: SessionMessage.ID.create(),
        sessionID,
        input: { type: "user", data: { text: "Agreeing B one", selection: selectionB }, delivery: "steer" },
      })
      yield* SessionPending.admit(db, events, {
        id: SessionMessage.ID.create(),
        sessionID,
        input: { type: "user", data: { text: "Agreeing B two", selection: selectionB }, delivery: "steer" },
      })
      expect(yield* SessionPending.promoteSteers(db, events, sessionID)).toBe(2)
      expect(yield* current()).toMatchObject({ agent: selectionB.agent, model: selectionB.model })
    }),
  )

  runnerIt.effect("does not request an inputless turn when concurrent removal wins promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) =>
        draft.update(AgentV2.defaultID, (agent) => {
          agent.mode = "primary"
        }),
      )
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const inputID = SessionMessage.ID.create()
      yield* SessionPending.admit(db, events, {
        id: inputID,
        sessionID,
        input: { type: "user", data: { text: "Remove before promotion" }, delivery: "steer" },
      })
      const reachedPromotion = yield* Deferred.make<void>()
      const releasePromotion = yield* Deferred.make<void>()
      runnerPluginFlush = Deferred.succeed(reachedPromotion, undefined).pipe(
        Effect.andThen(Deferred.await(releasePromotion)),
      )
      runnerRequests.length = 0

      const runner = yield* SessionRunner.Service
      const running = yield* runner
        .drain({ sessionID, force: false })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reachedPromotion)
      yield* SessionPending.remove(db, events, { id: inputID, sessionID })
      yield* Deferred.succeed(releasePromotion, undefined)
      yield* Fiber.join(running)

      expect(runnerRequests).toHaveLength(0)
      expect(yield* SessionPending.list(db, sessionID)).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => (runnerPluginFlush = Effect.void)))),
  )

  runnerIt.effect("rechecks a concurrent lane mutation without an inputless turn", () =>
    Effect.gen(function* () {
      yield* setup
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) =>
        draft.update(AgentV2.defaultID, (agent) => {
          agent.mode = "primary"
        }),
      )
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const inputID = SessionMessage.ID.create()
      yield* SessionPending.admit(db, events, {
        id: inputID,
        sessionID,
        input: { type: "user", data: { text: "Move to queue" }, delivery: "steer" },
      })
      const reachedPromotion = yield* Deferred.make<void>()
      const releasePromotion = yield* Deferred.make<void>()
      runnerPluginFlush = Deferred.succeed(reachedPromotion, undefined).pipe(
        Effect.andThen(Deferred.await(releasePromotion)),
      )
      runnerRequests.length = 0

      const runner = yield* SessionRunner.Service
      const running = yield* runner
        .drain({ sessionID, force: false })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(reachedPromotion)
      yield* SessionPending.update(db, events, { id: inputID, sessionID, delivery: "queue" })
      yield* Deferred.succeed(releasePromotion, undefined)
      yield* Fiber.join(running)

      expect(runnerRequests).toHaveLength(1)
      expect(runnerRequests[0]?.messages.map((message) => message.role)).toContain("user")
      expect(yield* SessionPending.list(db, sessionID)).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => (runnerPluginFlush = Effect.void)))),
  )
})
