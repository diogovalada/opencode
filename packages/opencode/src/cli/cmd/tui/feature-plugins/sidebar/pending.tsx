import type { TuiPlugin, TuiPluginApi, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createMemo, Show } from "solid-js"

const id = "internal:sidebar-pending"

function View(props: { api: TuiPluginApi; session_id: string }) {
  const theme = () => props.api.theme.current
  const pendingKnown = createMemo(() => props.api.state.session.pendingKnown(props.session_id))
  const pending = createMemo(() => props.api.state.session.pending(props.session_id))
  const counts = createMemo(() => {
    const snapshot = pending()
    return {
      steer: snapshot?.steer.length ?? 0,
      queue: snapshot?.queue.length ?? 0,
    }
  })
  const total = createMemo(() => counts().steer + counts().queue)
  const status = createMemo(() => {
    if (pending()?.blockedSteers) return "  Blocked steers"
    if (pending()?.paused && ((pending()?.blockedSteers ?? false) || total() > 0)) return "  Paused"
    return ""
  })

  return (
    <Show when={pendingKnown() && (total() > 0 || !!pending()?.blockedSteers)}>
      <box>
        <text fg={theme().text}>
          <b>Pending</b>
        </text>
        <text fg={theme().textMuted}>
          {` Steer ${counts().steer}  Queue ${counts().queue}`}
          {status()}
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
