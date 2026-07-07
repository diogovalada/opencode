import { For, Show, createMemo } from "solid-js"
import { Button } from "@opencode-ai/ui/button"
import { DockTray } from "@opencode-ai/ui/dock-surface"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { useLanguage } from "@/context/language"

type Delivery = "steer" | "queue"

type FollowupItem = {
  id: string
  text: string
  delivery: Delivery
}

export function SessionFollowupDock(props: {
  items: FollowupItem[]
  mutating?: string
  resumable?: boolean
  disabled?: boolean
  editDisabled?: boolean
  onDelivery: (id: string, delivery: Delivery) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  onReorder: (id: string, direction: "up" | "down") => void
  onResume: () => void
}) {
  const language = useLanguage()
  const lane = (delivery: Delivery) => createMemo(() => props.items.filter((item) => item.delivery === delivery))
  const steer = lane("steer")
  const queue = lane("queue")
  const disabled = () => !!props.mutating || !!props.disabled
  const editDisabled = () => disabled() || !!props.editDisabled

  const Lane = (input: { title: string; delivery: Delivery; items: () => FollowupItem[] }) => (
    <Show when={input.items().length}>
      <div class="flex items-center gap-2 px-3 pt-2 text-12-medium text-text-weak">
        <span>{input.delivery === "steer" ? "->" : "v"}</span>
        <span>{input.title}</span>
        <span class="text-text-base">({input.items().length})</span>
      </div>
      <div class="px-3 pt-1.5 flex flex-col gap-1.5">
        <For each={input.items()}>
          {(item, index) => (
            <div class="flex items-center gap-2 min-w-0 rounded-md border border-border-weak-base bg-background-base px-2 py-1.5">
              <IconButton
                icon="arrow-up"
                size="normal"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={index() === 0 || disabled()}
                aria-label="Move up"
                onClick={() => props.onReorder(item.id, "up")}
              />
              <IconButton
                icon="arrow-down-to-line"
                size="normal"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={index() === input.items().length - 1 || disabled()}
                aria-label="Move down"
                onClick={() => props.onReorder(item.id, "down")}
              />
              <span class="min-w-0 flex-1 truncate text-13-regular text-text-strong">{item.text}</span>
              <Button
                size="small"
                variant="secondary"
                class="shrink-0 disabled:opacity-50"
                disabled={disabled()}
                onClick={() => props.onDelivery(item.id, item.delivery === "steer" ? "queue" : "steer")}
              >
                {item.delivery === "steer" ? "Queue" : "Steer"}
              </Button>
              <IconButton
                icon="pencil-line"
                size="normal"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={editDisabled()}
                aria-label={language.t("session.followupDock.edit")}
                onClick={() => props.onEdit(item.id)}
              />
              <IconButton
                icon="trash"
                size="normal"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={disabled()}
                aria-label="Delete"
                onClick={() => props.onDelete(item.id)}
              />
            </div>
          )}
        </For>
      </div>
    </Show>
  )

  return (
    <DockTray
      data-component="session-followup-dock"
      style={{
        "margin-bottom": "-0.875rem",
        "border-bottom-left-radius": 0,
        "border-bottom-right-radius": 0,
      }}
    >
      <Show when={props.resumable}>
        <div class="flex items-center justify-end border-b border-border-weak-base px-3 py-2">
          <Button size="small" variant="secondary" disabled={disabled()} onClick={props.onResume}>
            Resume
          </Button>
        </div>
      </Show>
      <div class="max-h-56 overflow-y-auto pb-7 [scrollbar-gutter:stable]" style={{ "scrollbar-width": "thin" }}>
        <Lane title="STEER" delivery="steer" items={steer} />
        <Lane title="QUEUE" delivery="queue" items={queue} />
      </div>
    </DockTray>
  )
}
