import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createMemo, For, Show } from "solid-js"

const id = "internal:sidebar-pending"

function View(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const pending = createMemo(() => props.api.state.session.pending(props.session_id))
  const total = createMemo(() => pending().steer.length + pending().queue.length)
  const preview = (value: string) => (value.length > 56 ? `${value.slice(0, 53)}...` : value)

  return (
    <Show when={total() > 0 || pending().paused || pending().blockedSteers}>
      <box>
        <text fg={theme().text}>
          <b>Pending</b>
        </text>
        <text fg={theme().textMuted}>
          {` Steer ${pending().steer.length}  Queue ${pending().queue.length}`}
          {pending().blockedSteers ? "  Resolve steers" : pending().paused ? "  Paused" : ""}
        </text>
        <Show when={pending().steer.length > 0}>
          <text fg={theme().textMuted}>  Steer</text>
          <For each={pending().steer}>
            {(item) => <text fg={theme().textMuted}>{`    • ${preview(item.draft.preview)}`}</text>}
          </For>
        </Show>
        <Show when={pending().queue.length > 0}>
          <text fg={theme().textMuted}>  Queue</text>
          <For each={pending().queue}>
            {(item) => <text fg={theme().textMuted}>{`    • ${preview(item.draft.preview)}`}</text>}
          </For>
        </Show>
      </box>
    </Show>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 410,
    slots: {
      sidebar_content(_ctx, props) {
        return <View api={api} session_id={props.session_id} />
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = {
  id,
  tui,
}

export default plugin
