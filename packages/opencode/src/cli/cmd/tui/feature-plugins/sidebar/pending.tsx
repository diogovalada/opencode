import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createMemo, Show } from "solid-js"

const id = "internal:sidebar-pending"

function View(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const pending = createMemo(() => props.api.state.session.pending(props.session_id))
  const total = createMemo(() => pending().steer.length + pending().queue.length)

  return (
    <Show when={total() > 0}>
      <box>
        <text fg={theme().text}>
          <b>Pending</b>
        </text>
        <text fg={theme().textMuted}>
          {` Steer ${pending().steer.length}  Queue ${pending().queue.length}`}
          {pending().paused ? "  Paused" : ""}
        </text>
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
