import type { Event } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { makeEventListener } from "@solid-primitives/event-listener"
import { type Accessor, batch, createMemo, onCleanup, onMount } from "solid-js"
import { createSdkForServer, createV2ClientForServer } from "@/utils/server"
import { useLanguage } from "./language"
import { usePlatform } from "./platform"
import { ServerConnection, useServer } from "./server"
import { createRefCountMap } from "@/utils/refcount"
import { pathKey } from "@/utils/path-key"
import { useGlobal } from "./global"
import { ServerScope } from "@/utils/server-scope"
import { createV2Backend } from "./backend-v2"
import type { AppEvent, LocationRef } from "./backend"

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const describeError = (error: unknown) => {
  if (!(error instanceof Error)) return String(error)
  const cause = "cause" in error ? error.cause : undefined
  if (cause === undefined) return `${error.name}: ${error.message}`
  if (cause instanceof Error) return `${error.name}: ${error.message}; caused by ${cause.name}: ${cause.message}`
  return `${error.name}: ${error.message}; caused by ${String(cause)}`
}

const isStreamClosed = (error: unknown, signal?: AbortSignal) => isAbortError(error) || signal?.aborted === true
type QueuedServerEvent = { directory: string; payload: Event }

const coalescedKey = (event: QueuedServerEvent) => {
  if (event.payload.type === "lsp.updated") return `lsp.updated:${event.directory}`
  if (event.payload.type === "message.part.updated") {
    const part = event.payload.properties.part
    return `message.part.updated:${event.directory}:${part.messageID}:${part.id}`
  }
  return undefined
}

export function enqueueServerEvent(queue: QueuedServerEvent[], event: QueuedServerEvent) {
  const key = coalescedKey(event)
  const previous = queue[queue.length - 1]
  if (key && previous && coalescedKey(previous) === key) {
    queue[queue.length - 1] = event
    return false
  }
  queue.push(event)
  return true
}

export function coalesceServerEvents(events: QueuedServerEvent[]) {
  const output: QueuedServerEvent[] = []
  events.forEach((event) => {
    if (event.payload.type !== "message.part.delta") {
      output.push(event)
      return
    }
    const props = event.payload.properties
    const previous = output[output.length - 1]
    if (
      !previous ||
      previous.payload.type !== "message.part.delta" ||
      previous.directory !== event.directory ||
      previous.payload.properties.messageID !== props.messageID ||
      previous.payload.properties.partID !== props.partID ||
      previous.payload.properties.field !== props.field
    ) {
      output.push({
        directory: event.directory,
        payload: { ...event.payload, properties: { ...props } },
      })
      return
    }
    output[output.length - 1] = {
      directory: event.directory,
      payload: {
        ...event.payload,
        properties: { ...props, delta: previous.payload.properties.delta + props.delta },
      },
    }
  })
  return output
}

export function resumeStreamAfterPageShow(event: PageTransitionEvent, start: () => unknown) {
  if (!event.persisted) return
  start()
}

export function selectEventFetch<T>(url: string, platformFetch: T | undefined): T | undefined {
  if (!platformFetch) return
  try {
    const parsed = new URL(url)
    const loopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    if (parsed.protocol === "http:" && loopback) return
  } catch {
    return platformFetch
  }
  return platformFetch
}

export function v2EventChannels(directory: string) {
  const channel = pathKey(directory)
  return channel === "global" ? [channel] : [channel, "global"]
}

const MAX_V2_SESSION_HANDOFF_EVENTS = 500

export function createV2SessionHandoffBuffer(limit = MAX_V2_SESSION_HANDOFF_EVENTS) {
  const sessions = new Map<string, AppEvent[]>()

  return {
    prepare(sessionID: string) {
      sessions.set(sessionID, [])
    },
    record(event: AppEvent) {
      const sessionID = v2EventSessionID(event)
      if (!sessionID) return
      const events = sessions.get(sessionID)
      if (!events) return
      events.push(event)
      if (events.length > limit) events.splice(0, events.length - limit)
    },
    read(sessionID: string) {
      return [...(sessions.get(sessionID) ?? [])]
    },
    complete(sessionID: string) {
      sessions.delete(sessionID)
    },
  }
}

function v2EventSessionID(event: AppEvent) {
  if (event.type === "timeline.updated") return event.item.sessionID
  if (
    event.type === "timeline.removed" ||
    event.type === "session.resync" ||
    event.type === "session.activity" ||
    event.type === "session.pending.changed" ||
    event.type === "session.pending.promoted" ||
    event.type === "session.deleted" ||
    event.type === "session.error"
  )
    return event.sessionID
  if (event.type === "session.created" || event.type === "session.updated") return event.session.id
  if (event.type === "permission.requested") return event.request.sessionID
  if (event.type === "permission.replied" || event.type === "question.replied" || event.type === "question.rejected")
    return event.sessionID
  if (event.type === "question.requested") return event.request.sessionID
}

