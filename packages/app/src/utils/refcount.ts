import { createRoot, getOwner, onCleanup } from "solid-js"

export function createRefCountMap<T>(
  create: (key: string) => T,
  remove?: (key: string) => void,
  identity: (key: string) => string = (key) => key,
) {
  const owner = getOwner()
  const items = new Map<string, { value: T; dispose: () => void }>()
  const refCounts = new Map<string, number>()

  const release = (id: string) => {
    if (!refCounts.has(id)) return
    const count = (refCounts.get(id) ?? 0) - 1
    if (count > 0) {
      refCounts.set(id, count)
      return
    }

    const item = items.get(id)
    remove?.(id)
    items.delete(id)
    refCounts.delete(id)
    item?.dispose()
  }

  if (owner) {
    onCleanup(() => {
      for (const [id, item] of items) {
        remove?.(id)
        item.dispose()
      }
      items.clear()
      refCounts.clear()
    })
  }

  return (key: string) => {
    const id = identity(key)
    onCleanup(() => release(id))

    const cached = items.get(id)
    if (cached) {
      refCounts.set(id, (refCounts.get(id) ?? 0) + 1)
      return cached.value
    }

    const item = createRoot((dispose) => ({ value: create(key), dispose }), owner)
    items.set(id, item)
    refCounts.set(id, 1)
    return item.value
  }
}
