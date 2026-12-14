import { useSyncExternalStore } from 'react'

export type PreviewKind = 'pdf' | 'text' | 'code'

export type PreviewFile = {
  id: string
  name: string
  url?: string | null
  serverId?: string | null
  kind: PreviewKind
  language?: string
}

let current: PreviewFile | null = null
const listeners = new Set<() => void>()

const emit = () => {
  for (const listener of listeners) listener()
}

export const openPreview = (file: PreviewFile): void => {
  current = file
  emit()
}

export const closePreview = (): void => {
  if (current === null) return
  current = null
  emit()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const usePreviewFile = (): PreviewFile | null =>
  useSyncExternalStore(
    subscribe,
    () => current,
    () => current
  )
