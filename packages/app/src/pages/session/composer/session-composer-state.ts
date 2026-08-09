import { createEffect, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import type { PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2"
import { useParams } from "@solidjs/router"
import { showToast } from "@/utils/toast"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { replySessionPermission } from "@/context/session-v2-requests"
import { sessionPermissionRequest, sessionQuestionRequest } from "./session-request-tree"

const idle = { type: "idle" as const }

export function createSessionComposerController() {
  const params = useParams()
  const sdk = useSDK()
  const sync = useSync()
  const language = useLanguage()
  const permission = usePermission()

  const [store, setStore] = createStore({
    responding: undefined as string | undefined,
    autoResponseFailed: undefined as string | undefined,
  })

  const questionRequest = createMemo((): QuestionRequest | undefined => {
    return sessionQuestionRequest(sync().data.session, sync().data.question, params.id)
  })

  const rawPermissionRequest = createMemo((): PermissionRequest | undefined => {
    return sessionPermissionRequest(sync().data.session, sync().data.permission, params.id)
  })

  createEffect(() => {
    const request = rawPermissionRequest()
    if (!request || store.autoResponseFailed === request.id) return
    if (!permission.autoResponds(request, sdk().directory)) return
    void permission
      .respondAutomatically(request, sdk().directory, () => replySessionPermission(sdk(), request, "once"))
      ?.catch((err: unknown) => {
        setStore("autoResponseFailed", request.id)
        const description = err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description })
      })
  })

  const permissionRequest = createMemo((): PermissionRequest | undefined => {
    const request = rawPermissionRequest()
    if (!request) return
    if (store.autoResponseFailed === request.id) return request
    if (permission.autoResponds(request, sdk().directory)) return
    return request
  })

  const blocked = createMemo(() => {
    const id = params.id
    if (!id) return false
    return !!permissionRequest() || !!questionRequest()
  })

  const permissionResponding = createMemo(() => {
    const perm = permissionRequest()
    if (!perm) return false
    return store.responding === perm.id
  })

  const decide = (response: "once" | "always" | "reject") => {
    const perm = permissionRequest()
    if (!perm) return
    if (store.responding === perm.id) return

    setStore("responding", perm.id)
    replySessionPermission(sdk(), perm, response)
      .catch((err: unknown) => {
        const description = err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description })
      })
      .finally(() => {
        setStore("responding", (id) => (id === perm.id ? undefined : id))
      })
  }

  return {
    blocked,
    questionRequest,
    permissionRequest,
    permissionResponding,
    decide,
  }
}

export type SessionComposerController = ReturnType<typeof createSessionComposerController>