function createServerSdkContextBase(server: ServerConnection.Any, scope: ServerScope) {
  const platform = usePlatform()
  const abort = new AbortController()

  const eventFetch = selectEventFetch(server.http.url, platform.fetch)

  const eventSdk = createSdkForServer({
    signal: abort.signal,
    fetch: eventFetch,
    server: server.http,
  })
  const emitter = createGlobalEmitter<{
    [key: string]: Event
  }>()

  type Queued = QueuedServerEvent
  const FLUSH_FRAME_MS = 16
  const STREAM_YIELD_MS = 8
  const RECONNECT_DELAY_MS = 250

  let queue: Queued[] = []
  let buffer: Queued[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined

    if (queue.length === 0) return

    const events = queue
    queue = buffer
    buffer = events
    queue.length = 0

    last = Date.now()
    const output = coalesceServerEvents(events)
    batch(() => {
      output.forEach((event) => emitter.emit(pathKey(event.directory), event.payload))
    })

    buffer.length = 0
  }

  const schedule = () => {
    if (timer) return
    const elapsed = Date.now() - last
    timer = setTimeout(flush, Math.max(0, FLUSH_FRAME_MS - elapsed))
  }

  let streamErrorLogged = false
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  let attempt: AbortController | undefined
  let run: Promise<void> | undefined
  let started = false
  let generation = 0
  const HEARTBEAT_TIMEOUT_MS = 15_000
  let lastEventAt = Date.now()
  let heartbeat: ReturnType<typeof setTimeout> | undefined
  const resetHeartbeat = () => {
    lastEventAt = Date.now()
    if (heartbeat) clearTimeout(heartbeat)
    heartbeat = setTimeout(() => {
      attempt?.abort()
    }, HEARTBEAT_TIMEOUT_MS)
  }
  const clearHeartbeat = () => {
    if (!heartbeat) return
    clearTimeout(heartbeat)
    heartbeat = undefined
  }

  const start = () => {
    if (started) return run
    started = true
    const active = ++generation
    const previous = run
    const current = (async () => {
      if (previous) await previous
      // oxlint-disable-next-line no-unmodified-loop-condition -- `started` is set to false by stop() which also aborts; both flags are checked to allow graceful exit
      while (!abort.signal.aborted && started && generation === active) {
        attempt = new AbortController()
        lastEventAt = Date.now()
        const onAbort = () => {
          attempt?.abort()
        }
        abort.signal.addEventListener("abort", onAbort)
        try {
          const events = await eventSdk.global.event({
            signal: attempt.signal,
            onSseError: (error) => {
              if (isStreamClosed(error, attempt?.signal)) return
              if (streamErrorLogged) return
              streamErrorLogged = true
              console.error("[global-sdk] event stream error", {
                url: server.http.url,
                fetch: eventFetch ? "platform" : "webview",
                error,
              })
            },
          })
          let yielded = Date.now()
          resetHeartbeat()
          for await (const event of events.stream) {
            resetHeartbeat()
            streamErrorLogged = false
            if (event.payload.type !== "sync") {
              const directory = event.directory ?? "global"
              const payload = event.payload as Event
              if (enqueueServerEvent(queue, { directory, payload })) schedule()
            }

            if (Date.now() - yielded < STREAM_YIELD_MS) continue
            yielded = Date.now()
            await wait(0)
          }
        } catch (error) {
          if (!isStreamClosed(error, attempt?.signal) && !streamErrorLogged) {
            streamErrorLogged = true
            console.error("[global-sdk] event stream failed", {
              url: server.http.url,
              fetch: eventFetch ? "platform" : "webview",
              error,
            })
          }
        } finally {
          abort.signal.removeEventListener("abort", onAbort)
          attempt = undefined
          clearHeartbeat()
        }

        if (abort.signal.aborted || !started || generation !== active) return
        await wait(RECONNECT_DELAY_MS)
      }
    })().finally(() => {
      if (run !== current) return
      run = undefined
      flush()
    })
    run = current
    return run
  }

  const stop = () => {
    started = false
    generation++
    attempt?.abort()
    clearHeartbeat()
  }

  onMount(() => {
    makeEventListener(window, "pagehide", () => {
      stop()
      stopV2()
    })
    makeEventListener(window, "pageshow", (event) => resumeStreamAfterPageShow(event, startAll))
    makeEventListener(document, "visibilitychange", () => {
      if (document.visibilityState !== "visible") return
      if (!started) return
      if (Date.now() - lastEventAt < HEARTBEAT_TIMEOUT_MS) return
      attempt?.abort()
    })
  })

  onCleanup(() => {
    stop()
    stopV2()
    abort.abort()
    flush()
  })

  const sdk = createSdkForServer({
    server: server.http,
    fetch: platform.fetch,
    throwOnError: true,
  })
  const v2Client = createV2ClientForServer({
    server: server.http,
    fetch: platform.fetch,
  })
  const v2Backend = createV2Backend(v2Client)
  const v2EventClient = createV2ClientForServer({
    server: server.http,
    fetch: eventFetch,
  })
  const v2EventBackend = createV2Backend(v2EventClient)
  const v2Emitter = createGlobalEmitter<{ [key: string]: AppEvent }>()
  const v2Handoff = createV2SessionHandoffBuffer()
  let v2Started = false
  let v2Run: Promise<void> | undefined
  let v2Attempt: AbortController | undefined
  let v2StreamErrorLogged = false
  let v2Generation = 0

  const startV2 = () => {
    if (v2Started) return v2Run
    v2Started = true
    const active = ++v2Generation
    const previous = v2Run
    const current = (async () => {
      if (previous) await previous
      while (!abort.signal.aborted && v2Started && v2Generation === active) {
        const attempt = new AbortController()
        v2Attempt = attempt
        const onAbort = () => attempt.abort()
        abort.signal.addEventListener("abort", onAbort)
        try {
          for await (const envelope of v2EventBackend.common.events.subscribe({ signal: attempt.signal })) {
            v2StreamErrorLogged = false
            const directory = pathKey(envelope.location?.directory ?? "global")
            v2Handoff.record(envelope.event)
            v2Emitter.emit(directory, envelope.event)
          }
        } catch (error) {
          if (!isStreamClosed(error, attempt.signal) && !v2StreamErrorLogged) {
            v2StreamErrorLogged = true
            console.error(`[v2-backend] event stream failed (${server.http.url}): ${describeError(error)}`)
          }
        } finally {
          abort.signal.removeEventListener("abort", onAbort)
          if (v2Attempt === attempt) v2Attempt = undefined
        }

        if (abort.signal.aborted || !v2Started || v2Generation !== active) return
        await wait(RECONNECT_DELAY_MS)
      }
    })().finally(() => {
      if (v2Run === current) v2Run = undefined
    })
    v2Run = current
    return current
  }

  const stopV2 = () => {
    v2Started = false
    v2Generation++
    v2Attempt?.abort()
  }

  const startAll = () => {
    const legacy = start()
    const modern = startV2()
    return Promise.all([legacy, modern])
  }

  return {
    server,
    scope,
    url: server.http.url,
    client: sdk,
    event: {
      on: emitter.on.bind(emitter),
      listen: emitter.listen.bind(emitter),
      start: startAll,
    },
    v2: {
      backend: v2Backend,
      createBackend: (location?: LocationRef) => createV2Backend(v2Client, location),
      handoff: v2Handoff,
      event: {
        on: v2Emitter.on.bind(v2Emitter),
        listen: v2Emitter.listen.bind(v2Emitter),
        start: startV2,
      },
    },
    createClient(opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">) {
      return createSdkForServer({
        server: server.http,
        fetch: platform.fetch,
        ...opts,
      })
    },
  }
}

