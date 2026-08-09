import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test"
import { createComponent, createRoot } from "solid-js"
import h from "solid-js/h"
import { render } from "solid-js/web"

let SessionFollowupDock: typeof import("@/pages/session/composer/session-followup-dock").SessionFollowupDock
let createLegacyFollowupDockState: typeof import("@/pages/session/composer/session-followup-dock").createLegacyFollowupDockState
// Bun's direct TSX transform expects React; Solid hyperscript renders the actual component without Vite.
const runtime = globalThis as typeof globalThis & { React?: { createElement: typeof h } }

beforeAll(async () => {
  runtime.React = { createElement: h }
  mock.module("@/context/language", () => ({
    useLanguage: () => ({
      t: (key: string, params?: { count?: number }) => {
        if (key === "session.followupDock.summary.one") return `${params?.count} queued message`
        if (key === "session.followupDock.summary.other") return `${params?.count} queued messages`
        if (key === "session.followupDock.sendNow") return "Send now"
        return key
      },
    }),
  }))
  const dock = await import("@/pages/session/composer/session-followup-dock")
  SessionFollowupDock = dock.SessionFollowupDock
  createLegacyFollowupDockState = dock.createLegacyFollowupDockState
})

afterAll(() => {
  delete runtime.React
})

describe("session follow-up dock", () => {
  test("tracks legacy preview and collapse state", () => {
    createRoot((dispose) => {
      const state = createLegacyFollowupDockState(() => [{ text: "first follow-up" }, { text: "second follow-up" }])

      expect(state.collapsed()).toBe(false)
      expect(state.total()).toBe(2)
      expect(state.preview()).toBe("first follow-up")

      state.toggle()

      expect(state.collapsed()).toBe(true)
      dispose()
    })
  })

  test("renders the legacy summary and collapse control", () => {
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () =>
        createComponent(SessionFollowupDock, {
          kind: "legacy",
          items: [
            { id: "one", text: "first follow-up" },
            { id: "two", text: "second follow-up" },
          ],
          onSend: (_id: string) => undefined,
          onEdit: (_id: string) => undefined,
        }),
      root,
    )

    try {
      const icon = root.querySelector<HTMLElement>('[data-icon="chevron-down"]')!
      const sendButtons = () =>
        [...root.querySelectorAll<HTMLElement>('[data-component="button"]')].filter(
          (button) => button.textContent === "Send now",
        )

      expect(root.textContent).toContain("2 queued messages")
      expect(root.querySelector('[role="button"]')).not.toBeNull()
      expect(sendButtons()).toHaveLength(2)
      expect(icon.dataset.collapsed).toBe("false")
    } finally {
      dispose()
      root.remove()
    }
  })

  test("does not add legacy collapse controls to the pending dock", () => {
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () =>
        createComponent(SessionFollowupDock, {
          kind: "pending",
          steer: [{ id: "one", text: "server pending", disableUp: true, disableDown: true }],
          queue: [],
          paused: false,
          onMoveUp: (_id: string) => undefined,
          onMoveDown: (_id: string) => undefined,
          onMoveLane: (_id: string, _lane: "steer" | "queue") => undefined,
          onEdit: (_id: string) => undefined,
          onDelete: (_id: string) => undefined,
          onResume: (_event?: unknown) => undefined,
        }),
      root,
    )

    try {
      expect(root.textContent).toContain("server pending")
      expect(root.querySelector('[data-icon="chevron-down"]')).toBeNull()
      expect(root.textContent).not.toContain("queued messages")
    } finally {
      dispose()
      root.remove()
    }
  })

  test("keeps Resume available while row mutations are disabled by editing", () => {
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () =>
        createComponent(SessionFollowupDock, {
          kind: "pending",
          steer: [],
          queue: [{ id: "one", text: "server pending", disableUp: true, disableDown: true }],
          paused: true,
          disabled: true,
          resumeDisabled: false,
          onMoveUp: (_id: string) => undefined,
          onMoveDown: (_id: string) => undefined,
          onMoveLane: (_id: string, _lane: "steer" | "queue") => undefined,
          onEdit: (_id: string) => undefined,
          onDelete: (_id: string) => undefined,
          onResume: (_event?: unknown) => undefined,
        }),
      root,
    )

    try {
      const resume = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.includes("session.followupDock.resume"),
      )
      expect(resume?.disabled).toBe(false)
    } finally {
      dispose()
      root.remove()
    }
  })

  test("renders Resume for a paused dock with no visible pending rows", () => {
    const root = document.createElement("div")
    document.body.append(root)
    const dispose = render(
      () =>
        createComponent(SessionFollowupDock, {
          kind: "pending",
          steer: [],
          queue: [],
          paused: true,
          onMoveUp: (_id: string) => undefined,
          onMoveDown: (_id: string) => undefined,
          onMoveLane: (_id: string, _lane: "steer" | "queue") => undefined,
          onEdit: (_id: string) => undefined,
          onDelete: (_id: string) => undefined,
          onResume: (_event?: unknown) => undefined,
        }),
      root,
    )

    try {
      expect(root.textContent).toContain("session.followupDock.paused")
      expect(root.textContent).toContain("session.followupDock.resume")
    } finally {
      dispose()
      root.remove()
    }
  })
})
