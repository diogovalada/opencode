import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode-ai/ui/button"
import { DockTray } from "@opencode-ai/ui/dock-surface"
import { Icon, type IconProps } from "@opencode-ai/ui/icon"
import { IconButton } from "@opencode-ai/ui/icon-button"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useLanguage } from "@/context/language"

export type PendingFollowupRow = {
  id: string
  text: string
  editing?: boolean
  disableUp: boolean
  disableDown: boolean
}

export type SessionFollowupDockProps =
  | {
      kind: "legacy"
      items: { id: string; text: string }[]
      sending?: string
      editDisabled?: boolean
      editDisabledReason?: string
      onSend: (id: string) => void
      onEdit: (id: string) => void
    }
  | {
      kind: "pending"
      steer: PendingFollowupRow[]
      queue: PendingFollowupRow[]
      paused: boolean
      disabled?: boolean
      resumeDisabled?: boolean
      editDisabled?: boolean
      editDisabledReason?: string
      onMoveUp: (id: string) => void
      onMoveDown: (id: string) => void
      onMoveLane: (id: string, lane: "steer" | "queue") => void
      onEdit: (id: string) => void
      onDelete: (id: string) => void
      onResume: () => void
    }

export function createLegacyFollowupDockState(items: () => { text: string }[]) {
  const [store, setStore] = createStore({
    collapsed: false,
  })

  return {
    collapsed: () => store.collapsed,
    toggle: () => setStore("collapsed", (value) => !value),
    total: createMemo(() => items().length),
    preview: createMemo(() => items()[0]?.text ?? ""),
  }
}

export function SessionFollowupDock(props: SessionFollowupDockProps) {
  return (
    <Show when={props.kind === "pending"} fallback={<LegacyFollowupDock {...legacyProps(props)} />}>
      <PendingFollowupDock {...pendingProps(props)} />
    </Show>
  )
}

function PendingFollowupDock(props: Extract<SessionFollowupDockProps, { kind: "pending" }>) {
  const language = useLanguage()
  return (
    <DockTray
      data-component="session-followup-dock"
      style={{
        "margin-bottom": "-1px",
        "border-bottom-left-radius": 0,
        "border-bottom-right-radius": 0,
      }}
    >
      <div class="px-3 pt-4 pb-7 flex flex-col gap-3 max-h-52 overflow-y-scroll [scrollbar-gutter:stable]">
        <Show when={props.paused}>
          <div class="flex items-center justify-between gap-3 px-1">
            <div class="text-12-regular text-text-weak">{language.t("session.followupDock.paused")}</div>
            <Button size="small" variant="secondary" disabled={props.resumeDisabled} onClick={props.onResume}>
              {language.t("session.followupDock.resume")}
            </Button>
          </div>
        </Show>
        <Show when={props.steer.length > 0}>
          <PendingLane
            title={language.t("settings.general.row.followup.option.steer")}
            icon="align-right"
            items={props.steer}
            disabled={props.disabled}
            editDisabled={props.editDisabled}
            editDisabledReason={props.editDisabledReason}
            moveLabel={language.t("settings.general.row.followup.option.queue")}
            moveIcon="queue"
            moveDisabled={false}
            onMoveUp={props.onMoveUp}
            onMoveDown={props.onMoveDown}
            onMoveLane={(id) => props.onMoveLane(id, "queue")}
            onEdit={props.onEdit}
            onDelete={props.onDelete}
          />
        </Show>
        <Show when={props.queue.length > 0}>
          <PendingLane
            title={language.t("settings.general.row.followup.option.queue")}
            icon="queue"
            items={props.queue}
            disabled={props.disabled}
            editDisabled={props.editDisabled}
            editDisabledReason={props.editDisabledReason}
            moveLabel={language.t("settings.general.row.followup.option.steer")}
            moveIcon="align-right"
            moveDisabled={props.paused}
            onMoveUp={props.onMoveUp}
            onMoveDown={props.onMoveDown}
            onMoveLane={(id) => props.onMoveLane(id, "steer")}
            onEdit={props.onEdit}
            onDelete={props.onDelete}
          />
        </Show>
      </div>
    </DockTray>
  )
}

