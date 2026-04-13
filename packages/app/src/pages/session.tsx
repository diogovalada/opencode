import type {
  Part,
  Project,
  SessionPending,
  SessionPendingDraft,
  SessionPendingItem,
  UserMessage,
  VcsFileDiff,
} from "@opencode-ai/sdk/v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { useMutation } from "@tanstack/solid-query"
import {
  batch,
  onCleanup,
  Show,
  Match,
  Switch,
  createMemo,
  createEffect,
  createComputed,
  on,
  onMount,
  untrack,
} from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useLocal } from "@/context/local"
import { selectionFromLines, useFile, type FileSelection, type SelectedLineRange } from "@/context/file"
import { decodeFilePath, stripFileProtocol, stripQueryAndHash } from "@/context/file/path"
import { createStore } from "solid-js/store"
import { ResizeHandle } from "@opencode-ai/ui/resize-handle"
import { Select } from "@opencode-ai/ui/select"
import { Tabs } from "@opencode-ai/ui/tabs"
import { createAutoScroll } from "@opencode-ai/ui/hooks"
import { previewSelectedLines } from "@opencode-ai/ui/pierre/selection-bridge"
import { Button } from "@opencode-ai/ui/button"
import { showToast } from "@opencode-ai/ui/toast"
import { checksum } from "@opencode-ai/util/encode"
import { useSearchParams } from "@solidjs/router"
import { NewSessionView, SessionHeader } from "@/components/session"
import { useComments } from "@/context/comments"
import { getSessionPrefetch, SESSION_PREFETCH_TTL } from "@/context/global-sync/session-prefetch"
import { useGlobalSync } from "@/context/global-sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePrompt, type Prompt, type ContextItem, type FileContextItem } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { useTerminal } from "@/context/terminal"
import { type FollowupActionBlockReason, type FollowupActionResult, type FollowupDraft } from "@/components/prompt-input/submit"
import { buildCommandRequestParts, buildRequestParts } from "@/components/prompt-input/build-request-parts"
import { createSessionComposerState, SessionComposerRegion } from "@/pages/session/composer"
import {
  createOpenReviewFile,
  createSessionTabs,
  createSizing,
  focusTerminalById,
  shouldFocusTerminalOnKeyDown,
} from "@/pages/session/helpers"
import { MessageTimeline } from "@/pages/session/message-timeline"
import { type DiffStyle, SessionReviewTab, type SessionReviewTabProps } from "@/pages/session/review-tab"
import { useSessionLayout } from "@/pages/session/session-layout"
import { syncSessionModel } from "@/pages/session/session-model-helpers"
import { SessionSidePanel } from "@/pages/session/session-side-panel"
import { TerminalPanel } from "@/pages/session/terminal-panel"
import { useSessionCommands } from "@/pages/session/use-session-commands"
import { useSessionHashScroll } from "@/pages/session/use-session-hash-scroll"
import { Identifier } from "@/utils/id"
import { readCommentMetadata } from "@/utils/comment-note"
import { diffs as list } from "@/utils/diffs"
import { extractPromptFromParts } from "@/utils/prompt"
import { same } from "@/utils/same"
import { formatServerError } from "@/utils/server-errors"
import { uuid } from "@/utils/uuid"

const emptyUserMessages: UserMessage[] = []
const emptyPending: SessionPending = { canSteer: false, paused: false, blockedSteers: false, steer: [], queue: [] }
const pendingEditorStorageKey = "opencode.pending-editor-id"
type PendingMutationResult = FollowupActionResult<SessionPending>

function getPendingEditorID() {
  try {
    if (typeof sessionStorage === "undefined") return uuid()
    const existing = sessionStorage.getItem(pendingEditorStorageKey)
    if (existing) return existing
    const next = uuid()
    sessionStorage.setItem(pendingEditorStorageKey, next)
    return next
  } catch {
    return uuid()
  }
}

type ChangeMode = "git" | "branch" | "turn"
type VcsMode = "git" | "branch"

type SessionHistoryWindowInput = {
  sessionID: () => string | undefined
  messagesReady: () => boolean
  loaded: () => number
  visibleUserMessages: () => UserMessage[]
  historyMore: () => boolean
  historyLoading: () => boolean
  loadMore: (sessionID: string) => Promise<void>
  userScrolled: () => boolean
  scroller: () => HTMLDivElement | undefined
}

/**
 * Maintains the rendered history window for a session timeline.
 *
 * It keeps initial paint bounded to recent turns, reveals cached turns in
 * small batches while scrolling upward, and prefetches older history near top.
 */
