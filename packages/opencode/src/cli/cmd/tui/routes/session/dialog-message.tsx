import { createMemo } from "solid-js"
import { useSync } from "@tui/context/sync"
import { DialogSelect } from "@tui/ui/dialog-select"
import { useSDK } from "@tui/context/sdk"
import { useRoute } from "@tui/context/route"
import { Clipboard } from "@tui/util/clipboard"
import { promptInfoFromMessageParts, type PromptInfo } from "@tui/component/prompt/history"
import { useToast } from "@tui/ui/toast"

const isPendingConflictError = (error: unknown): error is { name: "SessionPendingConflictError"; message?: string } =>
  typeof error === "object" && error !== null && "name" in error && error.name === "SessionPendingConflictError"

export function DialogMessage(props: {
  messageID: string
  sessionID: string
  setPrompt?: (prompt: PromptInfo) => void
  historyMutationBlocked?: () => boolean
  withHistoryMutation?: <T>(task: () => Promise<T>) => Promise<T>
}) {
  const sync = useSync()
  const sdk = useSDK()
  const toast = useToast()
  const message = createMemo(() => sync.data.message[props.sessionID]?.find((x) => x.id === props.messageID))
  const route = useRoute()
  const busy = createMemo(() => {
    const status = sync.data.session_status?.[props.sessionID]
    if (status?.type !== "idle") return true
    return (sync.data.message[props.sessionID] ?? []).some(
      (item) => item.role === "assistant" && typeof item.time.completed !== "number",
    )
  })
  const historyMutationBlocked = createMemo(() => {
    if (props.historyMutationBlocked) return props.historyMutationBlocked()
    if (!sync.session.pendingKnown(props.sessionID)) return true
    const pending = sync.session.pending(props.sessionID)
    return !!pending.stopRequested || pending.blockedSteers || pending.steer.length > 0 || pending.queue.length > 0
  })
  const prepareHistoryMutation = async () => {
    if (!busy()) return
    await sdk.client.session.stop({ sessionID: props.sessionID })
    const pending = await sync.session.refreshPending(props.sessionID)
    if (pending?.paused && !pending.blockedSteers && pending.steer.length === 0 && pending.queue.length === 0) {
      await sdk.client.session.pendingResume({ sessionID: props.sessionID })
      await sync.session.refreshPending(props.sessionID)
    }
  }

  return (
    <DialogSelect
      title="Message Actions"
      options={[
        {
          title: "Revert",
          value: "session.revert",
          description: "undo messages and file changes",
          disabled: historyMutationBlocked(),
          onSelect: async (dialog) => {
            const msg = message()
            if (!msg) return

            try {
              const run = async () => {
                await prepareHistoryMutation()
                const result = await sdk.client.session.revert({
                  sessionID: props.sessionID,
                  messageID: msg.id,
                })
                if (result.error) {
                  if (isPendingConflictError(result.error)) {
                    await sync.session.refreshPending(props.sessionID)
                  }
                  throw result.error
                }
              }
              if (props.withHistoryMutation) {
                await props.withHistoryMutation(run)
              } else {
                await run()
              }

              if (props.setPrompt) {
                props.setPrompt(promptInfoFromMessageParts(sync.data.part[msg.id]))
              }

              dialog.clear()
            } catch (error) {
              toast.show({
                message: error instanceof Error ? error.message : "Failed to revert message",
                variant: "error",
              })
            }
          },
        },
        {
          title: "Copy",
          value: "message.copy",
          description: "message text to clipboard",
          onSelect: async (dialog) => {
            const msg = message()
            if (!msg) return

            const parts = sync.data.part[msg.id]
            const text = parts.reduce((agg, part) => {
              if (part.type === "text" && !part.synthetic) {
                agg += part.text
              }
              return agg
            }, "")

            await Clipboard.copy(text)
            dialog.clear()
          },
        },
        {
          title: "Fork",
          value: "session.fork",
          description: "create a new session",
          onSelect: async (dialog) => {
            const result = await sdk.client.session.fork({
              sessionID: props.sessionID,
              messageID: props.messageID,
            })
            const initialPrompt = (() => {
              const msg = message()
              if (!msg) return undefined
              return promptInfoFromMessageParts(sync.data.part[msg.id])
            })()
            route.navigate({
              sessionID: result.data!.id,
              type: "session",
              initialPrompt,
            })
            dialog.clear()
          },
        },
      ]}
    />
  )
}