function PendingLane(props: {
  title: string
  icon: IconProps["name"]
  items: PendingFollowupRow[]
  disabled?: boolean
  editDisabled?: boolean
  editDisabledReason?: string
  moveLabel: string
  moveIcon: IconProps["name"]
  moveDisabled: boolean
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
        <Icon name={props.icon} size="small" class="text-icon-strong" />
        <div class="text-12-medium uppercase tracking-[0.08em] text-text-weak">{props.title}</div>
        <div class="text-12-regular text-text-muted">({props.items.length})</div>
      </div>
      <div class="flex flex-col gap-1.5">
        <For each={props.items}>
          {(item) => (
            <div class="flex items-center gap-2 rounded-md border border-border-weak-base bg-background-base px-2 py-2">
              <IconButton
                icon="arrow-up"
                size="small"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={props.disabled || item.disableUp}
                onClick={() => props.onMoveUp(item.id)}
                aria-label={language.t("session.followupDock.moveUp")}
              />
              <IconButton
                icon="arrow-down-to-line"
                size="small"
                variant="ghost"
                class="disabled:opacity-40"
                disabled={props.disabled || item.disableDown}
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
                icon={props.moveIcon}
                disabled={props.disabled || props.moveDisabled}
                onClick={() => props.onMoveLane(item.id)}
              >
                {props.moveLabel}
              </Button>
              <TooltipV2
                placement="top"
                inactive={!props.editDisabled || !props.editDisabledReason || props.disabled}
                value={props.editDisabledReason ?? ""}
                class={props.editDisabled && !props.disabled ? "cursor-not-allowed" : undefined}
              >
                <IconButton
                  icon="pencil-line"
                  size="small"
                  variant="ghost"
                  disabled={props.disabled || props.editDisabled}
                  onClick={() => props.onEdit(item.id)}
                  aria-label={language.t("session.followupDock.edit")}
                />
              </TooltipV2>
              <IconButton
                icon="trash"
                size="small"
                variant="ghost"
                disabled={props.disabled}
                onClick={() => props.onDelete(item.id)}
                aria-label={language.t("common.delete")}
              />
            </div>
          )}
        </For>
      </div>
    </div>
  )
}

function LegacyFollowupDock(props: Extract<SessionFollowupDockProps, { kind: "legacy" }>) {
  const language = useLanguage()
  const state = createLegacyFollowupDockState(() => props.items)
  const label = createMemo(() =>
    language.t(state.total() === 1 ? "session.followupDock.summary.one" : "session.followupDock.summary.other", {
      count: state.total(),
    }),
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
      <div
        class="pl-3 pr-2 py-2 flex items-center gap-2"
        role="button"
        tabIndex={0}
        onClick={state.toggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          state.toggle()
        }}
      >
        <span class="shrink-0 text-13-medium text-text-strong cursor-default">{label()}</span>
        <Show when={state.collapsed() && state.preview()}>
          <span class="min-w-0 flex-1 truncate text-13-regular text-text-base cursor-default">{state.preview()}</span>
        </Show>
        <div class="ml-auto shrink-0">
          <IconButton
            data-collapsed={state.collapsed() ? "true" : "false"}
            icon="chevron-down"
            size="normal"
            variant="ghost"
            style={{ transform: `rotate(${state.collapsed() ? 180 : 0}deg)` }}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              state.toggle()
            }}
            aria-label={
              state.collapsed()
                ? language.t("session.followupDock.expand")
                : language.t("session.followupDock.collapse")
            }
          />
        </div>
      </div>

      <Show when={state.collapsed()}>
        <div class="h-5" aria-hidden="true" />
      </Show>

      <Show when={!state.collapsed()}>
        <div class="px-3 pb-7 flex flex-col gap-1.5 max-h-42 overflow-y-auto no-scrollbar">
          <For each={props.items}>
            {(item) => (
              <div class="flex items-center gap-2 min-w-0 py-1">
                <span class="min-w-0 flex-1 truncate text-13-regular text-text-strong">{item.text}</span>
                <Button
                  size="small"
                  variant="secondary"
                  class="shrink-0"
                  disabled={!!props.sending}
                  onClick={() => props.onSend(item.id)}
                >
                  {language.t("session.followupDock.sendNow")}
                </Button>
                <TooltipV2
                  placement="top"
                  inactive={!props.editDisabled || !props.editDisabledReason || !!props.sending}
                  value={props.editDisabledReason ?? ""}
                  class={props.editDisabled && !props.sending ? "cursor-not-allowed" : undefined}
                >
                  <Button
                    size="small"
                    variant="ghost"
                    class="shrink-0"
                    disabled={!!props.sending || props.editDisabled}
                    onClick={() => props.onEdit(item.id)}
                  >
                    {language.t("session.followupDock.edit")}
                  </Button>
                </TooltipV2>
              </div>
            )}
          </For>
        </div>
      </Show>
    </DockTray>
  )
}

function pendingProps(props: SessionFollowupDockProps) {
  return props as Extract<SessionFollowupDockProps, { kind: "pending" }>
}

function legacyProps(props: SessionFollowupDockProps) {
  return props as Extract<SessionFollowupDockProps, { kind: "legacy" }>
}
