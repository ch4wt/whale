/** 登录会话，供侧栏账号块与按账号存储隔离使用 */
import {
  DEMO_API_KEY_STORAGE,
  USER_STORAGE_KEY,
  clearAuth,
  loadAuth,
  revokeSessionOnSignOut,
  type StoredAuth,
} from './api/auth.js'
import { forgetApiKey } from './api/chat.js'

export const SIGN_OUT_EVENT = 'whaleclient:signout'

export type Session = { id?: number; username: string; server: string; quota?: number }

const readStoredUsername = (): string => {
  try {
    return (
      (JSON.parse(localStorage.getItem(USER_STORAGE_KEY) ?? '{}') as { username?: string }).username?.trim() ??
      ''
    )
  } catch {
    return ''
  }
}

/** 确定性 64 位非加密哈希，用于拼装无冲突且不暴露明文凭证的本地存储键 */
const hashScopePart = (input: string): string => {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`
}

const normalizeScopeServer = (raw: string): string => {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return 'default'
  try {
    const url = new URL(trimmed)
    return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return trimmed.toLowerCase()
  }
}

const serverScopeKey = (server: string): string => {
  const normalized = normalizeScopeServer(server)
  const hash = hashScopePart(normalized)
  try {
    const host = new URL(normalized).host.toLowerCase().replace(/[^a-z0-9.-]/g, '_')
    return host ? `${host}-${hash}` : `s-${hash}`
  } catch {
    return `s-${hash}`
  }
}

export const hasStableUserId = (auth: StoredAuth | null | undefined): boolean =>
  typeof auth?.user?.id === 'number' && Number.isFinite(auth.user.id) && auth.user.id > 0

/**
 * 当前账号的本地隔离命名空间（供置顶会话、多标签页账号切换检测与 React 视图重置使用）：
 * 优先使用服务端稳定的 server + user.id，改用户名不会导致命名空间漂移；
 * 缺少 user.id 时按 token/username 哈希隔离，绝不回落到公共默认空间。
 */
export const accountStorageScope = (auth: StoredAuth | null = loadAuth()): string => {
  if (!auth) return 'guest'
  const serverKey = serverScopeKey(auth.server)
  if (hasStableUserId(auth)) {
    return `${serverKey}:u${auth.user?.id}`
  }
  if (auth.sessionId) {
    return `${serverKey}:t-${hashScopePart(auth.sessionId)}`
  }
  if (auth.token) {
    return `${serverKey}:t-${hashScopePart(auth.token)}`
  }
  const username = auth.user?.username?.trim() || readStoredUsername()
  if (username) {
    return `${serverKey}:n-${hashScopePart(username)}`
  }
  return `${serverKey}:anon`
}

export const readSession = (): Session | null => {
  const auth = loadAuth()
  if (!auth) return null
  const username = auth.user?.username?.trim() || readStoredUsername()
  return { id: auth.user?.id, username, server: auth.server, quota: undefined }
}

export const rememberUser = (username: string): void => {
  localStorage.setItem(USER_STORAGE_KEY, JSON.stringify({ username }))
}

/** 服务器地址去掉协议，便于在窄侧栏显示 */
export const shortServer = (server: string): string => server.replace(/^https?:\/\//, '')

let signOutPromise: Promise<void> | null = null

export const signOut = (): Promise<void> => {
  if (signOutPromise) return signOutPromise
  signOutPromise = (async () => {
    try {
      await revokeSessionOnSignOut()
    } finally {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event(SIGN_OUT_EVENT))
      }
      clearAuth()
      forgetApiKey()
      localStorage.removeItem(USER_STORAGE_KEY)
      localStorage.removeItem(DEMO_API_KEY_STORAGE)
      signOutPromise = null
      location.reload()
    }
  })()
  return signOutPromise
}
