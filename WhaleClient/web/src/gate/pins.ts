/** 置顶会话：按账号隔离存在本机 localStorage，不写数据库 */
import { accountStorageScope } from './session.js'

const KEY_PREFIX = 'whaleclient:pinned'
export const PINS_CHANGE_EVENT = 'whaleclient:pins'

const storageKey = (): string => `${KEY_PREFIX}:${accountStorageScope()}`

const emitPinsChange = (): void => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(PINS_CHANGE_EVENT))
  }
}

export const readPinned = (): Set<string> => {
  try {
    const raw = localStorage.getItem(storageKey())
    return new Set<string>(raw ? (JSON.parse(raw) as string[]) : [])
  } catch {
    return new Set()
  }
}

export const writePinned = (ids: Set<string>): void => {
  localStorage.setItem(storageKey(), JSON.stringify([...ids]))
}

export const isPinned = (id: string): boolean => readPinned().has(id)

export const togglePin = (id: string): boolean => {
  const pinned = readPinned()
  const next = !pinned.has(id)
  if (next) pinned.add(id)
  else pinned.delete(id)
  writePinned(pinned)
  emitPinsChange()
  return next
}

export const setPinned = (ids: Iterable<string>, pinnedState: boolean): void => {
  const pinned = readPinned()
  let changed = false
  for (const id of ids) {
    if (pinnedState && !pinned.has(id)) {
      pinned.add(id)
      changed = true
    } else if (!pinnedState && pinned.has(id)) {
      pinned.delete(id)
      changed = true
    }
  }
  if (!changed) return
  writePinned(pinned)
  emitPinsChange()
}

export const clearPinned = (): void => {
  if (readPinned().size === 0) return
  localStorage.removeItem(storageKey())
  emitPinsChange()
}
