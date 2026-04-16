import { For, Show } from "solid-js"
import { Button } from "@opencode-ai/ui/button"
import { DockTray } from "@opencode-ai/ui/dock-surface"
import { Icon } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { Tooltip } from "@opencode-ai/ui/tooltip"
import { useLanguage } from "@/context/language"

type PendingRow = {
  id: string
  text: string
  editing?: boolean
  disableUp: boolean
  disableDown: boolean
  disableMoveLane: boolean
  disableEdit: boolean
  editHint?: string
  disableDelete: boolean
}

export function SessionFollowupDock(props: {
  ready: boolean
  paused: boolean
  stopProjected?: boolean
  editing: boolean
  blockedBySteers: boolean
  canResume: boolean
  canResolveBlockedSteers: boolean
  loading: boolean
  steer: PendingRow[]
  queue: PendingRow[]
  onResume: () => void
  onMoveAllSteersToQueue: () => void
  onMoveUp: (id: string) => void
  onMoveDown: (id: string) => void
  onMoveLane: (id: string, lane: "steer" | "queue") => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const language = useLanguage()

  return (
    <DockTray
      data-component="session-followup-dock"
      style={{
        "margin-bottom": "-0.875rem",
        "border-bottom-left-radius": 0,
        "border-bottom-right-radius": 0,
      }}
    >
      <div class="px-3 pt-3 pb-2 flex items-center gap-2 border-b border-border-weak-base/70">
        <div class="min-w-0 flex-1">
          <div class="text-13-medium text-text-strong">{language.t("session.followupDock.title")}</div>
          <Show
            when={props.editing}
            fallback={
              <Show
                when={props.stopProjected}
                fallback={
                  <Show when={props.paused}>
                    <Show
                      when={props.blockedBySteers}
                      fallback={<div class="text-12-regular text-text-weak">{language.t("session.followupDock.paused")}</div>}
                    >
                      <div class="text-12-regular text-text-weak">{language.t("session.followupDock.blocked")}</div>
                    </Show>
                  </Show>
                }
              >
                <div class="text-12-regular text-text-weak">{language.t("session.followupDock.paused")}</div>
              </Show>
            }
          >
            <div class="text-12-regular text-text-weak">{language.t("session.followupDock.editingBlocked")}</div>
          </Show>
        </div>
        <Show when={props.canResolveBlockedSteers && !props.editing && !props.stopProjected}>
          <Button size="small" variant="secondary" disabled={props.loading} onClick={props.onMoveAllSteersToQueue}>
            {language.t("session.followupDock.moveAllSteersToQueue")}
          </Button>
        </Show>
        <Show when={props.canResume && !props.editing && !props.stopProjected}>
          <Button size="small" variant="secondary" disabled={props.loading} onClick={props.onResume}>
            {language.t("common.resume")}
          </Button>
        </Show>
      </div>

      <Show when={props.ready}>
        <div class="px-3 pb-7 pt-3 flex flex-col gap-3 max-h-52 overflow-y-auto no-scrollbar">
          <Lane
            title={language.t("settings.general.row.followup.option.steer")}
            icon="arrow-right"
            items={props.steer}
            loading={props.loading}
            moveLabel={language.t("settings.general.row.followup.option.queue")}
            emptyLabel={language.t("session.followupDock.emptySteer")}
            onMoveUp={props.onMoveUp}
            onMoveDown={props.onMoveDown}
            onMoveLane={(id) => props.onMoveLane(id, "queue")}
            onEdit={props.onEdit}
            onDelete={props.onDelete}
          />
          <Lane
            title={language.t("settings.general.row.followup.option.queue")}
            icon="arrow-down-to-line"
            items={props.queue}
            loading={props.loading}
            moveLabel={language.t("settings.general.row.followup.option.steer")}
            emptyLabel={language.t("session.followupDock.emptyQueue")}
            onMoveUp={props.onMoveUp}
            onMoveDown={props.onMoveDown}
            onMoveLane={(id) => props.onMoveLane(id, "steer")}
            onEdit={props.onEdit}
            onDelete={props.onDelete}
          />
        </div>
      </Show>
    </DockTray>
  )
}

function Lane(props: {
  title: string
  icon: string
  items: PendingRow[]
  loading: boolean
  moveLabel: string
  emptyLabel: string
  onMoveUp: (id: string) => void
  onMoveDown: (id: string) => void
  onMoveLane: (id: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
}) {
  const language = useLanguage()

  return (
    <div class="flex flex-col gap-2">
      <div class="flex items-center gap-2 px-1">
        <Icon name={props.icon as any} size="small" class="text-icon-strong" />
        <div class="text-12-medium uppercase tracking-[0.08em] text-text-weak">{props.title}</div>
        <div class="text-12-regular text-text-muted">({props.items.length})</div>
      </div>
      <Show
        when={props.items.length > 0}
        fallback={<div class="px-1 text-12-regular text-text-muted">{props.emptyLabel}</div>}
      >
        <div class="flex flex-col gap-1.5">
          <For each={props.items}>
            {(item) => (
              <div class="flex items-center gap-2 rounded-md border border-border-weak-base bg-background-base px-2 py-2">
                <IconButton
                  icon="arrow-up"
                  size="small"
                  variant="ghost"
                  disabled={props.loading || item.disableUp}
                  onClick={() => props.onMoveUp(item.id)}
                  aria-label={language.t("session.followupDock.moveUp")}
                />
                <IconButton
                  icon="arrow-down-to-line"
                  size="small"
                  variant="ghost"
                  disabled={props.loading || item.disableDown}
                  onClick={() => props.onMoveDown(item.id)}
                  aria-label={language.t("session.followupDock.moveDown")}
                />
                <div class="min-w-0 flex-1">
                  <div class="truncate text-13-regular text-text-strong">{item.text}</div>
                  <Show when={item.editing}>
                    <div class="text-12-regular text-text-weak">{language.t("session.followupDock.editingState")}</div>
                  </Show>
                </div>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={props.loading || item.disableMoveLane}
                  onClick={() => props.onMoveLane(item.id)}
                >
                  {props.moveLabel}
                </Button>
                <Tooltip placement="top" inactive={!item.editHint} value={item.editHint ?? ""}>
                  <div>
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={props.loading || item.disableEdit}
                      onClick={() => props.onEdit(item.id)}
                    >
                      {language.t("session.followupDock.edit")}
                    </Button>
                  </div>
                </Tooltip>
                <IconButton
                  icon="trash"
                  size="small"
                  variant="ghost"
                  disabled={props.loading || item.disableDelete}
                  onClick={() => props.onDelete(item.id)}
                  aria-label={language.t("common.delete")}
                />
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}
