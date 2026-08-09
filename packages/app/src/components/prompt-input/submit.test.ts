import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test"
import type { Prompt } from "@/context/prompt"
import type { ModelSelection } from "@/context/local"

let createPromptSubmit: typeof import("./submit").createPromptSubmit

const createdClients: string[] = []
const createdSessions: string[] = []
const enabledAutoAccept: Array<{ sessionID: string; directory: string }> = []
const optimistic: Array<{
  directory?: string
  sessionID?: string
  message: {
    agent: string
    model: { providerID: string; modelID: string }
    variant?: string
  }
}> = []
const storedSessions: Record<string, Array<{ id: string; title?: string }>> = {}
const promoted: Array<{ directory: string; sessionID: string }> = []
const sentShell: string[] = []
const restoredPrompts: Prompt[] = []
const toasts: Array<{ title: string; description: string }> = []
const syncedDirectories: string[] = []
const promotedDrafts: Array<{ draftID: string; server: string; sessionId: string }> = []
const modernSessionDirectories = new Map<string, string>()
const modernPromptSeeded: boolean[] = []
const modernPromptDeliveries: Array<"steer" | "queue" | undefined> = []
const modernCommandDeliveries: Array<"steer" | "queue" | undefined> = []
const modernSessionGets: string[] = []
const modernInterrupts: string[] = []
const legacyAborts: string[] = []
const abortedBackends: Array<"v1" | "v2"> = []
let modernPromptError: Error | undefined
let modernCommandError: Error | undefined
let modernShellError: Error | undefined
let modernSessionGetError: unknown
let modernCommands: Array<{ name: string }> = []
let modernPromptBarrier: Promise<void> | undefined
let modernShellBarrier: Promise<void> | undefined

let params: { id?: string } = {}
let search: { draftId?: string } = {}
let selected = "/repo/worktree-a"
let variant: string | undefined
let modernWorking = false

let promptValue: Prompt = [{ type: "text", content: "ls", start: 0, end: 2 }]
const prompt = {
  ready: Object.assign(() => true, { promise: Promise.resolve(true) }),
  current: () => promptValue,
  cursor: () => 0,
  dirty: () => true,
  model: {
    current: () => undefined,
    set: () => undefined,
  },
  reset: () => undefined,
  set: (value: Prompt) => restoredPrompts.push(value),
  context: {
    add: () => undefined,
    remove: () => undefined,
    removeComment: () => undefined,
    updateComment: () => undefined,
    replaceComments: () => undefined,
    items: () => [],
  },
  capture: () => prompt,
}

const clientFor = (directory: string) => {
  createdClients.push(directory)
  return {
    session: {
      create: async () => {
        createdSessions.push(directory)
        return {
          data: {
            id: `session-${createdSessions.length}`,
            title: `New session ${createdSessions.length}`,
          },
        }
      },
      shell: async () => {
        sentShell.push(directory)
        return { data: undefined }
      },
      prompt: async () => ({ data: undefined }),
      promptAsync: async () => ({ data: undefined }),
      command: async () => ({ data: undefined }),
      abort: async (input: { sessionID: string }) => {
        legacyAborts.push(input.sessionID)
        return { data: undefined }
      },
    },
    worktree: {
      create: async () => ({ data: { directory: `${directory}/new` } }),
    },
  }
}

