type StorageCleanupListener = () => void

const listeners = new Set<StorageCleanupListener>()
let pendingFailure = false

export function reportStorageCleanupFailure(): void {
  if (listeners.size === 0) {
    pendingFailure = true
    return
  }
  for (const listener of listeners) listener()
}

export function subscribeStorageCleanupEvents(listener: StorageCleanupListener): () => void {
  listeners.add(listener)
  if (pendingFailure) {
    listener()
    pendingFailure = false
  }
  return () => listeners.delete(listener)
}
