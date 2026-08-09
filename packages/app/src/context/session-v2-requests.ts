import type { PermissionRequest, QuestionAnswer, QuestionRequest } from "@opencode-ai/sdk/v2/client"
import type { AppPermissionRequest, AppQuestionRequest, PermissionApi, QuestionApi } from "./backend"

const V2_REQUEST_BACKEND = "v2" as const

type SessionV2Request = { readonly backend: typeof V2_REQUEST_BACKEND }
type SessionRequestBackend = "v1" | typeof V2_REQUEST_BACKEND
type BackendRequest = { readonly id: string; readonly backend?: unknown }

export function projectSessionV2PermissionRequest(input: AppPermissionRequest): PermissionRequest & SessionV2Request {
  return {
    id: input.id,
    sessionID: input.sessionID,
    permission: input.action,
    patterns: [...input.resources],
    metadata: { ...input.metadata },
    always: [...(input.save ?? [])],
    tool: input.source && { messageID: input.source.messageID, callID: input.source.callID },
    backend: V2_REQUEST_BACKEND,
  }
}

export function projectSessionV2QuestionRequest(input: AppQuestionRequest): QuestionRequest & SessionV2Request {
  return {
    id: input.id,
    sessionID: input.sessionID,
    questions: input.questions.map((question) => ({
      question: question.question,
      header: question.header ?? "",
      options: question.options.map((option) => ({
        label: option.label,
        description: option.description ?? "",
      })),
      multiple: question.multiple,
      custom: question.custom,
    })),
    tool: input.tool,
    backend: V2_REQUEST_BACKEND,
  }
}

export function isSessionV2Request(
  input: PermissionRequest | QuestionRequest,
): input is typeof input & SessionV2Request {
  return hasSessionV2Backend(input)
}

export function replaceSessionRequestsByBackend<T extends BackendRequest>(
  current: readonly T[] | undefined,
  next: readonly T[],
  backend: SessionRequestBackend,
) {
  const retained = (current ?? []).filter(
    (request) => hasSessionV2Backend(request) !== (backend === V2_REQUEST_BACKEND),
  )
  return [...retained, ...next].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

type RequestSDK = {
  readonly backend: {
    readonly common: {
      readonly permissions: Pick<PermissionApi, "reply">
      readonly questions: Pick<QuestionApi, "reply" | "reject">
    }
  }
  readonly client: {
    readonly permission: {
      readonly respond: (input: {
        readonly sessionID: string
        readonly permissionID: string
        readonly response: "once" | "always" | "reject"
      }) => Promise<unknown>
    }
    readonly question: {
      readonly reply: (input: { readonly requestID: string; readonly answers: QuestionAnswer[] }) => Promise<unknown>
      readonly reject: (input: { readonly requestID: string }) => Promise<unknown>
    }
  }
}

export function replySessionPermission(
  sdk: RequestSDK,
  request: PermissionRequest,
  reply: "once" | "always" | "reject",
) {
  if (isSessionV2Request(request)) {
    return sdk.backend.common.permissions.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      reply,
    })
  }
  return sdk.client.permission.respond({
    sessionID: request.sessionID,
    permissionID: request.id,
    response: reply,
  })
}

export function replySessionQuestion(sdk: RequestSDK, request: QuestionRequest, answers: QuestionAnswer[]) {
  if (isSessionV2Request(request)) {
    return sdk.backend.common.questions.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      answers,
    })
  }
  return sdk.client.question.reply({ requestID: request.id, answers })
}

export function rejectSessionQuestion(sdk: RequestSDK, request: QuestionRequest) {
  if (isSessionV2Request(request)) {
    return sdk.backend.common.questions.reject({
      sessionID: request.sessionID,
      requestID: request.id,
    })
  }
  return sdk.client.question.reject({ requestID: request.id })
}

function hasSessionV2Backend(input: object) {
  return "backend" in input && input.backend === V2_REQUEST_BACKEND
}