beforeAll(async () => {
  const rootClient = clientFor("/repo/main")

  mock.module("@solidjs/router", () => ({
    useNavigate: () => () => undefined,
    useParams: () => params,
    useLocation: () => ({}),
    useSearchParams: () => [search, () => undefined],
  }))

  mock.module("@opencode-ai/sdk/v2/client", () => ({
    createOpencodeClient: (input: { directory: string }) => {
      createdClients.push(input.directory)
      return clientFor(input.directory)
    },
  }))

  mock.module("@opencode-ai/ui/toast", () => ({
    Toast: { Region: () => null },
    showToast: (input: { title: string; description: string }) => {
      toasts.push(input)
      return 0
    },
  }))

  mock.module("@opencode-ai/core/util/encode", () => ({
    base64Encode: (value: string) => value,
  }))

  mock.module("@/context/local", () => ({
    useLocal: () => ({
      model: {
        current: () => ({ id: "model", provider: { id: "provider" } }),
        variant: { current: () => variant },
      },
      agent: {
        current: () => ({ name: "agent" }),
      },
      session: {
        promote(directory: string, sessionID: string) {
          promoted.push({ directory, sessionID })
        },
      },
    }),
  }))

  mock.module("@/context/permission", () => ({
    usePermission: () => ({
      enableAutoAccept(sessionID: string, directory: string) {
        enabledAutoAccept.push({ sessionID, directory })
      },
    }),
  }))

  mock.module("@/context/server", () => ({
    useServer: () => ({ key: "server-key" }),
  }))

  mock.module("@/context/tabs", () => ({
    useTabs: () => ({
      draft: () => ({ server: "project-server" }),
      promoteDraft: (draftID: string, session: { server: string; sessionId: string }) => {
        promotedDrafts.push({ draftID, ...session })
      },
    }),
  }))

  mock.module("@/context/prompt", () => ({
    usePrompt: () => prompt,
  }))

  mock.module("@/context/layout", () => ({
    useLayout: () => ({
      handoff: {
        setTabs: () => undefined,
      },
    }),
  }))

  mock.module("@/context/sdk", () => ({
    useSDK: () => {
      const sdk = {
        scope: "local",
        directory: "/repo/main",
        client: rootClient,
        url: "http://localhost:4096",
        backend: {
          common: {
            sessions: {
              get: async (input: { sessionID: string }) => {
                modernSessionGets.push(input.sessionID)
                if (modernSessionGetError) throw modernSessionGetError
                return { id: input.sessionID }
              },
              create: async (input: { id?: string; location?: { directory?: string } }) => {
                const id = input.id ?? "modern-session"
                modernSessionDirectories.set(id, input.location?.directory ?? "/repo/main")
                return { id }
              },
              prompt: async (input: { sessionID: string; delivery?: "steer" | "queue" }) => {
                modernPromptDeliveries.push(input.delivery)
                await modernPromptBarrier
                if (modernPromptError) throw modernPromptError
                const directory = modernSessionDirectories.get(input.sessionID)
                if (directory)
                  modernPromptSeeded.push(!!storedSessions[directory]?.some((item) => item.id === input.sessionID))
              },
              command: async (input: { delivery?: "steer" | "queue" }) => {
                modernCommandDeliveries.push(input.delivery)
                if (modernCommandError) throw modernCommandError
              },
              interrupt: async (input: { sessionID: string }) => {
                modernInterrupts.push(input.sessionID)
              },
            },
          },
          capabilities: {
            sessionExtrasV2: {
              shell: async (input: { sessionID: string }) => {
                sentShell.push(modernSessionDirectories.get(input.sessionID) ?? "/repo/main")
                await modernShellBarrier
                if (modernShellError) throw modernShellError
              },
            },
          },
        },
        v2Handoff: {
          prepare: () => undefined,
        },
        createClient(opts: any) {
          return clientFor(opts.directory)
        },
      }
      return () => sdk
    },
  }))

  mock.module("@/context/sync", () => ({
    useSync: () => () => ({
      data: { command: modernCommands },
      session: {
        optimistic: {
          add: (value: {
            directory?: string
            sessionID?: string
            message: { agent: string; model: { providerID: string; modelID: string; variant?: string } }
          }) => {
            optimistic.push(value)
          },
          remove: () => undefined,
        },
      },
      set: () => undefined,
    }),
  }))

  mock.module("@/context/server-sync", () => ({
    useServerSync: () => () => ({
      session: {
        remember: () => undefined,
        set: (property: string, _sessionID: string, status: { type?: string }) => {
          if (property === "session_status") modernWorking = status.type !== "idle"
        },
      },
      child: (directory: string) => {
        syncedDirectories.push(directory)
        storedSessions[directory] ??= []
        return [
          { session: storedSessions[directory] },
          (...args: unknown[]) => {
            if (args[0] !== "session") return
            const next = args[1]
            if (typeof next === "function") {
              storedSessions[directory] = next(storedSessions[directory]) as Array<{ id: string; title?: string }>
              return
            }
            if (Array.isArray(next)) {
              storedSessions[directory] = next as Array<{ id: string; title?: string }>
            }
          },
        ]
      },
    }),
  }))

  mock.module("@/context/platform", () => ({
    usePlatform: () => ({
      fetch: fetch,
    }),
  }))

  mock.module("@/context/language", () => ({
    useLanguage: () => ({
      t: (key: string) => key,
    }),
  }))

  const mod = await import("./submit")
  createPromptSubmit = mod.createPromptSubmit
})

