export type SessionV2EditIdentity = {
  sessionID?: string
  id?: string
}

export function sessionEditMovedAway(edit: SessionV2EditIdentity, sessionID: string | undefined) {
  return edit.sessionID !== undefined && edit.sessionID !== sessionID
}

export async function saveSessionV2PendingEdit(input: {
  sessionID: string
  messageID: string
  text: string
  currentSession: () => string | undefined
  currentEdit: () => SessionV2EditIdentity
  hasPending: (messageID: string) => boolean
  update: (messageID: string, text: string) => Promise<boolean>
  refresh: () => Promise<void>
  clear: (options?: { preserveDraft?: boolean }) => void
  fail: (error: unknown) => void
}): Promise<"applied" | "detached" | false> {
  const active = () => {
    const edit = input.currentEdit()
    return (
      input.currentSession() === input.sessionID && edit.sessionID === input.sessionID && edit.id === input.messageID
    )
  }

  if (!input.hasPending(input.messageID)) {
    if (active()) input.clear({ preserveDraft: true })
    return "detached"
  }

  try {
    const applied = await input.update(input.messageID, input.text)
    if (!applied) return false
    if (!active()) return "detached"
    input.clear()
    return "applied"
  } catch (error) {
    if (!active()) return "detached"
    await input.refresh().catch(() => {})
    if (!active()) return "detached"
    if (!input.hasPending(input.messageID)) {
      input.clear({ preserveDraft: true })
      return "detached"
    }
    input.fail(error)
    return false
  }
}
