import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { DockTray } from "@opencode-ai/ui/dock-surface"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useLanguage } from "@/context/language"

export function SessionFollowupDock(props: {
  items: { id: string; text: string; delivery: "steer" | "queue" }[]
  paused: boolean
  resuming: boolean
  editDisabled: boolean
  onChangeLane: (id: string, delivery: "steer" | "queue") => void
  onMove: (id: string, direction: "up" | "down") => void
  onEdit: (id: string) => void
  onCancel: (id: string) => void
  onResume: () => void
}) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    collapsed: false,
  })

  const toggle = () => setStore("collapsed", (value) => !value)
  const lane = (delivery: "steer" | "queue") => props.items.filter((item) => item.delivery === delivery)
  const label = createMemo(() =>
    (["steer", "queue"] as const)
      .flatMap((delivery) => {
        const count = lane(delivery).length
        if (count === 0) return []
        return [`${language.t(`settings.general.row.followup.option.${delivery}`)} (${count})`]
      })
      .concat(props.paused ? [language.t("session.followupDock.paused")] : [])
      .join(" / "),
  )
  const preview = createMemo(() => props.items[0]?.text ?? language.t("session.followupDock.paused"))

  return (
    <DockTray
      data-component="session-followup-dock"
      style={{
        "margin-bottom": "-0.875rem",
        "border-bottom-left-radius": 0,
        "border-bottom-right-radius": 0,
      }}
    >
      <div
        class="pl-3 pr-2 py-2 flex items-center gap-2"
        role="button"
        tabIndex={0}
        aria-expanded={!store.collapsed}
        aria-label={label()}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          toggle()
        }}
      >
        <span class="shrink-0 text-13-medium text-text-strong cursor-default">{label()}</span>
        <Show when={store.collapsed && preview()}>
          <span class="min-w-0 flex-1 truncate text-13-regular text-text-base cursor-default">{preview()}</span>
        </Show>
        <div class="ml-auto shrink-0 flex items-center gap-1">
          <Show when={props.paused}>
            <Button
              size="small"
              variant="secondary"
              disabled={props.resuming}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                props.onResume()
              }}
            >
              {language.t("session.followupDock.resume")}
            </Button>
          </Show>
          <IconButton
            data-collapsed={store.collapsed ? "true" : "false"}
            icon="chevron-down"
            size="normal"
            variant="ghost"
            style={{ transform: `rotate(${store.collapsed ? 180 : 0}deg)` }}
            aria-expanded={!store.collapsed}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              toggle()
            }}
            aria-label={
              store.collapsed ? language.t("session.followupDock.expand") : language.t("session.followupDock.collapse")
            }
          />
        </div>
      </div>

      <Show when={store.collapsed}>
        <div class="h-5" aria-hidden="true" />
      </Show>

      <Show when={!store.collapsed}>
        <div class="px-3 pb-7 flex flex-col gap-2 max-h-42 overflow-y-scroll">
          <For each={["steer", "queue"] as const}>
            {(delivery) => (
              <Show when={lane(delivery).length > 0}>
                <div class="text-11-medium text-text-weak uppercase">
                  {language.t(`settings.general.row.followup.option.${delivery}`)} ({lane(delivery).length})
                </div>
                <For each={lane(delivery)}>
                  {(item, index) => (
                    <div class="flex items-center gap-1 min-w-0 py-1" data-pending-input={item.id}>
                      <span class="min-w-0 flex-1 truncate text-13-regular text-text-strong">{item.text}</span>
                      <Tooltip placement="top" value={language.t("session.followupDock.moveUp")}>
                        <IconButton
                          icon="arrow-up"
                          size="normal"
                          variant="ghost"
                          disabled={index() === 0}
                          class="disabled:text-text-faint"
                          onClick={() => props.onMove(item.id, "up")}
                          aria-label={`${language.t("session.followupDock.moveUp")}: ${item.text}`}
                        />
                      </Tooltip>
                      <Tooltip placement="top" value={language.t("session.followupDock.moveDown")}>
                        <IconButton
                          icon="arrow-up"
                          size="normal"
                          variant="ghost"
                          disabled={index() === lane(delivery).length - 1}
                          class="rotate-180 disabled:text-text-faint"
                          onClick={() => props.onMove(item.id, "down")}
                          aria-label={`${language.t("session.followupDock.moveDown")}: ${item.text}`}
                        />
                      </Tooltip>
                      <Button
                        size="small"
                        variant="secondary"
                        class="shrink-0"
                        onClick={() => props.onChangeLane(item.id, delivery === "steer" ? "queue" : "steer")}
                        aria-label={`${language.t(
                          `settings.general.row.followup.option.${delivery === "steer" ? "queue" : "steer"}`,
                        )}: ${item.text}`}
                      >
                        {language.t(`settings.general.row.followup.option.${delivery === "steer" ? "queue" : "steer"}`)}
                      </Button>
                      <Tooltip
                        placement="top"
                        class={props.editDisabled ? "cursor-not-allowed" : undefined}
                        value={
                          props.editDisabled
                            ? language.t("session.followupDock.editDisabled")
                            : language.t("common.edit")
                        }
                      >
                        <IconButton
                          icon="pencil-line"
                          size="normal"
                          variant="ghost"
                          disabled={props.editDisabled}
                          class={props.editDisabled ? "cursor-not-allowed text-text-faint" : undefined}
                          onClick={() => props.onEdit(item.id)}
                          aria-label={`${language.t("common.edit")}: ${item.text}`}
                        />
                      </Tooltip>
                      <Tooltip placement="top" value={language.t("common.delete")}>
                        <IconButton
                          icon="trash"
                          size="normal"
                          variant="ghost"
                          onClick={() => props.onCancel(item.id)}
                          aria-label={`${language.t("common.delete")}: ${item.text}`}
                        />
                      </Tooltip>
                    </div>
                  )}
                </For>
              </Show>
            )}
          </For>
        </div>
      </Show>
    </DockTray>
  )
}
