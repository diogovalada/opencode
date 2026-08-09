import { describe, expect, mock, test } from "bun:test"
import type { PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2/client"
import {
  projectSessionV2PermissionRequest,
  projectSessionV2QuestionRequest,
  rejectSessionQuestion,
  replaceSessionRequestsByBackend,
  replySessionPermission,
  replySessionQuestion,
} from "./session-v2-requests"

const setup = () => {
  const permissionReply = mock(async () => undefined)
  const permissionRespond = mock(async () => undefined)
  const questionReply = mock(async () => undefined)
  const questionReject = mock(async () => undefined)
  const legacyQuestionReply = mock(async () => undefined)
  const legacyQuestionReject = mock(async () => undefined)
  return {
    sdk: {
      backend: {
        common: {
          permissions: { reply: permissionReply },
          questions: { reply: questionReply, reject: questionReject },
        },
      },
      client: {
        permission: { respond: permissionRespond },
        question: { reply: legacyQuestionReply, reject: legacyQuestionReject },
      },
    },
    permissionReply,
    permissionRespond,
    questionReply,
    questionReject,
    legacyQuestionReply,
    legacyQuestionReject,
  }
}

describe("session V2 request projection", () => {
  test("projects request data into the session UI shape", () => {
    expect(
      projectSessionV2PermissionRequest({
        id: "per_1",
        sessionID: "ses_1",
        action: "bash",
        resources: ["git status"],
        save: ["git *"],
        metadata: { cwd: "/repo" },
        source: { type: "tool", messageID: "msg_1", callID: "call_1" },
      }),
    ).toEqual({
      id: "per_1",
      sessionID: "ses_1",
      permission: "bash",
      patterns: ["git status"],
      always: ["git *"],
      metadata: { cwd: "/repo" },
      tool: { messageID: "msg_1", callID: "call_1" },
      backend: "v2",
    })
    expect(
      projectSessionV2QuestionRequest({
        id: "que_1",
        sessionID: "ses_1",
        questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
        tool: { messageID: "msg_1", callID: "call_1" },
      }),
    ).toEqual({
      id: "que_1",
      sessionID: "ses_1",
      questions: [
        {
          question: "Continue?",
          header: "",
          options: [{ label: "Yes", description: "" }],
          multiple: undefined,
          custom: undefined,
        },
      ],
      tool: { messageID: "msg_1", callID: "call_1" },
      backend: "v2",
    })
  })

  test("routes projected replies and rejections through backend common APIs", async () => {
    const harness = setup()
    const permission = projectSessionV2PermissionRequest({
      id: "per_1",
      sessionID: "ses_1",
      action: "bash",
      resources: ["*"],
    })
    const question = projectSessionV2QuestionRequest({
      id: "que_1",
      sessionID: "ses_1",
      questions: [],
    })

    await replySessionPermission(harness.sdk, permission, "once")
    await replySessionQuestion(harness.sdk, question, [["Yes"]])
    await rejectSessionQuestion(harness.sdk, question)

    expect(harness.permissionReply).toHaveBeenCalledWith({
      sessionID: "ses_1",
      requestID: "per_1",
      reply: "once",
    })
    expect(harness.questionReply).toHaveBeenCalledWith({
      sessionID: "ses_1",
      requestID: "que_1",
      answers: [["Yes"]],
    })
    expect(harness.questionReject).toHaveBeenCalledWith({ sessionID: "ses_1", requestID: "que_1" })
    expect(harness.permissionRespond).not.toHaveBeenCalled()
    expect(harness.legacyQuestionReply).not.toHaveBeenCalled()
    expect(harness.legacyQuestionReject).not.toHaveBeenCalled()
  })

  test("keeps legacy requests on legacy SDK APIs", async () => {
    const harness = setup()
    const permission = {
      id: "per_legacy",
      sessionID: "ses_1",
      permission: "bash",
      patterns: ["*"],
      always: [],
      metadata: {},
    } satisfies PermissionRequest
    const question = { id: "que_legacy", sessionID: "ses_1", questions: [] } satisfies QuestionRequest

    await replySessionPermission(harness.sdk, permission, "reject")
    await replySessionQuestion(harness.sdk, question, [[]])
    await rejectSessionQuestion(harness.sdk, question)

    expect(harness.permissionRespond).toHaveBeenCalledWith({
      sessionID: "ses_1",
      permissionID: "per_legacy",
      response: "reject",
    })
    expect(harness.legacyQuestionReply).toHaveBeenCalledWith({ requestID: "que_legacy", answers: [[]] })
    expect(harness.legacyQuestionReject).toHaveBeenCalledWith({ requestID: "que_legacy" })
    expect(harness.permissionReply).not.toHaveBeenCalled()
    expect(harness.questionReply).not.toHaveBeenCalled()
    expect(harness.questionReject).not.toHaveBeenCalled()
  })

  test("replaces requests owned by one backend without erasing the other backend", () => {
    const legacy = {
      id: "per_legacy",
      sessionID: "ses_1",
      permission: "bash",
      patterns: ["legacy"],
      always: [],
      metadata: {},
    } satisfies PermissionRequest
    const staleV2 = projectSessionV2PermissionRequest({
      id: "per_v2_stale",
      sessionID: "ses_1",
      action: "read",
      resources: ["stale"],
    })
    const nextV2 = projectSessionV2PermissionRequest({
      id: "per_v2_next",
      sessionID: "ses_1",
      action: "read",
      resources: ["next"],
    })
    const nextLegacy = { ...legacy, id: "per_legacy_next" }

    expect(replaceSessionRequestsByBackend([legacy, staleV2], [nextV2], "v2")).toEqual([legacy, nextV2])
    expect(replaceSessionRequestsByBackend([legacy, staleV2], [nextLegacy], "v1")).toEqual([nextLegacy, staleV2])
  })
})
