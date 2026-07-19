import { describe, expect, test } from "bun:test"
import { createRoot, onCleanup } from "solid-js"
import { createRefCountMap } from "./refcount"
import { pathKey } from "./path-key"

describe("createRefCountMap", () => {
  test("removes an item after its last owner is disposed", () => {
    const removed: string[] = []
    const map = createRefCountMap(
      (key) => key,
      (key) => removed.push(key),
    )
    const first = createRoot((dispose) => {
      map("/project")
      return dispose
    })
    const second = createRoot((dispose) => {
      map("/project")
      return dispose
    })

    first()
    expect(removed).toEqual([])
    second()
    expect(removed).toEqual(["/project"])
  })

  test("keeps equivalent path consumers until the last owner is disposed", () => {
    const removed: string[] = []
    const map = createRefCountMap(
      (key) => key,
      (key) => removed.push(key),
      pathKey,
    )
    const first = createRoot((dispose) => ({ dispose, item: map("C:\\repo") }))
    const second = createRoot((dispose) => ({ dispose, item: map("C:/repo/") }))

    expect(first.item).toBe("C:\\repo")
    expect(second.item).toBe(first.item)
    first.dispose()
    expect(removed).toEqual([])
    second.dispose()
    expect(removed).toEqual(["C:/repo"])
  })

  test("keeps the cached item's owner alive until the last consumer is disposed", () => {
    const cleaned: string[] = []
    const map = createRefCountMap((key) => {
      onCleanup(() => cleaned.push(key))
      return { key }
    })
    const first = createRoot((dispose) => {
      const item = map("/project")
      return { dispose, item }
    })
    const second = createRoot((dispose) => {
      const item = map("/project")
      return { dispose, item }
    })

    expect(first.item).toBe(second.item)
    first.dispose()
    expect(cleaned).toEqual([])
    second.dispose()
    expect(cleaned).toEqual(["/project"])
  })
})