beforeEach(() => {
  createdClients.length = 0
  createdSessions.length = 0
  enabledAutoAccept.length = 0
  optimistic.length = 0
  promoted.length = 0
  promotedDrafts.length = 0
  params = {}
  search = {}
  sentShell.length = 0
  restoredPrompts.length = 0
  toasts.length = 0
  modernSessionDirectories.clear()
  modernPromptSeeded.length = 0
  modernPromptDeliveries.length = 0
  modernCommandDeliveries.length = 0
  modernSessionGets.length = 0
  modernInterrupts.length = 0
  legacyAborts.length = 0
  abortedBackends.length = 0
  modernPromptError = undefined
  modernCommandError = undefined
  modernShellError = undefined
  modernSessionGetError = undefined
  modernCommands = []
  modernPromptBarrier = undefined
  modernShellBarrier = undefined
  syncedDirectories.length = 0
  selected = "/repo/worktree-a"
  variant = undefined
  modernWorking = false
  promptValue = [{ type: "text", content: "ls", start: 0, end: 2 }]
  for (const key of Object.keys(storedSessions)) delete storedSessions[key]
})

describe("prompt submit worktree selection", () => {
  test("keeps the draft and skips V1 submission while the composer is blocked", async () => {
    params = { id: "session-1" }
    const submitting: boolean[] = []
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v1",
      blocked: () => true,
      onSubmittingChange: (value) => submitting.push(value),
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(modernPromptDeliveries).toEqual([])
    expect(optimistic).toEqual([])
    expect(submitting).toEqual([])
    expect(prompt.current()).toEqual([{ type: "text", content: "ls", start: 0, end: 2 }])
  })

  test("accepts the selected V2 follow-up lane while the composer has a request wait", async () => {
    params = { id: "session-1" }
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "queue",
      blocked: () => true,
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(modernPromptDeliveries).toEqual(["queue"])
  })

  test("allows a blocked busy session to stop without allowing a prompt send", async () => {
    params = { id: "session-1" }
    promptValue = [{ type: "text", content: "", start: 0, end: 0 }]
    const submitting: boolean[] = []
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: () => 0,
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      blocked: () => true,
      onAbort: (backend) => abortedBackends.push(backend),
      onSubmittingChange: (value) => submitting.push(value),
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(modernInterrupts).toEqual(["session-1"])
    expect(modernPromptDeliveries).toEqual([])
    expect(abortedBackends).toEqual(["v2"])
    expect(submitting).toEqual([true, false])
  })

  test("detaches V2 shell submission and restores the draft after a rejected request", async () => {
    params = { id: "session-1" }
    const draft = promptValue
    const modes: Array<"normal" | "shell"> = []
    let release: () => void = () => undefined
    modernShellBarrier = new Promise<void>((resolve) => {
      release = resolve
    })
    modernShellError = new Error("shell failed")
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: (mode) => modes.push(mode),
      setPopover: () => undefined,
      sessionBackend: () => "v2",
    })

    let settled = false
    const handled = submit.handleSubmit({ preventDefault: () => undefined } as Event).then(() => {
      settled = true
    })
    await Bun.sleep(0)
    const detached = settled
    release()
    await handled
    await Bun.sleep(0)

    expect(detached).toBe(true)
    expect(sentShell).toEqual(["/repo/main"])
    expect(restoredPrompts).toEqual([draft])
    expect(modes).toEqual(["normal", "shell"])
    expect(toasts).toContainEqual({
      title: "prompt.toast.shellSendFailed.title",
      description: "shell failed",
    })
  })

  test("resolves a checking V2 session before interrupting it", async () => {
    params = { id: "session-1" }
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: () => 0,
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "checking",
      onAbort: (backend) => abortedBackends.push(backend),
    })

    await submit.abort()

    expect(modernSessionGets).toEqual(["session-1"])
    expect(modernInterrupts).toEqual(["session-1"])
    expect(legacyAborts).toEqual([])
    expect(abortedBackends).toEqual(["v2"])
  })

  test("falls back to the V1 abort only when backend resolution returns not found", async () => {
    params = { id: "session-1" }
    modernSessionGetError = { status: 404 }
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: () => 0,
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "checking",
      onAbort: (backend) => abortedBackends.push(backend),
    })

    await submit.abort()

    expect(modernInterrupts).toEqual([])
    expect(legacyAborts).toEqual(["session-1"])
    expect(abortedBackends).toEqual(["v1"])
  })

  test("queues a V1 follow-up while backend detection is still resolving", async () => {
    params = { id: "session-1" }
    modernSessionGetError = { status: 404 }
    const queued: unknown[] = []
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "checking",
      shouldQueue: () => true,
      onQueue: (draft) => queued.push(draft),
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(modernSessionGets).toEqual(["session-1"])
    expect(queued).toHaveLength(1)
    expect(modernPromptDeliveries).toEqual([])
  })

  test("does not call the wrong abort endpoint when backend resolution fails", async () => {
    params = { id: "session-1" }
    modernSessionGetError = new Error("offline")
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: () => 0,
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "checking",
      onAbort: (backend) => abortedBackends.push(backend),
    })

    await submit.abort()

    expect(modernInterrupts).toEqual([])
    expect(legacyAborts).toEqual([])
    expect(abortedBackends).toEqual([])
  })

  test("reads an edit submit callback that becomes available after setup", async () => {
    params = { id: "session-1" }
    let edit: { id: string } | undefined
    let onEditSubmit: ((input: { id: string; text: string }) => Promise<"applied" | "detached" | false>) | undefined
    const edits: Array<{ id: string; text: string }> = []
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      edit: () => edit,
      onEditSubmit: () => onEditSubmit,
    })

    edit = { id: "pending-1" }
    onEditSubmit = async (input) => {
      edits.push(input)
      return "applied"
    }
    promptValue = [{ type: "text", content: "updated pending text", start: 0, end: 20 }]

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(edits).toEqual([{ id: "pending-1", text: "updated pending text" }])
  })

  test("accepts a V2 pending edit save while the composer has a request wait", async () => {
    params = { id: "session-1" }
    const edits: Array<{ id: string; text: string }> = []
    promptValue = [{ type: "text", content: "updated while waiting", start: 0, end: 21 }]
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      blocked: () => true,
      edit: () => ({ id: "pending-1" }),
      onEditSubmit: () => async (input) => {
        edits.push(input)
        return "applied"
      },
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(edits).toEqual([{ id: "pending-1", text: "updated while waiting" }])
  })

  test("reads the latest worktree accessor value per submit", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)
    selected = "/repo/worktree-b"
    await submit.handleSubmit(event)

    expect(createdClients).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(createdSessions).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(sentShell).toEqual(["/repo/worktree-a", "/repo/worktree-b"])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
    expect(promoted).toEqual([
      { directory: "/repo/worktree-a", sessionID: "session-1" },
      { directory: "/repo/worktree-b", sessionID: "session-2" },
    ])
    expect(syncedDirectories).toEqual(["/repo/worktree-a", "/repo/worktree-a", "/repo/worktree-b", "/repo/worktree-b"])
  })

  test("applies auto-accept to newly created sessions", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => true,
      mode: () => "shell",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(enabledAutoAccept).toEqual([{ sessionID: "session-1", directory: "/repo/worktree-a" }])
  })

  test("promotes drafts using the selected project's server", async () => {
    search = { draftId: "draft-1" }
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(promotedDrafts).toEqual([{ draftID: "draft-1", server: "project-server", sessionId: "session-1" }])
  })

  test("includes the selected variant on optimistic prompts", async () => {
    params = { id: "session-1" }
    variant = "high"

    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(optimistic).toHaveLength(1)
    expect(optimistic[0]).toMatchObject({
      message: {
        agent: "agent",
        model: { providerID: "provider", modelID: "model", variant: "high" },
      },
    })
  })

  test("uses an injected model selection", async () => {
    params = { id: "session-1" }
    const model = {
      current: () => ({ id: "draft-model", provider: { id: "draft-provider" } }),
      variant: { current: () => "draft-variant" },
    } as unknown as ModelSelection
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      model,
    })

    await submit.handleSubmit({ preventDefault: () => undefined } as unknown as Event)

    expect(optimistic[0]).toMatchObject({
      message: {
        model: { providerID: "draft-provider", modelID: "draft-model", variant: "draft-variant" },
      },
    })
  })

  test("uses Ctrl+Enter for the alternate V2 follow-up lane", async () => {
    params = { id: "session-1" }
    let preferred: "steer" | "queue" = "steer"
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => preferred,
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))
    preferred = "queue"
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))
    await Promise.resolve()

    expect(modernPromptDeliveries).toEqual(["steer", "queue", "queue", "steer"])
  })

  test("locks the composer until a V2 admission settles", async () => {
    params = { id: "session-1" }
    const barrier = Promise.withResolvers<void>()
    const submitting: boolean[] = []
    modernPromptBarrier = barrier.promise
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "steer",
      onSubmittingChange: (value) => submitting.push(value),
    })

    const first = submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))

    expect(modernPromptDeliveries).toEqual(["steer"])
    expect(submitting).toEqual([true])

    barrier.resolve()
    await first
    modernPromptBarrier = undefined
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))

    expect(modernPromptDeliveries).toEqual(["steer", "queue"])
    expect(submitting).toEqual([true, false, true, false])
  })

  test("scopes an in-flight V2 admission lock to its session", async () => {
    params = { id: "session-1" }
    let sessionID = "session-1"
    const barrier = Promise.withResolvers<void>()
    modernPromptBarrier = barrier.promise
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: sessionID }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => true,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "steer",
    })

    const first = submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()
    sessionID = "session-2"
    params = { id: sessionID }
    modernPromptBarrier = undefined
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))

    expect(modernPromptDeliveries).toEqual(["steer", "steer"])
    barrier.resolve()
    await first
  })

  test("preserves the selected V2 follow-up lane before working is projected", async () => {
    params = { id: "session-1" }
    let preferred: "steer" | "queue" = "queue"
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => modernWorking,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => preferred,
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))
    preferred = "steer"
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }))
    await Promise.resolve()

    expect(modernPromptDeliveries).toEqual(["queue", "steer", "steer", "queue"])
  })

  test("preserves the selected V2 follow-up lane after a custom command", async () => {
    params = { id: "session-1" }
    promptValue = [{ type: "text", content: "/review", start: 0, end: 7 }]
    modernCommands = [{ name: "review" }]
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => modernWorking,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "queue",
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()

    expect(modernCommandDeliveries).toEqual(["queue", "queue"])
  })

  test("preserves the selected V2 lane when a custom command fails", async () => {
    params = { id: "session-1" }
    promptValue = [{ type: "text", content: "/review", start: 0, end: 7 }]
    modernCommands = [{ name: "review" }]
    modernCommandError = new Error("admission failed")
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => modernWorking,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "queue",
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()
    await Promise.resolve()
    modernCommandError = undefined
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()

    expect(modernCommandDeliveries).toEqual(["queue", "queue"])
  })

  test("preserves the selected V2 lane when admission fails", async () => {
    params = { id: "session-1" }
    modernPromptError = new Error("admission failed")
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => modernWorking,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "queue",
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()
    modernPromptError = undefined
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()

    expect(modernPromptDeliveries).toEqual(["queue", "queue"])
  })

  test("does not derive the selected V2 lane from the projected busy cycle", async () => {
    params = { id: "session-1" }
    const submit = createPromptSubmit({
      prompt,
      info: () => ({ id: "session-1" }),
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => modernWorking,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      sessionBackend: () => "v2",
      preferredFollowup: () => "queue",
    })

    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    modernWorking = false
    await submit.handleSubmit(new KeyboardEvent("keydown", { key: "Enter" }))
    await Promise.resolve()

    expect(modernPromptDeliveries).toEqual(["queue", "queue"])
  })

  test("seeds new sessions before V2 prompts are admitted", async () => {
    const submit = createPromptSubmit({
      prompt,
      info: () => undefined,
      imageAttachments: () => [],
      commentCount: () => 0,
      autoAccept: () => false,
      mode: () => "normal",
      working: () => false,
      editor: () => undefined,
      queueScroll: () => undefined,
      promptLength: (value) => value.reduce((sum, part) => sum + ("content" in part ? part.content.length : 0), 0),
      addToHistory: () => undefined,
      resetHistoryNavigation: () => undefined,
      setMode: () => undefined,
      setPopover: () => undefined,
      newSessionWorktree: () => selected,
      onNewSessionWorktreeReset: () => undefined,
      onSubmit: () => undefined,
    })

    const event = { preventDefault: () => undefined } as unknown as Event

    await submit.handleSubmit(event)

    expect(storedSessions["/repo/worktree-a"]).toEqual([{ id: "session-1", title: "New session 1" }])
    expect(modernPromptSeeded).toEqual([true])
  })
})