type ServerSDKBase = ReturnType<typeof createServerSdkContextBase>
export type ServerSDK = ServerSDKBase & {
  ensureDirSdkContext: (directory: string) => ReturnType<typeof createDirSdkContext>
}

export function createServerSdkContext(server: ServerConnection.Any, scope: ServerScope): ServerSDK {
  const sdk = createServerSdkContextBase(server, scope)
  return Object.assign(sdk, {
    ensureDirSdkContext: createRefCountMap((dir) => createDirSdkContext(dir, sdk), undefined, pathKey),
  })
}

export const { use: useServerSDK, provider: ServerSDKProvider } = createSimpleContext({
  name: "ServerSDK",
  // Returns an accessor so the resolved server can change reactively (e.g. a
  // /new-session draft retargeting its server) without re-instantiating the subtree.
  init: (props: { server?: Accessor<ServerConnection.Any | undefined> }) => {
    const global = useGlobal()
    const language = useLanguage()
    const server = useServer()

    return createMemo<ServerSDK>(() => {
      const conn = props.server?.() ?? server.current
      if (!conn) throw new Error(language.t("error.serverSDK.noServerAvailable"))
      return global.ensureServerCtx(conn).sdk
    })
  },
})

type SDKEventMap = {
  [key in Event["type"]]: Extract<Event, { type: key }>
}

function createDirSdkContext(directory: string, serverSDK: ServerSDKBase) {
  const client = serverSDK.createClient({
    directory,
    throwOnError: true,
  })

  const emitter = createGlobalEmitter<SDKEventMap>()
  const v2Emitter = createGlobalEmitter<{ [key: string]: AppEvent }>()

  const unsub = serverSDK.event.on(pathKey(directory), (event) => {
    emitter.emit(event.type, event)
  })
  const unsubV2 = v2EventChannels(directory).map((channel) =>
    serverSDK.v2.event.on(channel, (event) => {
      v2Emitter.emit(event.type, event)
    }),
  )
  onCleanup(() => {
    unsub()
    for (const stop of unsubV2) stop()
  })

  return {
    scope: serverSDK.scope,
    directory,
    client,
    event: emitter,
    backend: serverSDK.v2.createBackend({ directory }),
    v2Event: v2Emitter,
    v2Handoff: serverSDK.v2.handoff,
    get url() {
      return serverSDK.url
    },
    createClient(opts: Parameters<typeof serverSDK.createClient>[0]) {
      return serverSDK.createClient(opts)
    },
  }
}
