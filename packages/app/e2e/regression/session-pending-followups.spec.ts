import { base64Encode } from "@opencode-ai/core/util/encode"
import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/OpenCode/PendingFollowups"
const projectID = "proj_pending_followups"
const sessionID = "ses_pending_followups"
const title = "Pending follow-up regression"

const item = (id: string, text: string, delivery: "steer" | "queue") => ({
  id,
  sessionID,
  timeCreated: 1,
  type: "user",
  delivery,
  data: { text, files: [], agents: [], skills: [], metadata: {} },
})

test("hydrates and mutates server-backed pending follow-ups", async ({ page }) => {
  const pending = [item("msg_steer", "steer this", "steer"), item("msg_queue", "queue this", "queue")]
  const mutations: { inputID: string; action: "cancel" | "steer" | "queue" }[] = []
  await mockServer(page, {
    pending: () => pending,
    onPendingMutation: ({ inputID, action }) => {
      mutations.push({ inputID, action })
      const index = pending.findIndex((entry) => entry.id === inputID)
      if (index < 0) return
      if (action === "cancel") pending.splice(index, 1)
      else pending[index] = { ...pending[index]!, delivery: action }
    },
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, title)

  const dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock).toBeVisible()
  await expect(dock.getByText("steer this")).toBeVisible()
  await expect(dock.getByText("queue this")).toBeVisible()

  await dock.getByRole("button", { name: "Queue: steer this" }).click()
  await expect(dock.getByRole("button", { name: "Steer: steer this" })).toBeVisible()
  await dock.getByRole("button", { name: "Delete: queue this" }).click()
  await expect(dock.getByText("queue this")).toHaveCount(0)

  expect(mutations).toEqual([
    { inputID: "msg_steer", action: "queue" },
    { inputID: "msg_queue", action: "cancel" },
  ])
})

for (const policy of [
  { preference: "steer" as const, primary: "steer" as const, inverse: "queue" as const },
  { preference: "queue" as const, primary: "queue" as const, inverse: "steer" as const },
]) {
  test(`routes Enter and Ctrl+Enter with ${policy.preference} as the preferred lane`, async ({ page }) => {
    const prompts: Record<string, unknown>[] = []
    await mockServer(page, {
      followup: policy.preference,
      onPrompt: ({ body }) => {
        prompts.push(body)
      },
    })

    await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
    await expectSessionTitle(page, title)

    const input = page.locator('[data-component="prompt-input-v2"]').locator('[data-component="prompt-input"]')
    await input.fill("primary follow-up")
    await input.press("Enter")
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts[0]).toMatchObject({ text: "primary follow-up", delivery: policy.primary })

    await input.fill("inverse follow-up")
    await input.press("Control+Enter")
    await expect.poll(() => prompts.length).toBe(2)
    expect(prompts[1]).toMatchObject({ text: "inverse follow-up", delivery: policy.inverse })
  })
}

test("hydrates an admitted follow-up after reloading the session", async ({ page }) => {
  const pending: ReturnType<typeof item>[] = []
  await mockServer(page, {
    pending: () => pending,
    onPrompt: ({ body }) => {
      const admitted = item(String(body.id), String(body.text), body.delivery === "queue" ? "queue" : "steer")
      pending.push(admitted)
      return admitted
    },
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, title)

  const input = page.locator('[data-component="prompt-input-v2"]').locator('[data-component="prompt-input"]')
  await input.fill("persist after admission")
  await input.press("Control+Enter")
  await expect.poll(() => pending.length).toBe(1)

  let dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock.getByText("persist after admission")).toBeVisible()
  await expect(dock.getByRole("button", { name: "Steer: persist after admission" })).toBeVisible()

  await page.reload()
  await expectSessionTitle(page, title)
  dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock.getByText("persist after admission")).toBeVisible()
  await expect(dock.getByRole("button", { name: "Steer: persist after admission" })).toBeVisible()
})

test("shows synthetic pending follow-ups but hides compaction barriers", async ({ page }) => {
  await mockServer(page, {
    pending: () => [
      {
        id: "msg_synthetic",
        sessionID,
        timeCreated: 1,
        type: "synthetic",
        delivery: "steer",
        data: { text: "synthetic follow-up", description: "generated", metadata: {} },
      },
      {
        id: "cmp_barrier",
        sessionID,
        timeCreated: 2,
        type: "compaction",
        data: { auto: true },
      },
    ],
  })

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, title)

  const dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock.getByText("synthetic follow-up")).toBeVisible()
  await expect(dock.getByRole("button", { name: "Queue: synthetic follow-up" })).toBeVisible()
  await expect(dock.getByText("cmp_barrier")).toHaveCount(0)
})

async function mockServer(
  page: Parameters<typeof mockOpenCodeServer>[0],
  input: Pick<Parameters<typeof mockOpenCodeServer>[1], "pending" | "onPendingMutation" | "onPrompt"> & {
    followup?: "steer" | "queue"
  },
) {
  const { followup = "steer", ...config } = input
  await mockOpenCodeServer(page, {
    protocol: "v2",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "pending-followups",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "opencode",
          name: "OpenCode",
          models: {
            "claude-opus-4-6": {
              id: "claude-opus-4-6",
              name: "Claude Opus 4.6",
              limit: { context: 200_000 },
            },
          },
        },
      ],
      connected: ["opencode"],
      default: { providerID: "opencode", modelID: "claude-opus-4-6" },
    },
    sessions: [
      {
        id: sessionID,
        slug: "pending-followups",
        projectID,
        directory,
        title,
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "busy" } },
    ...config,
  })
  await page.addInitScript((preferred) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true, followup: preferred } }))
  }, followup)
}
