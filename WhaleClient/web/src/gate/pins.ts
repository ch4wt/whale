/** 置顶会话：按账号隔离存在本机 localStorage，不写数据库 */
import { accountStorageScope } from './session.js'

const KEY_PREFIX = 'whaleclient:pinned'

const storageKey = (): string => `${KEY_PREFIX}:${accountStorageScope()}`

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
  return next
}