function createSessionHistoryWindow(input: SessionHistoryWindowInput) {
  const turnInit = 10
  const turnBatch = 8
  const turnScrollThreshold = 200
  const turnPrefetchBuffer = 16
  const prefetchCooldownMs = 400
  const prefetchNoGrowthLimit = 2

  const [state, setState] = createStore({
    turnID: undefined as string | undefined,
    turnStart: 0,
    prefetchUntil: 0,
    prefetchNoGrowth: 0,
  })

  const initialTurnStart = (len: number) => (len > turnInit ? len - turnInit : 0)

  const turnStart = createMemo(() => {
    const id = input.sessionID()
    const len = input.visibleUserMessages().length
    if (!id || len <= 0) return 0
    if (state.turnID !== id) return initialTurnStart(len)
    if (state.turnStart <= 0) return 0
    if (state.turnStart >= len) return initialTurnStart(len)
    return state.turnStart
  })

  const setTurnStart = (start: number) => {
    const id = input.sessionID()
    const next = start > 0 ? start : 0
    if (!id) {
      setState({ turnID: undefined, turnStart: next })
      return
    }
    setState({ turnID: id, turnStart: next })
  }

  const renderedUserMessages = createMemo(
    () => {
      const msgs = input.visibleUserMessages()
      const start = turnStart()
      if (start <= 0) return msgs
      return msgs.slice(start)
    },
    emptyUserMessages,
    {
      equals: same,
    },
  )

  const preserveScroll = (fn: () => void) => {
    const el = input.scroller()
    if (!el) {
      fn()
      return
    }
    const beforeTop = el.scrollTop
    const beforeHeight = el.scrollHeight
    fn()
    requestAnimationFrame(() => {
      const delta = el.scrollHeight - beforeHeight
      if (!delta) return
      el.scrollTop = beforeTop + delta
    })
  }

  const backfillTurns = () => {
    const start = turnStart()
    if (start <= 0) return

    const next = start - turnBatch
    const nextStart = next > 0 ? next : 0

    preserveScroll(() => setTurnStart(nextStart))
  }

  /** Button path: reveal all cached turns, fetch older history, reveal one batch. */
  const loadAndReveal = async () => {
    const id = input.sessionID()
    if (!id) return

    const start = turnStart()
    const beforeVisible = input.visibleUserMessages().length
    let loaded = input.loaded()

    if (start > 0) setTurnStart(0)

    if (!input.historyMore() || input.historyLoading()) return

    let afterVisible = beforeVisible
    let added = 0

    while (true) {
      await input.loadMore(id)
      if (input.sessionID() !== id) return

      afterVisible = input.visibleUserMessages().length
      const nextLoaded = input.loaded()
      const raw = nextLoaded - loaded
      added += raw
      loaded = nextLoaded

      if (afterVisible > beforeVisible) break
      if (raw <= 0) break
      if (!input.historyMore()) break
    }

    if (added <= 0) return
    if (state.prefetchNoGrowth) setState("prefetchNoGrowth", 0)

    const growth = afterVisible - beforeVisible
    if (growth <= 0) return
    if (turnStart() !== 0) return

    const target = Math.min(afterVisible, beforeVisible + turnBatch)
    setTurnStart(Math.max(0, afterVisible - target))
  }

  /** Scroll/prefetch path: fetch older history from server. */
  const fetchOlderMessages = async (opts?: { prefetch?: boolean }) => {
    const id = input.sessionID()
    if (!id) return
    if (!input.historyMore() || input.historyLoading()) return

    if (opts?.prefetch) {
      const now = Date.now()
      if (state.prefetchUntil > now) return
      if (state.prefetchNoGrowth >= prefetchNoGrowthLimit) return
      setState("prefetchUntil", now + prefetchCooldownMs)
    }

    const start = turnStart()
    const beforeVisible = input.visibleUserMessages().length
    const beforeRendered = start <= 0 ? beforeVisible : renderedUserMessages().length
    let loaded = input.loaded()
    let added = 0
    let growth = 0

    while (true) {
      await input.loadMore(id)
      if (input.sessionID() !== id) return

      const nextLoaded = input.loaded()
      const raw = nextLoaded - loaded
      added += raw
      loaded = nextLoaded
      growth = input.visibleUserMessages().length - beforeVisible

      if (growth > 0) break
      if (raw <= 0) break
      if (opts?.prefetch) break
      if (!input.historyMore()) break
    }

    const afterVisible = input.visibleUserMessages().length

    if (opts?.prefetch) {
      setState("prefetchNoGrowth", added > 0 ? 0 : state.prefetchNoGrowth + 1)
    } else if (added > 0 && state.prefetchNoGrowth) {
      setState("prefetchNoGrowth", 0)
    }

    if (added <= 0) return
    if (growth <= 0) return

    if (opts?.prefetch) {
      const current = turnStart()
      preserveScroll(() => setTurnStart(current + growth))
      return
    }

    if (turnStart() !== start) return

    const currentRendered = renderedUserMessages().length
    const base = Math.max(beforeRendered, currentRendered)
    const target = Math.min(afterVisible, base + turnBatch)
    preserveScroll(() => setTurnStart(Math.max(0, afterVisible - target)))
  }

  const onScrollerScroll = () => {
    if (!input.userScrolled()) return
    const el = input.scroller()
    if (!el) return
    if (el.scrollTop >= turnScrollThreshold) return

    const start = turnStart()
    if (start > 0) {
      if (start <= turnPrefetchBuffer) {
        void fetchOlderMessages({ prefetch: true })
      }
      backfillTurns()
      return
    }

    void fetchOlderMessages()
  }

  createEffect(
    on(
      input.sessionID,
      () => {
        setState({ prefetchUntil: 0, prefetchNoGrowth: 0 })
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [input.sessionID(), input.messagesReady()] as const,
      ([id, ready]) => {
        if (!id || !ready) return
        setTurnStart(initialTurnStart(input.visibleUserMessages().length))
      },
      { defer: true },
    ),
  )

  return {
    turnStart,
    setTurnStart,
    renderedUserMessages,
    loadAndReveal,
    onScrollerScroll,
  }
}

export default function Page() {
  const pendingEditorID = getPendingEditorID()
  const globalSync = useGlobalSync()
  const layout = useLayout()
  const local = useLocal()
  const comments = useComments()
  const file = useFile()
  const sync = useSync()
  const dialog = useDialog()
  const language = useLanguage()
  const sdk = useSDK()
  const prompt = usePrompt()
  const clearPromptContext = () => {
    for (const item of prompt.context.items()) {
      prompt.context.remove(item.key)
    }
  }
  const restorePromptContext = (items: ReturnType<typeof prompt.context.items>) => {
    clearPromptContext()
    for (const item of items) {
      prompt.context.add(item)
    }
  }
  const terminal = useTerminal()
  const [searchParams, setSearchParams] = useSearchParams<{ prompt?: string }>()
  const { params, sessionKey, tabs, view } = useSessionLayout()

  createEffect(() => {
    if (!prompt.ready()) return
    untrack(() => {
      if (params.id) return
      const text = searchParams.prompt
      if (!text) return
      prompt.set([{ type: "text", content: text, start: 0, end: text.length }], text.length)
      setSearchParams({ ...searchParams, prompt: undefined })
    })
  })

  const [ui, setUi] = createStore({
    pendingMessage: undefined as string | undefined,
    reviewSnap: false,
    scrollGesture: 0,
    scroll: {
      overflow: false,
      bottom: true,
      jump: false,
    },
  })

  const composer = createSessionComposerState()

  const workspaceKey = createMemo(() => params.dir ?? "")
  const workspaceTabs = createMemo(() => layout.tabs(workspaceKey))

  createEffect(
    on(
      () => params.id,
      (id, prev) => {
        if (!id) return
        if (prev) return

        const pending = layout.handoff.tabs()
        if (!pending) return
        if (Date.now() - pending.at > 60_000) {
          layout.handoff.clearTabs()
          return
        }

        if (pending.id !== id) return
        layout.handoff.clearTabs()
        if (pending.dir !== (params.dir ?? "")) return

        const from = workspaceTabs().tabs()
        if (from.all.length === 0 && !from.active) return

        const current = tabs().tabs()
        if (current.all.length > 0 || current.active) return

        const all = normalizeTabs(from.all)
        const active = from.active ? normalizeTab(from.active) : undefined
        tabs().setAll(all)
        tabs().setActive(active && all.includes(active) ? active : all[0])

        workspaceTabs().setAll([])
        workspaceTabs().setActive(undefined)
      },
      { defer: true },
    ),
  )

  const isDesktop = createMediaQuery("(min-width: 768px)")
  const size = createSizing()
  const desktopReviewOpen = createMemo(() => isDesktop() && view().reviewPanel.opened())
  const desktopFileTreeOpen = createMemo(() => isDesktop() && layout.fileTree.opened())
  const desktopSidePanelOpen = createMemo(() => desktopReviewOpen() || desktopFileTreeOpen())
  const sessionPanelWidth = createMemo(() => {
    if (!desktopSidePanelOpen()) return "100%"
    if (desktopReviewOpen()) return `${layout.session.width()}px`
    return `calc(100% - ${layout.fileTree.width()}px)`
  })
  const centered = createMemo(() => isDesktop() && !desktopReviewOpen())

  function normalizeTab(tab: string) {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  function normalizeTabs(list: string[]) {
    const seen = new Set<string>()
    const next: string[] = []
    for (const item of list) {
      const value = normalizeTab(item)
      if (seen.has(value)) continue
      seen.add(value)
      next.push(value)
    }
    return next
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }

  const info = createMemo(() => (params.id ? sync.session.get(params.id) : undefined))
  const isChildSession = createMemo(() => !!info()?.parentID)
  const diffs = createMemo(() => (params.id ? list(sync.data.session_diff[params.id]) : []))
  const sessionCount = createMemo(() => Math.max(info()?.summary?.files ?? 0, diffs().length))
  const hasSessionReview = createMemo(() => sessionCount() > 0)
  const canReview = createMemo(() => !!sync.project)
  const reviewTab = createMemo(() => isDesktop())
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: reviewTab,
    hasReview: canReview,
  })
  const contextOpen = tabState.contextOpen
  const openedTabs = tabState.openedTabs
  const activeTab = tabState.activeTab
  const activeFileTab = tabState.activeFileTab
  const revertMessageID = createMemo(() => info()?.revert?.messageID)
  const messages = createMemo(() => (params.id ? (sync.data.message[params.id] ?? []) : []))
  const messagesReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    return sync.data.message[id] !== undefined
  })
  const historyMore = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.more(id)
  })
  const historyLoading = createMemo(() => {
    const id = params.id
    if (!id) return false
    return sync.session.history.loading(id)
  })
  const userMessages = createMemo(
    () => messages().filter((m) => m.role === "user") as UserMessage[],
    emptyUserMessages,
    { equals: same },
  )
  const visibleUserMessages = createMemo(
    () => {
      const revert = revertMessageID()
      if (!revert) return userMessages()
      return userMessages().filter((m) => m.id < revert)
    },
    emptyUserMessages,
    {
      equals: same,
    },
  )
  const lastUserMessage = createMemo(() => visibleUserMessages().at(-1))

  createEffect(() => {
    const tab = activeFileTab()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (path) file.load(path)
  })

  createEffect(
    on(
      () => lastUserMessage()?.id,
      () => {
        const msg = lastUserMessage()
        if (!msg) return
        syncSessionModel(local, msg)
      },
    ),
  )

  createEffect(
    on(
      () => ({ dir: params.dir, id: params.id }),
      (next, prev) => {
        if (!prev) return
        if (next.dir === prev.dir && next.id === prev.id) return
        if (prev.id && !next.id) local.session.reset()
      },
      { defer: true },
    ),
  )

  const [store, setStore] = createStore({
    messageId: undefined as string | undefined,
    mobileTab: "session" as "session" | "changes",
    changes: "git" as ChangeMode,
    newSessionWorktree: "main",
    deferRender: false,
  })

  const [vcs, setVcs] = createStore<{
    diff: {
      git: VcsFileDiff[]
      branch: VcsFileDiff[]
    }
    ready: {
      git: boolean
      branch: boolean
    }
  }>({
    diff: {
      git: [] as VcsFileDiff[],
      branch: [] as VcsFileDiff[],
    },
    ready: {
      git: false,
      branch: false,
    },
  })

  const [pendingFollowups, setPendingFollowups] = createStore<{
    state: Record<string, SessionPending | undefined>
    loading: Record<string, boolean | undefined>
    mutating: Record<string, boolean | undefined>
    localEdit: Record<string, string | undefined>
    editLoaded: Record<string, string | undefined>
    syncVersion: Record<string, number | undefined>
  }>({
    state: {},
    loading: {},
    mutating: {},
    localEdit: {},
    editLoaded: {},
    syncVersion: {},
  })
  const pendingRefreshVersion = new Map<string, number>()
  const pendingMutationVersion = new Map<string, number>()
  const pendingStopProjectionVersion = new Map<string, number>()
  const nextPendingRefreshVersion = (sessionID: string) => {
    const next = (pendingRefreshVersion.get(sessionID) ?? 0) + 1
    pendingRefreshVersion.set(sessionID, next)
    return next
  }
  const isCurrentPendingRefresh = (sessionID: string, version: number) => pendingRefreshVersion.get(sessionID) === version
  const nextPendingMutationVersion = (sessionID: string) => {
    const next = (pendingMutationVersion.get(sessionID) ?? 0) + 1
    pendingMutationVersion.set(sessionID, next)
    return next
  }
  const currentPendingMutationVersion = (sessionID: string) => pendingMutationVersion.get(sessionID) ?? 0
  const isCurrentPendingMutation = (sessionID: string, version: number) => pendingMutationVersion.get(sessionID) === version
  const nextPendingStopProjectionVersion = (sessionID: string) => {
    const next = (pendingStopProjectionVersion.get(sessionID) ?? 0) + 1
    pendingStopProjectionVersion.set(sessionID, next)
    return next
  }
  const currentPendingStopProjectionVersion = (sessionID: string) => pendingStopProjectionVersion.get(sessionID) ?? 0
  const shouldAcceptPendingState = (sessionID: string, next: SessionPending, projectionVersion = 0) => {
    const current = currentPendingStopProjectionVersion(sessionID)
    if (current === 0) return projectionVersion === 0
    if (projectionVersion !== current) return false
    if (!next.paused && !next.blockedSteers) return false
    pendingStopProjectionVersion.delete(sessionID)
    return true
  }
  const pendingStateKnown = (sessionID: string) =>
    pendingFollowups.state[sessionID] !== undefined || sync.data.session_pending[sessionID] !== undefined

  createComputed((prev) => {
    const key = sessionKey()
    if (key !== prev) {
      setStore("deferRender", true)
      requestAnimationFrame(() => {
        setTimeout(() => setStore("deferRender", false), 0)
      })
    }
    return key
  }, sessionKey())

  let reviewFrame: number | undefined
  let refreshFrame: number | undefined
  let refreshTimer: number | undefined
  let todoFrame: number | undefined
  let todoTimer: number | undefined
  let diffFrame: number | undefined
  let diffTimer: number | undefined
  const vcsTask = new Map<VcsMode, Promise<void>>()
  const vcsRun = new Map<VcsMode, number>()

  const bumpVcs = (mode: VcsMode) => {
    const next = (vcsRun.get(mode) ?? 0) + 1
    vcsRun.set(mode, next)
    return next
  }

  const resetVcs = (mode?: VcsMode) => {
    const list = mode ? [mode] : (["git", "branch"] as const)
    list.forEach((item) => {
      bumpVcs(item)
      vcsTask.delete(item)
      setVcs("diff", item, [])
      setVcs("ready", item, false)
    })
  }

  const loadVcs = (mode: VcsMode, force = false) => {
    if (sync.project?.vcs !== "git") return Promise.resolve()
    if (!force && vcs.ready[mode]) return Promise.resolve()

    if (force) {
      if (vcsTask.has(mode)) bumpVcs(mode)
      vcsTask.delete(mode)
      setVcs("ready", mode, false)
    }

    const current = vcsTask.get(mode)
    if (current) return current

    const run = bumpVcs(mode)

    const task = sdk.client.vcs
      .diff({ mode })
      .then((result) => {
        if (vcsRun.get(mode) !== run) return
        setVcs("diff", mode, list(result.data))
        setVcs("ready", mode, true)
      })
      .catch((error) => {
        if (vcsRun.get(mode) !== run) return
        console.debug("[session-review] failed to load vcs diff", { mode, error })
        setVcs("diff", mode, [])
        setVcs("ready", mode, true)
      })
      .finally(() => {
        if (vcsTask.get(mode) === task) vcsTask.delete(mode)
      })

    vcsTask.set(mode, task)
    return task
  }

  const refreshVcs = () => {
    resetVcs()
    const mode = untrack(vcsMode)
    if (!mode) return
    if (!untrack(wantsReview)) return
    void loadVcs(mode, true)
  }

  createComputed((prev) => {
    const open = desktopReviewOpen()
    if (prev === undefined || prev === open) return open

    if (reviewFrame !== undefined) cancelAnimationFrame(reviewFrame)
    setUi("reviewSnap", true)
    reviewFrame = requestAnimationFrame(() => {
      reviewFrame = undefined
      setUi("reviewSnap", false)
    })
    return open
  }, desktopReviewOpen())

  const turnDiffs = createMemo(() => list(lastUserMessage()?.summary?.diffs))
  const nogit = createMemo(() => !!sync.project && sync.project.vcs !== "git")
  const changesOptions = createMemo<ChangeMode[]>(() => {
    const list: ChangeMode[] = []
    if (sync.project?.vcs === "git") list.push("git")
    if (
      sync.project?.vcs === "git" &&
      sync.data.vcs?.branch &&
      sync.data.vcs?.default_branch &&
      sync.data.vcs.branch !== sync.data.vcs.default_branch
    ) {
      list.push("branch")
    }
    list.push("turn")
    return list
  })
  const vcsMode = createMemo<VcsMode | undefined>(() => {
    if (store.changes === "git" || store.changes === "branch") return store.changes
  })
  const reviewDiffs = createMemo(() => {
    if (store.changes === "git") return list(vcs.diff.git)
    if (store.changes === "branch") return list(vcs.diff.branch)
    return turnDiffs()
  })
  const reviewCount = createMemo(() => reviewDiffs().length)
  const hasReview = createMemo(() => reviewCount() > 0)
  const reviewReady = createMemo(() => {
    if (store.changes === "git") return vcs.ready.git
    if (store.changes === "branch") return vcs.ready.branch
    return true
  })

  const newSessionWorktree = createMemo(() => {
    if (store.newSessionWorktree === "create") return "create"
    const project = sync.project
    if (project && sdk.directory !== project.worktree) return sdk.directory
    return "main"
  })

  const setActiveMessage = (message: UserMessage | undefined) => {
    messageMark = scrollMark
    setStore("messageId", message?.id)
  }

  const anchor = (id: string) => `message-${id}`

  const cursor = () => {
    const root = scroller
    if (!root) return store.messageId

    const box = root.getBoundingClientRect()
    const line = box.top + 100
    const list = [...root.querySelectorAll<HTMLElement>("[data-message-id]")]
      .map((el) => {
        const id = el.dataset.messageId
        if (!id) return

        const rect = el.getBoundingClientRect()
        return { id, top: rect.top, bottom: rect.bottom }
      })
      .filter((item): item is { id: string; top: number; bottom: number } => !!item)

    const shown = list.filter((item) => item.bottom > box.top && item.top < box.bottom)
    const hit = shown.find((item) => item.top <= line && item.bottom >= line)
    if (hit) return hit.id

    const near = [...shown].sort((a, b) => {
      const da = Math.abs(a.top - line)
      const db = Math.abs(b.top - line)
      if (da !== db) return da - db
      return a.top - b.top
    })[0]
    if (near) return near.id

    return list.filter((item) => item.top <= line).at(-1)?.id ?? list[0]?.id ?? store.messageId
  }

  function navigateMessageByOffset(offset: number) {
    const msgs = visibleUserMessages()
    if (msgs.length === 0) return

    const current = store.messageId && messageMark === scrollMark ? store.messageId : cursor()
    const base = current ? msgs.findIndex((m) => m.id === current) : msgs.length
    const currentIndex = base === -1 ? msgs.length : base
    const targetIndex = currentIndex + offset
    if (targetIndex < 0 || targetIndex > msgs.length) return

    if (targetIndex === msgs.length) {
      resumeScroll()
      return
    }

    autoScroll.pause()
    scrollToMessage(msgs[targetIndex], "auto")
  }

  function upsert(next: Project) {
    const list = globalSync.data.project
    sync.set("project", next.id)
    const idx = list.findIndex((item) => item.id === next.id)
    if (idx >= 0) {
      globalSync.set(
        "project",
        list.map((item, i) => (i === idx ? { ...item, ...next } : item)),
      )
      return
    }
    const at = list.findIndex((item) => item.id > next.id)
    if (at >= 0) {
      globalSync.set("project", [...list.slice(0, at), next, ...list.slice(at)])
      return
    }
    globalSync.set("project", [...list, next])
  }

  const gitMutation = useMutation(() => ({
    mutationFn: () => sdk.client.project.initGit(),
    onSuccess: (x) => {
      if (!x.data) return
      upsert(x.data)
    },
    onError: (err) => {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(err, language.t),
      })
    },
  }))

  function initGit() {
    if (gitMutation.isPending) return
    gitMutation.mutate()
  }

  let inputRef!: HTMLDivElement
  let promptDock: HTMLDivElement | undefined
  let dockHeight = 0
  let scroller: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined
  let scrollMark = 0
  let messageMark = 0

  const scrollGestureWindowMs = 250

  const markScrollGesture = (target?: EventTarget | null) => {
    const root = scroller
    if (!root) return

    const el = target instanceof Element ? target : undefined
    const nested = el?.closest("[data-scrollable]")
    if (nested && nested !== root) return

    setUi("scrollGesture", Date.now())
  }

  const hasScrollGesture = () => Date.now() - ui.scrollGesture < scrollGestureWindowMs

  createEffect(
    on([() => sdk.directory, () => params.id] as const, ([, id]) => {
      if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshFrame = undefined
      refreshTimer = undefined
      if (!id) return

      const cached = untrack(() => sync.data.message[id] !== undefined)
      const stale = !cached
        ? false
        : (() => {
            const info = getSessionPrefetch(sdk.directory, id)
            if (!info) return true
            return Date.now() - info.at > SESSION_PREFETCH_TTL
          })()
      untrack(() => {
        void sync.session.sync(id)
      })

      refreshFrame = requestAnimationFrame(() => {
        refreshFrame = undefined
        refreshTimer = window.setTimeout(() => {
          refreshTimer = undefined
          if (params.id !== id) return
          untrack(() => {
            if (stale) void sync.session.sync(id, { force: true })
          })
        }, 0)
      })
    }),
  )

  createEffect(
    on(
      () => {
        const id = params.id
        return [
          sdk.directory,
          id,
          id ? (sync.data.session_status[id]?.type ?? "idle") : "idle",
          id ? composer.blocked() : false,
        ] as const
      },
      ([dir, id, status, blocked]) => {
        if (todoFrame !== undefined) cancelAnimationFrame(todoFrame)
        if (todoTimer !== undefined) window.clearTimeout(todoTimer)
        todoFrame = undefined
        todoTimer = undefined
        if (!id) return
        if (status === "idle" && !blocked) return
        const cached = untrack(() => sync.data.todo[id] !== undefined || globalSync.data.session_todo[id] !== undefined)

        todoFrame = requestAnimationFrame(() => {
          todoFrame = undefined
          todoTimer = window.setTimeout(() => {
            todoTimer = undefined
            if (sdk.directory !== dir || params.id !== id) return
            untrack(() => {
              void sync.session.todo(id, cached ? { force: true } : undefined)
            })
          }, 0)
        })
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => visibleUserMessages().at(-1)?.id,
      (lastId, prevLastId) => {
        if (lastId && prevLastId && lastId > prevLastId) {
          setStore("messageId", undefined)
        }
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      sessionKey,
      () => {
        setStore("messageId", undefined)
        setStore("changes", "git")
        setUi("pendingMessage", undefined)
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => sdk.directory,
      () => {
        resetVcs()
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [sync.data.vcs?.branch, sync.data.vcs?.default_branch] as const,
      (next, prev) => {
        if (prev === undefined || same(next, prev)) return
        refreshVcs()
      },
      { defer: true },
    ),
  )

  const stopVcs = sdk.event.listen((evt) => {
    if (evt.details.type !== "file.watcher.updated") return
    const props =
      typeof evt.details.properties === "object" && evt.details.properties
        ? (evt.details.properties as Record<string, unknown>)
        : undefined
    const file = typeof props?.file === "string" ? props.file : undefined
    if (!file || file.startsWith(".git/")) return
    refreshVcs()
  })
  onCleanup(stopVcs)

  createEffect(
    on(
      () => params.dir,
      (dir) => {
        if (!dir) return
        setStore("newSessionWorktree", "main")
      },
      { defer: true },
    ),
  )

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addCommentToContext = (input: {
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
    origin?: "review" | "file"
  }) => {
    const selection = selectionFromLines(input.selection)
    const preview = input.preview ?? selectionPreview(input.file, selection)
    const saved = comments.add({
      file: input.file,
      selection: input.selection,
      comment: input.comment,
    })
    prompt.context.add({
      type: "file",
      path: input.file,
      selection,
      comment: input.comment,
      commentID: saved.id,
      commentOrigin: input.origin,
      preview,
    })
  }

  const updateCommentInContext = (input: {
    id: string
    file: string
    selection: SelectedLineRange
    comment: string
    preview?: string
  }) => {
    comments.update(input.file, input.id, input.comment)
    prompt.context.updateComment(input.file, input.id, {
      comment: input.comment,
      ...(input.preview ? { preview: input.preview } : {}),
    })
  }

  const removeCommentFromContext = (input: { id: string; file: string }) => {
    comments.remove(input.file, input.id)
    prompt.context.removeComment(input.file, input.id)
  }

  const reviewCommentActions = createMemo(() => ({
    moreLabel: language.t("common.moreOptions"),
    editLabel: language.t("common.edit"),
    deleteLabel: language.t("common.delete"),
    saveLabel: language.t("common.save"),
  }))

  const isEditableTarget = (target: EventTarget | null | undefined) => {
    if (!(target instanceof HTMLElement)) return false
    return /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(target.tagName) || target.isContentEditable
  }

  const deepActiveElement = () => {
    let current: Element | null = document.activeElement
    while (current instanceof HTMLElement && current.shadowRoot?.activeElement) {
      current = current.shadowRoot.activeElement
    }
    return current instanceof HTMLElement ? current : undefined
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    const path = event.composedPath()
    const target = path.find((item): item is HTMLElement => item instanceof HTMLElement)
    const activeElement = deepActiveElement()

    const protectedTarget = path.some(
      (item) => item instanceof HTMLElement && item.closest("[data-prevent-autofocus]") !== null,
    )
    if (protectedTarget || isEditableTarget(target)) return

    if (activeElement) {
      const isProtected = activeElement.closest("[data-prevent-autofocus]")
      const isInput = isEditableTarget(activeElement)
      if (isProtected || isInput) return
    }
    if (dialog.active) return

    if (activeElement === inputRef) {
      if (event.key === "Escape") inputRef?.blur()
      return
    }

    // Prefer the open terminal over the composer when it can take focus
    if (view().terminal.opened()) {
      const id = terminal.active()
      if (id && shouldFocusTerminalOnKeyDown(event) && focusTerminalById(id)) return
    }

    // Only treat explicit scroll keys as potential "user scroll" gestures.
    if (event.key === "PageUp" || event.key === "PageDown" || event.key === "Home" || event.key === "End") {
      markScrollGesture()
      return
    }

    if (event.key.length === 1 && event.key !== "Unidentified" && !(event.ctrlKey || event.metaKey)) {
      if (composer.blocked() || isChildSession()) return
      inputRef?.focus()
    }
  }

  const mobileChanges = createMemo(() => !isDesktop() && store.mobileTab === "changes")
  const wantsReview = createMemo(() =>
    isDesktop()
      ? desktopFileTreeOpen() || (desktopReviewOpen() && activeTab() === "review")
      : store.mobileTab === "changes",
  )

  createEffect(() => {
    const list = changesOptions()
    if (list.includes(store.changes)) return
    const next = list[0]
    if (!next) return
    setStore("changes", next)
  })

  createEffect(() => {
    const mode = vcsMode()
    if (!mode) return
    if (!wantsReview()) return
    void loadVcs(mode)
  })

  createEffect(
    on(
      () => sync.data.session_status[params.id ?? ""]?.type,
      (next, prev) => {
        const mode = vcsMode()
        if (!mode) return
        if (!wantsReview()) return
        if (next !== "idle" || prev === undefined || prev === "idle") return
        void loadVcs(mode, true)
      },
      { defer: true },
    ),
  )

  const fileTreeTab = () => layout.fileTree.tab()
  const setFileTreeTab = (value: "changes" | "all") => layout.fileTree.setTab(value)

  const [tree, setTree] = createStore({
    reviewScroll: undefined as HTMLDivElement | undefined,
    pendingDiff: undefined as string | undefined,
    activeDiff: undefined as string | undefined,
  })

  createEffect(
    on(
      sessionKey,
      () => {
        setTree({
          reviewScroll: undefined,
          pendingDiff: undefined,
          activeDiff: undefined,
        })
      },
      { defer: true },
    ),
  )

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    setFileTreeTab("all")
  }

  const focusInput = () => {
    if (isChildSession()) return
    inputRef?.focus()
  }

  const openReviewFile = createOpenReviewFile({
    showAllFiles,
    tabForPath: file.tab,
    openTab: tabs().open,
    setActive: tabs().setActive,
    loadFile: file.load,
  })

  const changesTitle = () => {
    if (!canReview()) {
      return null
    }

    const label = (option: ChangeMode) => {
      if (option === "git") return language.t("ui.sessionReview.title.git")
      if (option === "branch") return language.t("ui.sessionReview.title.branch")
      return language.t("ui.sessionReview.title.lastTurn")
    }

    return (
      <Select
        options={changesOptions()}
        current={store.changes}
        label={label}
        onSelect={(option) => option && setStore("changes", option)}
        variant="ghost"
        size="small"
        valueClass="text-14-medium"
      />
    )
  }

  const empty = (text: string) => (
    <div class="h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6">
      <div class="text-14-regular text-text-weak max-w-56">{text}</div>
    </div>
  )

  const createGit = (input: { emptyClass: string }) => (
    <div class={input.emptyClass}>
      <div class="flex flex-col gap-3">
        <div class="text-14-medium text-text-strong">{language.t("session.review.noVcs.createGit.title")}</div>
        <div class="text-14-regular text-text-base max-w-md" style={{ "line-height": "var(--line-height-normal)" }}>
          {language.t("session.review.noVcs.createGit.description")}
        </div>
      </div>
      <Button size="large" disabled={gitMutation.isPending} onClick={initGit}>
        {gitMutation.isPending
          ? language.t("session.review.noVcs.createGit.actionLoading")
          : language.t("session.review.noVcs.createGit.action")}
      </Button>
    </div>
  )

  const reviewEmptyText = createMemo(() => {
    if (store.changes === "git") return language.t("session.review.noUncommittedChanges")
    if (store.changes === "branch") return language.t("session.review.noBranchChanges")
    return language.t("session.review.noChanges")
  })

  const reviewEmpty = (input: { loadingClass: string; emptyClass: string }) => {
    if (store.changes === "git" || store.changes === "branch") {
      if (!reviewReady()) return <div class={input.loadingClass}>{language.t("session.review.loadingChanges")}</div>
      return empty(reviewEmptyText())
    }

    if (store.changes === "turn") {
      if (nogit()) return createGit(input)
      return empty(reviewEmptyText())
    }

    return (
      <div class={input.emptyClass}>
        <div class="text-14-regular text-text-weak max-w-56">{reviewEmptyText()}</div>
      </div>
    )
  }

  const reviewContent = (input: {
    diffStyle: DiffStyle
    onDiffStyleChange?: (style: DiffStyle) => void
    classes?: SessionReviewTabProps["classes"]
    loadingClass: string
    emptyClass: string
  }) => (
    <Show when={!store.deferRender}>
      <SessionReviewTab
        title={changesTitle()}
        empty={reviewEmpty(input)}
        diffs={reviewDiffs}
        view={view}
        diffStyle={input.diffStyle}
        onDiffStyleChange={input.onDiffStyleChange}
        onScrollRef={(el) => setTree("reviewScroll", el)}
        focusedFile={tree.activeDiff}
        onLineComment={(comment) => addCommentToContext({ ...comment, origin: "review" })}
        onLineCommentUpdate={updateCommentInContext}
        onLineCommentDelete={removeCommentFromContext}
        lineCommentActions={reviewCommentActions()}
        commentMentions={{
          items: file.searchFilesAndDirectories,
        }}
        comments={comments.all()}
        focusedComment={comments.focus()}
        onFocusedCommentChange={comments.setFocus}
        onViewFile={openReviewFile}
        classes={input.classes}
      />
    </Show>
  )

  const reviewPanel = () => (
    <div class="flex flex-col h-full overflow-hidden bg-background-stronger contain-strict">
      <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
        {reviewContent({
          diffStyle: layout.review.diffStyle(),
          onDiffStyleChange: layout.review.setDiffStyle,
          loadingClass: "px-6 py-4 text-text-weak",
          emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
        })}
      </div>
    </div>
  )

  createEffect(
    on(
      activeFileTab,
      (active) => {
        if (!active) return
        if (fileTreeTab() !== "changes") return
        showAllFiles()
      },
      { defer: true },
    ),
  )

  const reviewDiffId = (path: string) => {
    const sum = checksum(path)
    if (!sum) return
    return `session-review-diff-${sum}`
  }

  const reviewDiffTop = (path: string) => {
    const root = tree.reviewScroll
    if (!root) return

    const id = reviewDiffId(path)
    if (!id) return

    const el = document.getElementById(id)
    if (!(el instanceof HTMLElement)) return
    if (!root.contains(el)) return

    const a = el.getBoundingClientRect()
    const b = root.getBoundingClientRect()
    return a.top - b.top + root.scrollTop
  }

  const scrollToReviewDiff = (path: string) => {
    const root = tree.reviewScroll
    if (!root) return false

    const top = reviewDiffTop(path)
    if (top === undefined) return false

    view().setScroll("review", { x: root.scrollLeft, y: top })
    root.scrollTo({ top, behavior: "auto" })
    return true
  }

  const focusReviewDiff = (path: string) => {
    openReviewPanel()
    view().review.openPath(path)
    setTree({ activeDiff: path, pendingDiff: path })
  }

  createEffect(() => {
    const pending = tree.pendingDiff
    if (!pending) return
    if (!tree.reviewScroll) return
    if (!reviewReady()) return

    const attempt = (count: number) => {
      if (tree.pendingDiff !== pending) return
      if (count > 60) {
        setTree("pendingDiff", undefined)
        return
      }

      const root = tree.reviewScroll
      if (!root) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (!scrollToReviewDiff(pending)) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      const top = reviewDiffTop(pending)
      if (top === undefined) {
        requestAnimationFrame(() => attempt(count + 1))
        return
      }

      if (Math.abs(root.scrollTop - top) <= 1) {
        setTree("pendingDiff", undefined)
        return
      }

      requestAnimationFrame(() => attempt(count + 1))
    }

    requestAnimationFrame(() => attempt(0))
  })

  createEffect(() => {
    const id = params.id
    if (!id) return

    if (!wantsReview()) return
    if (sync.data.session_diff[id] !== undefined) return
    if (sync.status === "loading") return

    void sync.session.diff(id)
  })

  createEffect(
    on(
      () => [sessionKey(), wantsReview()] as const,
      ([key, wants]) => {
        if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
        if (diffTimer !== undefined) window.clearTimeout(diffTimer)
        diffFrame = undefined
        diffTimer = undefined
        if (!wants) return

        const id = params.id
        if (!id) return
        if (!untrack(() => sync.data.session_diff[id] !== undefined)) return

        diffFrame = requestAnimationFrame(() => {
          diffFrame = undefined
          diffTimer = window.setTimeout(() => {
            diffTimer = undefined
            if (sessionKey() !== key) return
            void sync.session.diff(id, { force: true })
          }, 0)
        })
      },
      { defer: true },
    ),
  )

  let treeDir: string | undefined
  createEffect(() => {
    const dir = sdk.directory
    if (!isDesktop()) return
    if (!layout.fileTree.opened()) return
    if (sync.status === "loading") return

    fileTreeTab()
    const refresh = treeDir !== dir
    treeDir = dir
    void (refresh ? file.tree.refresh("") : file.tree.list(""))
  })

  createEffect(
    on(
      () => sdk.directory,
      () => {
        const tab = activeFileTab()
        if (!tab) return
        const path = file.pathFromTab(tab)
        if (!path) return
        void file.load(path, { force: true })
      },
      { defer: true },
    ),
  )

  const autoScroll = createAutoScroll({
    working: () => true,
    overflowAnchor: "dynamic",
  })

  let scrollStateFrame: number | undefined
  let scrollStateTarget: HTMLDivElement | undefined
  let fillFrame: number | undefined

  const jumpThreshold = (el: HTMLDivElement) => Math.max(400, el.clientHeight)

  const updateScrollState = (el: HTMLDivElement) => {
    const max = el.scrollHeight - el.clientHeight
    const distance = max - el.scrollTop
    const overflow = max > 1
    const bottom = !overflow || distance <= 2
    const jump = overflow && distance > jumpThreshold(el)

    if (ui.scroll.overflow === overflow && ui.scroll.bottom === bottom && ui.scroll.jump === jump) return
    setUi("scroll", { overflow, bottom, jump })
  }

  const scheduleScrollState = (el: HTMLDivElement) => {
    scrollStateTarget = el
    if (scrollStateFrame !== undefined) return

    scrollStateFrame = requestAnimationFrame(() => {
      scrollStateFrame = undefined

      const target = scrollStateTarget
      scrollStateTarget = undefined
      if (!target) return

      updateScrollState(target)
    })
  }

  const resumeScroll = () => {
    setStore("messageId", undefined)
    autoScroll.forceScrollToBottom()
    clearMessageHash()

    const el = scroller
    if (el) scheduleScrollState(el)
  }

  // When the user returns to the bottom, treat the active message as "latest".
  createEffect(
    on(
      autoScroll.userScrolled,
      (scrolled) => {
        if (scrolled) return
        setStore("messageId", undefined)
        clearMessageHash()
      },
      { defer: true },
    ),
  )

  let fill = () => {}

  const setScrollRef = (el: HTMLDivElement | undefined) => {
    scroller = el
    autoScroll.scrollRef(el)
    if (!el) return
    scheduleScrollState(el)
    fill()
  }

  const markUserScroll = () => {
    scrollMark += 1
  }

  createResizeObserver(
    () => content,
    () => {
      const el = scroller
      if (el) scheduleScrollState(el)
      fill()
    },
  )

  const historyWindow = createSessionHistoryWindow({
    sessionID: () => params.id,
    messagesReady,
    loaded: () => messages().length,
    visibleUserMessages,
    historyMore,
    historyLoading,
    loadMore: (sessionID) => sync.session.history.loadMore(sessionID),
    userScrolled: autoScroll.userScrolled,
    scroller: () => scroller,
  })

  fill = () => {
    if (fillFrame !== undefined) return

    fillFrame = requestAnimationFrame(() => {
      fillFrame = undefined

      if (!params.id || !messagesReady()) return
      if (autoScroll.userScrolled() || historyLoading()) return

      const el = scroller
      if (!el) return
      if (el.scrollHeight > el.clientHeight + 1) return
      if (historyWindow.turnStart() <= 0 && !historyMore()) return

      void historyWindow.loadAndReveal()
    })
  }

  createEffect(
    on(
      () =>
        [
          params.id,
          messagesReady(),
          historyWindow.turnStart(),
          historyMore(),
          historyLoading(),
          autoScroll.userScrolled(),
          visibleUserMessages().length,
        ] as const,
      ([id, ready, start, more, loading, scrolled]) => {
        if (!id || !ready || loading || scrolled) return
        if (start <= 0 && !more) return
        fill()
      },
      { defer: true },
    ),
  )

  const draft = (id: string) =>
    extractPromptFromParts(sync.data.part[id] ?? [], {
      directory: sdk.directory,
      attachmentName: language.t("common.attachment"),
    })

  const line = (id: string) => {
    const text = draft(id)
      .map((part) => (part.type === "image" ? `[image:${part.filename}]` : part.content))
      .join("")
      .replace(/\s+/g, " ")
      .trim()
    if (text) return text
    return `[${language.t("common.attachment")}]`
  }

  const fail = (err: unknown) => {
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: formatServerError(err, language.t),
    })
  }

  const merge = (next: NonNullable<ReturnType<typeof info>>) =>
    sync.set("session", (list) => {
      const idx = list.findIndex((item) => item.id === next.id)
      if (idx < 0) return list
      const out = list.slice()
      out[idx] = next
      return out
    })

  const roll = (sessionID: string, next: NonNullable<ReturnType<typeof info>>["revert"]) =>
    sync.set("session", (list) => {
      const idx = list.findIndex((item) => item.id === sessionID)
      if (idx < 0) return list
      const out = list.slice()
      out[idx] = { ...out[idx], revert: next }
      return out
    })

  const busy = (sessionID: string) => {
    if ((sync.data.session_status[sessionID] ?? { type: "idle" as const }).type !== "idle") return true
    return (sync.data.message[sessionID] ?? []).some(
      (item) => item.role === "assistant" && typeof item.time.completed !== "number",
    )
  }

  const draftText = (next: Prompt) => next.map((part) => ("content" in part ? part.content : "")).join("")
  const draftImages = (next: Prompt) => next.filter((part) => part.type === "image")

  const pendingModelKey = (value: string | { providerID: string; modelID: string } | undefined) => {
    if (!value) return
    if (typeof value !== "string") return value
    const divider = value.indexOf("/")
    if (divider <= 0 || divider >= value.length - 1) return
    return {
      providerID: value.slice(0, divider),
      modelID: value.slice(divider + 1),
    }
  }

  const isSteerUnavailableError = (error: unknown) =>
    typeof error === "object" && error !== null && "name" in error && error.name === "SessionSteerUnavailableError"

  const followupText = (item: Pick<FollowupDraft, "prompt">) => {
    const text = item.prompt
      .map((part) => {
        if (part.type === "image") return `[image:${part.filename}]`
        if (part.type === "file") return `[file:${part.path}]`
        if (part.type === "agent") return `@${part.name}`
        return part.content
      })
      .join("")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => !!line)

    if (text) return text
    return `[${language.t("common.attachment")}]`
  }

  const toPendingDraft = (draft: FollowupDraft): SessionPendingDraft => {
    const text = draftText(draft.prompt)
    const images = draftImages(draft.prompt)
    const preview = followupText(draft)
    const basePromptRequest = draft.pendingBaseDraft?.kind === "prompt" ? draft.pendingBaseDraft.request : undefined
    const baseCommandRequest = draft.pendingBaseDraft?.kind === "command" ? draft.pendingBaseDraft.request : undefined
    const composerState = {
      prompt: structuredClone(draft.prompt),
      context: structuredClone(draft.context),
    }

    if (text.startsWith("/")) {
      const [cmdName, ...args] = text.split(" ")
      const commandName = cmdName.slice(1)
      const customCommand = sync.data.command.find((command) => command.name === commandName)
      if (customCommand || (baseCommandRequest && commandName === baseCommandRequest.command)) {
        const { requestParts } = buildCommandRequestParts({
          prompt: draft.prompt.filter((part) => part.type !== "text"),
          context: draft.context,
          images,
          messageID: Identifier.ascending("message"),
          sessionID: draft.sessionID,
          sessionDirectory: draft.sessionDirectory,
        })
        return {
          kind: "command",
          preview,
          composer: composerState,
          request: {
            command: commandName,
            arguments: args.join(" "),
            agent: draft.agent,
            model: `${draft.model.providerID}/${draft.model.modelID}`,
            variant: draft.variant,
            parts: requestParts,
          },
        }
      }
    }

    const messageID = Identifier.ascending("message")
    const { requestParts } = buildRequestParts({
      prompt: draft.prompt,
      context: draft.context,
      images,
      text,
      messageID,
      sessionID: draft.sessionID,
      sessionDirectory: draft.sessionDirectory,
    })

    return {
      kind: "prompt",
      preview,
      composer: composerState,
      request: {
        messageID: basePromptRequest?.messageID,
        agent: draft.agent,
        model: draft.model,
        tools: basePromptRequest?.tools ? structuredClone(basePromptRequest.tools) : undefined,
        format: basePromptRequest?.format ? structuredClone(basePromptRequest.format) : undefined,
        system: basePromptRequest?.system,
        variant: draft.variant,
        parts: requestParts,
      },
    }
  }

  const pendingSelectionFromUrl = (url: string): FileSelection | undefined => {
    const queryIndex = url.indexOf("?")
    if (queryIndex === -1) return undefined
    const params = new URLSearchParams(url.slice(queryIndex + 1))
    const startLine = Number(params.get("start"))
    const endLine = Number(params.get("end"))
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return undefined
    return {
      startLine,
      endLine,
      startChar: 0,
      endChar: 0,
    }
  }

  const pendingPathFromUrl = (url: string) => {
    const decoded = decodeFilePath(stripQueryAndHash(stripFileProtocol(url)))
    return decoded.replace(/^\/([A-Za-z]:)/, "$1")
  }

  const pendingRequestPrompt = (parts: unknown[] | undefined) =>
    extractPromptFromParts((parts ?? []) as Part[], {
      directory: sdk.directory,
      attachmentName: language.t("common.attachment"),
    }).filter((part, _index, list) => !(part.type === "text" && !part.content && list.some((item) => item.type !== "text")))

  const pendingContextKey = (path: string, selection?: FileSelection, comment?: string, commentID?: string) => {
    const serialized = JSON.stringify({
        path,
        startLine: selection?.startLine,
        endLine: selection?.endLine,
        comment: comment?.trim() || undefined,
        commentID,
      })
    return checksum(serialized) ?? serialized
  }

  const pendingPromptPartKey = (part: Prompt[number]) =>
    checksum(
      JSON.stringify({
        type: part.type,
        content: "content" in part ? part.content : undefined,
        path: part.type === "file" ? part.path : undefined,
        selection: part.type === "file" ? part.selection : undefined,
        name: part.type === "agent" ? part.name : undefined,
        filename: part.type === "image" ? part.filename : undefined,
        mime: part.type === "image" ? part.mime : undefined,
        dataUrl: part.type === "image" ? part.dataUrl : undefined,
      }),
    )

  const promptContextFromPendingParts = (parts: Part[], options?: { includeFileParts?: boolean }) => {
    const items = new Map<string, FileContextItem & { key: string }>()
    const samePathSelection = (leftPath: string, leftSelection?: FileSelection, rightPath?: string, rightSelection?: FileSelection) =>
      leftPath === rightPath &&
      leftSelection?.startLine === rightSelection?.startLine &&
      leftSelection?.startChar === rightSelection?.startChar &&
      leftSelection?.endLine === rightSelection?.endLine &&
      leftSelection?.endChar === rightSelection?.endChar

    const ensure = (path: string, selection?: FileSelection, comment?: string, commentID?: string) => {
      const key = pendingContextKey(path, selection, comment, commentID)
      const existing = items.get(key)
      if (existing) return existing
      const next: FileContextItem & { key: string } = {
        key,
        type: "file" as const,
        path,
        selection,
      }
      items.set(key, next)
      return next
    }

    for (const part of parts) {
      if (part.type === "text") {
        const meta = readCommentMetadata(part.metadata)
        if (!meta) continue
        const item = ensure(meta.path, meta.selection, meta.comment, meta.commentID)
        item.comment = meta.comment
        item.commentID = meta.commentID
        item.preview = meta.preview
        item.commentOrigin = meta.origin
        continue
      }

      if (part.type !== "file") continue
      if (options?.includeFileParts === false) continue
      if (part.url.startsWith("data:")) continue
      if (part.source?.text) continue
      const path = pendingPathFromUrl(part.url)
      const selection = pendingSelectionFromUrl(part.url)
      if ([...items.values()].some((item) => samePathSelection(item.path, item.selection, path, selection))) continue
      ensure(path, selection)
    }

    return [...items.values()]
  }

  const fromPendingDraft = (draft: SessionPendingDraft) => {
    const requestAgent = draft.kind === "command" ? draft.request.agent ?? draft.request.resolved?.agent : draft.request.agent
    const requestModel =
      draft.kind === "command"
        ? pendingModelKey(draft.request.model) ?? draft.request.resolved?.model
        : pendingModelKey(draft.request.model)
    const requestVariant =
      draft.kind === "command" ? draft.request.variant ?? draft.request.resolved?.variant : draft.request.variant

    if (draft.kind === "prompt" && draft.composer.context.length === 0) {
      return {
        prompt: pendingRequestPrompt(draft.request.parts) as Prompt,
        context: promptContextFromPendingParts(draft.request.parts as Part[]),
        agent: requestAgent,
        model: requestModel,
        variant: requestVariant,
      }
    }

    if (draft.kind === "command" && (draft.request.parts?.length ?? 0) > 0) {
      const prompt = structuredClone(draft.composer.prompt) as Prompt
      const recoveredPrompt = pendingRequestPrompt(draft.request.parts).filter((part): part is Exclude<Prompt[number], { type: "text" }> => part.type !== "text")
      const seenPromptParts = new Set(prompt.map((part) => pendingPromptPartKey(part)))
      const missingPromptParts = recoveredPrompt.filter((part) => !seenPromptParts.has(pendingPromptPartKey(part)))
      const context = structuredClone(draft.composer.context) as (ContextItem & { key: string })[]
      const seenContext = new Set(
        context.map((item) => pendingContextKey(item.path, item.selection, item.comment, item.commentID)),
      )
      const missingContext = promptContextFromPendingParts(draft.request.parts as Part[], {
        includeFileParts: false,
      }).filter((item) => {
        const key = pendingContextKey(item.path, item.selection, item.comment, item.commentID)
        if (seenContext.has(key)) return false
        seenContext.add(key)
        return true
      })
      return {
        prompt: [...prompt, ...missingPromptParts] as Prompt,
        context: [...context, ...missingContext],
        agent: requestAgent,
        model: requestModel,
        variant: requestVariant,
      }
    }

    return {
      prompt: structuredClone(draft.composer.prompt) as Prompt,
      context: structuredClone(draft.composer.context) as (ContextItem & { key: string })[],
      agent: requestAgent,
      model: requestModel,
      variant: requestVariant,
    }
  }

  const refreshPending = async (sessionID: string, opts?: { force?: boolean }) => {
    if (pendingFollowups.mutating[sessionID]) return
    if (pendingFollowups.loading[sessionID] && !opts?.force) return
    const refreshVersion = nextPendingRefreshVersion(sessionID)
    const syncVersion = pendingFollowups.syncVersion[sessionID] ?? 0
    const stopProjectionVersion = currentPendingStopProjectionVersion(sessionID)
    const mutationVersion = currentPendingMutationVersion(sessionID)
    setPendingFollowups("loading", sessionID, true)
    try {
      const result = await sdk.client.session.pending({ sessionID })
      if (
        isCurrentPendingRefresh(sessionID, refreshVersion) &&
        (pendingFollowups.syncVersion[sessionID] ?? 0) === syncVersion &&
        currentPendingMutationVersion(sessionID) === mutationVersion
      ) {
        const next = result.data ?? emptyPending
        if (!shouldAcceptPendingState(sessionID, next, stopProjectionVersion)) return
        setPendingFollowups("state", sessionID, next)
      }
    } catch (err) {
      fail(err)
    } finally {
      if (isCurrentPendingRefresh(sessionID, refreshVersion)) {
        setPendingFollowups("loading", sessionID, undefined)
      }
    }
  }

  const knownPendingState = (sessionID: string) =>
    pendingFollowups.state[sessionID] ?? sync.data.session_pending[sessionID] ?? emptyPending

  const optimisticStopPending = (sessionID: string) => {
    const next = knownPendingState(sessionID)
    const rollbackState = {
      ...next,
      steer: next.steer.map((item) => ({ ...item })),
      queue: next.queue.map((item) => ({ ...item })),
    }
    const projectionVersion = nextPendingStopProjectionVersion(sessionID)
    setPendingFollowups("state", sessionID, {
      ...next,
      canSteer: false,
      paused: true,
      blockedSteers: next.blockedSteers || next.steer.length > 0,
      steer: next.steer.map((item) => ({ ...item })),
      queue: next.queue.map((item) => ({ ...item })),
    })
    return () => {
      if (currentPendingStopProjectionVersion(sessionID) !== projectionVersion) return
      pendingStopProjectionVersion.delete(sessionID)
      setPendingFollowups("state", sessionID, rollbackState)
    }
  }

  const withPendingMutation = async (
    sessionID: string,
    task: () => Promise<{ data?: SessionPending }>,
    opts?: { throwOnError?: boolean; suppressError?: (error: unknown) => boolean },
  ): Promise<PendingMutationResult> => {
    const blocked = (reason: FollowupActionBlockReason): PendingMutationResult => ({
      kind: "blocked",
      reason,
      state: knownPendingState(sessionID),
    })

    if (!pendingStateKnown(sessionID)) {
      return blocked("pending_unknown")
    }
    if (pendingFollowups.mutating[sessionID]) {
      return blocked("mutation_in_flight")
    }
    const mutationVersion = nextPendingMutationVersion(sessionID)
    const syncVersion = pendingFollowups.syncVersion[sessionID] ?? 0
    const stopProjectionVersion = currentPendingStopProjectionVersion(sessionID)
    setPendingFollowups("mutating", sessionID, true)
    try {
      const result = await task()
      let next = result.data ?? emptyPending
      if (isCurrentPendingMutation(sessionID, mutationVersion) && (pendingFollowups.syncVersion[sessionID] ?? 0) === syncVersion) {
        if (!shouldAcceptPendingState(sessionID, next, stopProjectionVersion)) {
          return {
            kind: "applied",
            state: knownPendingState(sessionID),
          }
        }
        setPendingFollowups("state", sessionID, next)
      } else {
        next = knownPendingState(sessionID)
      }
      return {
        kind: "applied",
        state: next,
      }
    } catch (err) {
      if (!opts?.suppressError?.(err)) fail(err)
      if (opts?.throwOnError) throw err
      return {
        kind: "failed",
        error: err,
        state: knownPendingState(sessionID),
      }
    } finally {
      if (isCurrentPendingMutation(sessionID, mutationVersion)) {
        setPendingFollowups("mutating", sessionID, undefined)
      }
    }
  }

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return
    void refreshPending(sessionID, { force: true })
    const timer = window.setInterval(() => {
      void refreshPending(sessionID)
    }, 1000)
    onCleanup(() => window.clearInterval(timer))
  })

  createEffect(
    on(
      () => [params.id, sync.data.session_status[params.id ?? ""]?.type] as const,
      ([sessionID]) => {
        if (!sessionID) return
        void refreshPending(sessionID, { force: true })
      },
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [params.id, sync.data.session_pending[params.id ?? ""]] as const,
      ([sessionID, pending]) => {
        if (!sessionID || !pending) return
        if (!shouldAcceptPendingState(sessionID, pending)) return
        batch(() => {
          setPendingFollowups("syncVersion", sessionID, (value) => (value ?? 0) + 1)
          setPendingFollowups("state", sessionID, pending)
        })
      },
      { defer: true },
    ),
  )

  const currentPending = createMemo(() => {
    const id = params.id
    if (!id) return emptyPending
    return knownPendingState(id)
  })

  const pendingReady = createMemo(() => {
    const id = params.id
    if (!id) return true
    return pendingFollowups.state[id] !== undefined || sync.data.session_pending[id] !== undefined
  })

  const localEditingID = createMemo(() => {
    const id = params.id
    if (!id) return
    return pendingFollowups.localEdit[id]
  })

  const composerHasDraft = createMemo(() => {
    const text = draftText(prompt.current()).trim()
    return text.length > 0 || prompt.current().some((part) => part.type === "image") || prompt.context.items().length > 0
  })

  const effectiveEditingID = createMemo(() => {
    const localEdit = localEditingID()
    if (localEdit && currentPending().editing === localEdit && currentPending().editingOwner === pendingEditorID) {
      return localEdit
    }
    if (composerHasDraft()) return
    if (currentPending().editingOwner === pendingEditorID) return currentPending().editing
    return
  })

  const historyMutationBlocked = createMemo(() => {
    const id = params.id
    return !!effectiveEditingID() || (!!id && !pendingReady())
  })

  const submitBlockedReason = createMemo(() => {
    const id = params.id
    if (!id) return
    if (!pendingReady() && !effectiveEditingID()) {
      return language.t("session.followupDock.pendingBlocked")
    }
    if (!!currentPending().editing && !effectiveEditingID() && busy(id)) {
      return language.t("session.followupDock.editingBlocked")
    }
    if (
      !effectiveEditingID() &&
      (currentPending().blockedSteers ||
        (currentPending().paused && (currentPending().steer.length > 0 || currentPending().queue.length > 0)))
    ) {
      return language.t("session.followupDock.pendingBlocked")
    }
    if (!busy(id) && !effectiveEditingID() && (currentPending().steer.length > 0 || currentPending().queue.length > 0)) {
      return language.t("session.followupDock.pendingBlocked")
    }
    return
  })

  useSessionCommands({
    navigateMessageByOffset,
    setActiveMessage,
    focusInput,
    review: reviewTab,
    historyMutationBlocked,
  })

  const editingFollowup = createMemo(() => {
    const id = params.id
    if (!id) return
    const editID = effectiveEditingID()
    if (!editID) return
    const pending = currentPending()
    if (pending.editing !== editID) return
    const item = [...pending.steer, ...pending.queue].find((entry) => entry.id === editID)
    if (!item) return
    const draft = fromPendingDraft(item.draft)
    return {
      id: item.id,
      prompt: draft.prompt,
      context: draft.context,
      agent: draft.agent,
      model: draft.model,
      variant: draft.variant,
      baseDraft: structuredClone(item.draft),
    }
  })

  createEffect(() => {
    const id = params.id
    if (!id) return
    if (currentPending().editing) return
    const loaded = pendingFollowups.editLoaded[id]
    if (!loaded) return
    batch(() => {
      setPendingFollowups("editLoaded", id, undefined)
        if (!pendingFollowups.localEdit[id]) {
          comments.clear()
          prompt.reset()
          clearPromptContext()
        }
      })
  })

  createEffect(() => {
    const id = params.id
    if (!id) return
    const localEdit = pendingFollowups.localEdit[id]
    if (!localEdit) return
    if (currentPending().editing === localEdit) return
    batch(() => {
      setPendingFollowups("localEdit", id, undefined)
      setPendingFollowups("editLoaded", id, undefined)
      comments.clear()
      prompt.reset()
      clearPromptContext()
    })
  })

  const queueEnabled = createMemo(() => {
    const id = params.id
    if (!id) return false
    if (!pendingReady()) return false
    const pending = currentPending()
    return busy(id) && !composer.blocked() && !isChildSession() && !pending.paused && !pending.blockedSteers && !pending.editing
  })

  const pendingCanSteer = createMemo(() => {
    const pending = currentPending()
    return pending.canSteer && !pending.paused && !pending.blockedSteers
  })

  const shouldQueueFollowup = (event: Event) => {
    if (!queueEnabled()) return false
    if (!pendingCanSteer()) return true
    return event instanceof KeyboardEvent && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
  }

  const shouldSteerFollowup = createMemo(() => queueEnabled() && pendingCanSteer())

  const queueFollowup = (draft: FollowupDraft) =>
    withPendingMutation(
      draft.sessionID,
      () =>
        sdk.client.session.pendingAdd({
          sessionID: draft.sessionID,
          lane: "queue",
          draft: toPendingDraft(draft),
        }),
      { throwOnError: true },
    )

  const steerFollowup = async (draft: FollowupDraft) => {
    try {
      return await withPendingMutation(
        draft.sessionID,
        () =>
          sdk.client.session.pendingAdd({
            sessionID: draft.sessionID,
            lane: "steer",
            draft: toPendingDraft(draft),
          }),
        { throwOnError: true, suppressError: isSteerUnavailableError },
      )
    } catch (err) {
      if (!isSteerUnavailableError(err)) throw err
      await refreshPending(draft.sessionID, { force: true }).catch(() => {})
      return {
        kind: "blocked",
        reason: "cannot_steer_now",
        state: knownPendingState(draft.sessionID),
      } satisfies PendingMutationResult
    }
  }

  const movePendingUp = (itemID: string) => {
    const sessionID = params.id
    if (!sessionID) return
    return withPendingMutation(sessionID, () => sdk.client.session.pendingMoveUp({ sessionID, itemID }))
  }

  const movePendingDown = (itemID: string) => {
    const sessionID = params.id
    if (!sessionID) return
    return withPendingMutation(sessionID, () => sdk.client.session.pendingMoveDown({ sessionID, itemID }))
  }

  const movePending = (itemID: string, lane: "steer" | "queue") => {
    const sessionID = params.id
    if (!sessionID) return
    return withPendingMutation(
      sessionID,
      () => sdk.client.session.pendingMoveLane({ sessionID, itemID, lane }),
      lane === "steer"
        ? {
            throwOnError: true,
          }
        : undefined,
    ).catch((err) => {
      if (lane === "steer" && isSteerUnavailableError(err)) {
        void refreshPending(sessionID, { force: true })
        return {
          kind: "blocked",
          reason: "cannot_steer_now",
          state: knownPendingState(sessionID),
        } satisfies PendingMutationResult
      }
      throw err
    })
  }

  const deletePending = async (itemID: string) => {
    const sessionID = params.id
    if (!sessionID) return
    const next = await withPendingMutation(sessionID, () =>
      sdk.client.session.pendingDelete({
        sessionID,
        itemID,
        editorID: currentPending().editing === itemID ? pendingEditorID : undefined,
      }),
    )
    if (next.kind === "applied" && effectiveEditingID() === itemID && next.state.editing !== itemID) {
      batch(() => {
        setPendingFollowups("localEdit", sessionID, undefined)
        setPendingFollowups("editLoaded", sessionID, undefined)
        comments.clear()
        prompt.reset()
        clearPromptContext()
      })
    }
    return next
  }

  const editFollowup = async (itemID: string) => {
    const sessionID = params.id
    if (!sessionID) return
    setPendingFollowups("editLoaded", sessionID, undefined)
    const next = await withPendingMutation(sessionID, () =>
      sdk.client.session.pendingEditStart({
        sessionID,
        itemID,
        editorID: pendingEditorID,
      }),
    )
    if (next.kind === "applied") {
      setPendingFollowups("localEdit", sessionID, next.state.editing === itemID ? itemID : undefined)
    }
    return next
  }

  const clearFollowupEdit = () => {
    const sessionID = params.id
    const itemID = effectiveEditingID()
    if (!sessionID || !itemID) return
    setPendingFollowups("localEdit", sessionID, itemID)
    setPendingFollowups("editLoaded", sessionID, itemID)
  }

  const commitFollowupEdit = async (draft: FollowupDraft) => {
    const sessionID = params.id
    const itemID = effectiveEditingID()
    if (!sessionID || !itemID) {
      return {
        kind: "blocked",
        reason: "blocked_by_pending",
      } satisfies PendingMutationResult
    }
    const next = await withPendingMutation(sessionID, () =>
      sdk.client.session.pendingEditCommit({
        sessionID,
        itemID,
        editorID: pendingEditorID,
        draft: toPendingDraft(draft),
      }),
    )
    if (next.kind === "applied") {
      batch(() => {
        setPendingFollowups("localEdit", sessionID, next.state.editing === itemID ? itemID : undefined)
        setPendingFollowups("editLoaded", sessionID, undefined)
      })
    }
    return next
  }

  const cancelFollowupEdit = async () => {
    const sessionID = params.id
    const itemID = effectiveEditingID()
    if (!sessionID || !itemID) {
      return {
        kind: "blocked",
        reason: "blocked_by_pending",
      } satisfies PendingMutationResult
    }
    const next = await withPendingMutation(sessionID, () =>
      sdk.client.session.pendingEditCancel({
        sessionID,
        itemID,
        editorID: pendingEditorID,
      }),
    )
    if (next.kind === "applied") {
      batch(() => {
        setPendingFollowups("localEdit", sessionID, next.state.editing === itemID ? itemID : undefined)
        setPendingFollowups("editLoaded", sessionID, undefined)
      })
    }
    return next
  }

  const haltForHistoryMutation = (sessionID: string) =>
    busy(sessionID) ? sdk.client.session.stop({ sessionID }) : Promise.resolve()

  const revertMutation = useMutation(() => ({
    mutationFn: async (input: { sessionID: string; messageID: string }) => {
      if (historyMutationBlocked()) return
      const prev = prompt.current().slice()
      const prevContext = prompt.context.items().slice()
      const last = info()?.revert
      const value = draft(input.messageID)
      batch(() => {
        roll(input.sessionID, { messageID: input.messageID })
        clearPromptContext()
        prompt.set(value)
      })
      await haltForHistoryMutation(input.sessionID)
        .then(() => sdk.client.session.revert(input))
        .then((result) => {
          if (result.data) merge(result.data)
        })
        .catch((err) => {
          batch(() => {
            roll(input.sessionID, last)
            restorePromptContext(prevContext)
            prompt.set(prev)
          })
          fail(err)
        })
    },
  }))

  const restoreMutation = useMutation(() => ({
    mutationFn: async (id: string) => {
      const sessionID = params.id
      if (!sessionID) return
      if (historyMutationBlocked()) return

      const next = userMessages().find((item) => item.id > id)
      const prev = prompt.current().slice()
      const prevContext = prompt.context.items().slice()
      const last = info()?.revert

      batch(() => {
        roll(sessionID, next ? { messageID: next.id } : undefined)
        if (next) {
          clearPromptContext()
          prompt.set(draft(next.id))
          return
        }
        clearPromptContext()
        prompt.reset()
      })

      const task = !next
        ? haltForHistoryMutation(sessionID).then(() => sdk.client.session.unrevert({ sessionID }))
        : haltForHistoryMutation(sessionID).then(() =>
            sdk.client.session.revert({
              sessionID,
              messageID: next.id,
            }),
          )

      await task
        .then((result) => {
          if (result.data) merge(result.data)
        })
        .catch((err) => {
          batch(() => {
            roll(sessionID, last)
            restorePromptContext(prevContext)
            prompt.set(prev)
          })
          fail(err)
        })
    },
  }))

  const reverting = createMemo(() => revertMutation.isPending || restoreMutation.isPending)
  const restoring = createMemo(() => (restoreMutation.isPending ? restoreMutation.variables : undefined))

  const revert = (input: { sessionID: string; messageID: string }) => {
    if (reverting() || historyMutationBlocked()) return
    return revertMutation.mutateAsync(input)
  }

  const restore = (id: string) => {
    if (!params.id || reverting() || historyMutationBlocked()) return
    return restoreMutation.mutateAsync(id)
  }

  const rolled = createMemo(() => {
    const id = revertMessageID()
    if (!id) return []
    return userMessages()
      .filter((item) => item.id >= id)
      .map((item) => ({ id: item.id, text: line(item.id) }))
  })

  const actions = { revert }

  const resumePending = () => {
    const sessionID = params.id
    if (!sessionID) return
    return withPendingMutation(sessionID, () => sdk.client.session.pendingResume({ sessionID }))
  }

  const moveAllSteersToQueue = () => {
    const sessionID = params.id
    if (!sessionID) return
    return withPendingMutation(sessionID, () => sdk.client.session.pendingMoveAllSteersToQueue({ sessionID }))
  }

  const pendingBlockedBySteers = createMemo(() => {
    return currentPending().blockedSteers
  })

  const pendingLoading = createMemo(() => {
    const sessionID = params.id
    if (!sessionID) return false
    return (
      !!pendingFollowups.mutating[sessionID] ||
      !!pendingFollowups.loading[sessionID] ||
      (pendingFollowups.state[sessionID] === undefined && sync.data.session_pending[sessionID] === undefined)
    )
  })

  const pendingRows = (lane: "steer" | "queue", items: SessionPendingItem[]) => {
    const editingID = currentPending().editing
    const locked = pendingLoading() || !!editingID
    const canPromote = lane === "steer" || pendingCanSteer()

    return items.map((item, index) => ({
      id: item.id,
      text: item.draft.preview,
      editing: editingID === item.id,
      disableUp: locked || index === 0,
      disableDown: locked || index === items.length - 1,
      disableMoveLane: locked || !canPromote,
      disableEdit: !!editingID || composerHasDraft() || pendingLoading(),
      editHint:
        !pendingLoading() && !editingID && composerHasDraft()
          ? language.t("session.followupDock.editDisabledDraft")
          : undefined,
      disableDelete:
        pendingLoading() ||
        (editingID === item.id && !!currentPending().editingOwner && currentPending().editingOwner !== pendingEditorID),
    }))
  }

  createResizeObserver(
    () => promptDock,
    ({ height }) => {
      const next = Math.ceil(height)

      if (next === dockHeight) return

      const el = scroller
      const delta = next - dockHeight
      const stick = el
        ? !autoScroll.userScrolled() || el.scrollHeight - el.clientHeight - el.scrollTop < 10 + Math.max(0, delta)
        : false

      dockHeight = next

      if (stick) autoScroll.forceScrollToBottom()

      if (el) scheduleScrollState(el)
      fill()
    },
  )

  const { clearMessageHash, scrollToMessage } = useSessionHashScroll({
    sessionKey,
    sessionID: () => params.id,
    messagesReady,
    visibleUserMessages,
    historyMore,
    historyLoading,
    loadMore: (sessionID) => sync.session.history.loadMore(sessionID),
    turnStart: historyWindow.turnStart,
    currentMessageId: () => store.messageId,
    pendingMessage: () => ui.pendingMessage,
    setPendingMessage: (value) => setUi("pendingMessage", value),
    setActiveMessage,
    setTurnStart: historyWindow.setTurnStart,
    autoScroll,
    scroller: () => scroller,
    anchor,
    scheduleScrollState,
    consumePendingMessage: layout.pendingMessage.consume,
  })

  createEffect(
    on(
      () => params.id,
      (id) => {
        if (!id) requestAnimationFrame(() => inputRef?.focus())
      },
    ),
  )

  onMount(() => {
    makeEventListener(document, "keydown", handleKeyDown)
  })

  onCleanup(() => {
    if (reviewFrame !== undefined) cancelAnimationFrame(reviewFrame)
    if (refreshFrame !== undefined) cancelAnimationFrame(refreshFrame)
    if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
    if (todoFrame !== undefined) cancelAnimationFrame(todoFrame)
    if (todoTimer !== undefined) window.clearTimeout(todoTimer)
    if (diffFrame !== undefined) cancelAnimationFrame(diffFrame)
    if (diffTimer !== undefined) window.clearTimeout(diffTimer)
    if (scrollStateFrame !== undefined) cancelAnimationFrame(scrollStateFrame)
    if (fillFrame !== undefined) cancelAnimationFrame(fillFrame)
  })

  return (
    <div class="relative bg-background-base size-full overflow-hidden flex flex-col">
      <SessionHeader />
      <div class="flex-1 min-h-0 flex flex-col md:flex-row">
        <Show when={!isDesktop() && !!params.id}>
          <Tabs value={store.mobileTab} class="h-auto">
            <Tabs.List>
              <Tabs.Trigger
                value="session"
                class="!w-1/2 !max-w-none"
                classes={{ button: "w-full" }}
                onClick={() => setStore("mobileTab", "session")}
              >
                {language.t("session.tab.session")}
              </Tabs.Trigger>
              <Tabs.Trigger
                value="changes"
                class="!w-1/2 !max-w-none !border-r-0"
                classes={{ button: "w-full" }}
                onClick={() => setStore("mobileTab", "changes")}
              >
                {hasReview()
                  ? language.t("session.review.filesChanged", { count: reviewCount() })
                  : language.t("session.review.change.other")}
              </Tabs.Trigger>
            </Tabs.List>
          </Tabs>
        </Show>

        {/* Session panel */}
        <div
          classList={{
            "@container relative shrink-0 flex flex-col min-h-0 h-full bg-background-stronger flex-1 md:flex-none": true,
            "transition-[width] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width] motion-reduce:transition-none":
              !size.active() && !ui.reviewSnap,
          }}
          style={{
            width: sessionPanelWidth(),
          }}
        >
          <div class="flex-1 min-h-0 overflow-hidden">
            <Switch>
              <Match when={params.id}>
                <Show when={messagesReady()}>
                  <MessageTimeline
                    mobileChanges={mobileChanges()}
                    mobileFallback={reviewContent({
                      diffStyle: "unified",
                      classes: {
                        root: "pb-8",
                        header: "px-4",
                        container: "px-4",
                      },
                      loadingClass: "px-4 py-4 text-text-weak",
                      emptyClass: "h-full pb-64 -mt-4 flex flex-col items-center justify-center text-center gap-6",
                    })}
                    actions={actions}
                    scroll={ui.scroll}
                    onResumeScroll={resumeScroll}
                    setScrollRef={setScrollRef}
                    onScheduleScrollState={scheduleScrollState}
                    onAutoScrollHandleScroll={autoScroll.handleScroll}
                    onMarkScrollGesture={markScrollGesture}
                    hasScrollGesture={hasScrollGesture}
                    onUserScroll={markUserScroll}
                    onTurnBackfillScroll={historyWindow.onScrollerScroll}
                    onAutoScrollInteraction={autoScroll.handleInteraction}
                    centered={centered()}
                    setContentRef={(el) => {
                      content = el
                      autoScroll.contentRef(el)

                      const root = scroller
                      if (root) scheduleScrollState(root)
                    }}
                    turnStart={historyWindow.turnStart()}
                    historyMore={historyMore()}
                    historyLoading={historyLoading()}
                    onLoadEarlier={() => {
                      void historyWindow.loadAndReveal()
                    }}
                    renderedUserMessages={historyWindow.renderedUserMessages()}
                    anchor={anchor}
                  />
                </Show>
              </Match>
              <Match when={true}>
                <NewSessionView worktree={newSessionWorktree()} />
              </Match>
            </Switch>
          </div>

          <SessionComposerRegion
            state={composer}
            ready={!store.deferRender && messagesReady()}
            centered={centered()}
            inputRef={(el) => {
              inputRef = el
            }}
            newSessionWorktree={newSessionWorktree()}
            onNewSessionWorktreeReset={() => setStore("newSessionWorktree", "main")}
            onSubmit={() => {
              comments.clear()
              resumeScroll()
            }}
            onResponseSubmit={resumeScroll}
            followup={
              params.id && !isChildSession()
                ? {
                    queue: shouldQueueFollowup,
                    steer: shouldSteerFollowup,
                    pending: {
                      ready: pendingReady(),
                      paused: currentPending().paused,
                      editing: !!currentPending().editing,
                      blockedBySteers: pendingBlockedBySteers(),
                      loading: pendingLoading(),
                      steer: pendingRows("steer", currentPending().steer),
                      queue: pendingRows("queue", currentPending().queue),
                      onResume: () => {
                        void resumePending()
                      },
                      onMoveAllSteersToQueue: () => {
                        void moveAllSteersToQueue()
                      },
                      onMoveUp: (id) => {
                        void movePendingUp(id)
                      },
                      onMoveDown: (id) => {
                        void movePendingDown(id)
                      },
                      onMoveLane: (id, lane) => {
                        void movePending(id, lane)
                      },
                      onEdit: (id) => {
                        void editFollowup(id)
                      },
                      onDelete: (id) => {
                        void deletePending(id)
                      },
                    },
                    editingID: effectiveEditingID(),
                    edit: editingFollowup(),
    submitBlockedReason: submitBlockedReason(),
                    onQueue: queueFollowup,
                    onSteer: steerFollowup,
                    onAbort: () => {
                      const rollback = optimisticStopPending(params.id!)
                      void refreshPending(params.id!, { force: true })
                      return rollback
                    },
                    onEditCancel: cancelFollowupEdit,
                    onEditSubmit: commitFollowupEdit,
                    onEditLoaded: clearFollowupEdit,
                  }
                : undefined
            }
            revert={
              rolled().length > 0
                ? {
                    items: rolled(),
                    restoring: restoring(),
                    disabled: reverting() || historyMutationBlocked(),
                    onRestore: restore,
                  }
                : undefined
            }
            setPromptDockRef={(el) => {
              promptDock = el
            }}
          />

          <Show when={desktopReviewOpen()}>
            <div onPointerDown={() => size.start()}>
              <ResizeHandle
                direction="horizontal"
                size={layout.session.width()}
                min={450}
                max={typeof window === "undefined" ? 1000 : window.innerWidth * 0.45}
                onResize={(width) => {
                  size.touch()
                  layout.session.resize(width)
                }}
              />
            </div>
          </Show>
        </div>

        <SessionSidePanel
          canReview={canReview}
          diffs={reviewDiffs}
          diffsReady={reviewReady}
          empty={reviewEmptyText}
          hasReview={hasReview}
          reviewCount={reviewCount}
          reviewPanel={reviewPanel}
          activeDiff={tree.activeDiff}
          focusReviewDiff={focusReviewDiff}
          reviewSnap={ui.reviewSnap}
          size={size}
        />
      </div>

      <TerminalPanel />
    </div>
  )
}
