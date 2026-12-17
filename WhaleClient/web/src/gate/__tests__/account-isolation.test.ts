import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  AUTH_STORAGE_KEY,
  fetchSelf,
  loadAuth,
  login,
  requestWithAuth,
  restoreBrowserAuth,
  saveAvatar,
  saveAuth,
  submitLoginCode,
  updateAuthUser,
  type StoredAuth,
} from '../api/auth.js'
import { ensureApiKey } from '../api/chat.js'
import { PINS_CHANGE_EVENT, clearPinned, isPinned, readPinned, setPinned, togglePin } from '../pins.js'
import {
  SIGN_OUT_EVENT,
  accountStorageScope,
  readSession,
  rememberUser,
  signOut,
} from '../session.js'
// rspack 构建期 DefinePlugin 注入的常量，单测环境补空串即可
;(globalThis as { __API_ORIGIN__?: string }).__API_ORIGIN__ ??= ''
const { setDraftText, useDrafts } = await import('../../demo/services/chat/drafts.js')
const { getMemoryFileCount, saveFiles } = await import('../../demo/services/chat/db.js')
const { initChat, resetChatStore, useChatStore } = await import('../../demo/services/chat/store.js')
const { useUploads } = await import('../../demo/services/attachments.js')

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>()

  get length(): number {
    return this.data.size
  }

  clear(): void {
    this.data.clear()
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.data.delete(key)
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value))
  }
}

const originalGlobals = {
  localStorage: globalThis.localStorage,
  window: globalThis.window,
  location: globalThis.location,
  fetch: globalThis.fetch,
}

let events: EventTarget

beforeEach(() => {
  events = new EventTarget()
  const storage = new MemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://chat.example.com', reload: () => {} },
    configurable: true,
  })
})

afterEach(() => {
  resetChatStore()
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalGlobals.localStorage,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'window', {
    value: originalGlobals.window,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'location', {
    value: originalGlobals.location,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'fetch', {
    value: originalGlobals.fetch,
    configurable: true,
  })
})

test('accountStorageScope isolates distinct accounts on the same server and stays stable across renames and re-logins', () => {
  const userA: StoredAuth = {
    server: 'https://api.example.com',
    token: 'pat-a-1',
    expiresAt: 9999999999,
    user: { id: 101, username: 'alice' },
  }
  const userARenamedRelogin: StoredAuth = {
    server: 'https://API.example.com/',
    token: 'pat-a-2',
    expiresAt: 9999999999,
    user: { id: 101, username: 'alice_new' },
  }
  const userB: StoredAuth = {
    server: 'https://api.example.com',
    token: 'pat-b-1',
    expiresAt: 9999999999,
    user: { id: 102, username: 'testzxw' },
  }
  const userAOtherServer: StoredAuth = {
    server: 'https://staging.example.com',
    token: 'pat-a-staging',
    expiresAt: 9999999999,
    user: { id: 101, username: 'alice' },
  }

  const scopeA = accountStorageScope(userA)
  const scopeARenamed = accountStorageScope(userARenamedRelogin)
  const scopeB = accountStorageScope(userB)
  const scopeAOtherServer = accountStorageScope(userAOtherServer)
  const scopeGuest = accountStorageScope(null)

  assert.equal(scopeA, scopeARenamed)
  assert.notEqual(scopeA, scopeB)
  assert.notEqual(scopeA, scopeAOtherServer)
  assert.notEqual(scopeA, scopeGuest)
  assert.equal(scopeGuest, 'guest')
})

test('fallback scope without user.id isolates tokens without exposing raw PAT', () => {
  const secretToken = 'pat-very-secret-token-value'
  const first: StoredAuth = {
    server: 'https://api.example.com',
    token: secretToken,
    expiresAt: 9999999999,
  }
  const second: StoredAuth = {
    server: 'https://api.example.com',
    token: 'pat-another-secret-token',
    expiresAt: 9999999999,
  }

  const scope1 = accountStorageScope(first)
  const scope2 = accountStorageScope(second)
  assert.notEqual(scope1, scope2)
  assert.notEqual(scope1, 'guest')
  assert.equal(scope1.includes(secretToken), false)
})

test('pinned sessions are isolated per account', () => {
  const userA: StoredAuth = {
    server: 'https://api.example.com',
    token: 'pat-a',
    expiresAt: 9999999999,
    user: { id: 10, username: 'alice' },
  }
  const userB: StoredAuth = {
    server: 'https://api.example.com',
    token: 'pat-b',
    expiresAt: 9999999999,
    user: { id: 11, username: 'bob' },
  }

  saveAuth(userA)
  assert.equal(togglePin('session-a-1'), true)
  assert.equal(isPinned('session-a-1'), true)

  saveAuth(userB)
  assert.equal(readPinned().size, 0)
  assert.equal(isPinned('session-a-1'), false)
  assert.equal(togglePin('session-b-1'), true)

  saveAuth(userA)
  assert.deepEqual([...readPinned()], ['session-a-1'])
  assert.equal(isPinned('session-b-1'), false)
})

test('setPinned and clearPinned support batch pin/unpin and emit change events only on change', () => {
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-a',
    expiresAt: 9999999999,
    user: { id: 10, username: 'alice' },
  })
  let eventsCount = 0
  const listener = () => {
    eventsCount += 1
  }
  window.addEventListener(PINS_CHANGE_EVENT, listener)
  try {
    setPinned(['s1', 's2'], true)
    assert.deepEqual([...readPinned()], ['s1', 's2'])
    assert.equal(eventsCount, 1)

    // Re-pinning already pinned IDs is a no-op and emits no extra event
    setPinned(['s1', 's2'], true)
    assert.equal(eventsCount, 1)

    setPinned(['s1'], false)
    assert.deepEqual([...readPinned()], ['s2'])
    assert.equal(eventsCount, 2)

    clearPinned()
    assert.equal(readPinned().size, 0)
    assert.equal(eventsCount, 3)

    clearPinned()
    assert.equal(eventsCount, 3)
  } finally {
    window.removeEventListener(PINS_CHANGE_EVENT, listener)
  }
})

test('updateAuthUser preserves user.id and keeps accountStorageScope unchanged after username change', () => {
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-a',
    expiresAt: 9999999999,
    user: { id: 42, username: 'before' },
  })
  const scopeBefore = accountStorageScope()

  const updated = updateAuthUser({ username: 'after' })
  assert.equal(updated?.user?.id, 42)
  assert.equal(updated?.user?.username, 'after')
  assert.equal(accountStorageScope(), scopeBefore)
  assert.equal(readSession()?.username, 'after')
})

test('ensureApiKey does not reuse a cached API key belonging to a different userId on the same server', async () => {
  localStorage.setItem(
    'whaleclient:apikey',
    JSON.stringify({ server: 'https://api.example.com', userId: 10, key: 'sk-user-10' })
  )

  const requestedUrls: string[] = []
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.endsWith('/api/token/?p=1&page_size=100')) {
        return new Response(
          JSON.stringify({ success: true, data: [{ id: 7, name: 'WhaleClient Web', status: 1 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/token/7/key')) {
        return new Response(JSON.stringify({ success: true, data: { key: 'sk-user-11' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
    configurable: true,
  })

  const keyForB = await ensureApiKey({
    server: 'https://api.example.com',
    token: 'pat-b',
    expiresAt: 9999999999,
    user: { id: 11, username: 'bob' },
  })

  assert.equal(keyForB, 'sk-user-11')
  assert.equal(requestedUrls.length, 2)
})

test('signOut dispatches signout cleanup before clearing auth and resets chat store, drafts, uploads, and memory files', async () => {
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-a',
    expiresAt: 9999999999,
    user: { id: 10, username: 'alice' },
  })
  rememberUser('alice')
  saveAvatar('/avatars/alice.png')
  localStorage.setItem('whaleclient:apikey', JSON.stringify({ server: 'https://api.example.com', userId: 10, key: 'sk-a' }))
  localStorage.setItem('chat-demo:api-key', 'sk-a')

  const streamController = new AbortController()
  useChatStore.setState({
    ready: true,
    sessions: [{ id: 's1', title: 'Old chat', createdAt: 1, updatedAt: 2 }],
    sessionCache: {
      s1: { id: 's1', title: 'Old chat', createdAt: 1, updatedAt: 2, messages: [], rootMessageId: null },
    },
    activeId: 's1',
    streaming: { s1: streamController },
  })
  setDraftText('s1', 'unsent message')
  useUploads.setState({ tasks: { f1: { status: 'done', serverId: 'srv-1' } } })
  await saveFiles([{ id: 'f1', blob: new Blob(['img'], { type: 'image/png' }) }])
  assert.equal(getMemoryFileCount(), 1)

  let authPresentDuringSignOutEvent = false
  let reloaded = false
  Object.defineProperty(globalThis, 'location', {
    value: {
      origin: 'https://chat.example.com',
      reload: () => {
        reloaded = true
      },
    },
    configurable: true,
  })
  window.addEventListener(SIGN_OUT_EVENT, () => {
    authPresentDuringSignOutEvent = Boolean(localStorage.getItem(AUTH_STORAGE_KEY))
    resetChatStore()
  })

  const called: Array<{ url: string; method: string; auth: string | null }> = []
  let authPresentDuringServerRevoke = false
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      called.push({ url, method, auth: headers.get('Authorization') })
      if (url.endsWith('/api/user/access_tokens/current')) {
        authPresentDuringServerRevoke = Boolean(localStorage.getItem(AUTH_STORAGE_KEY))
      }
      return Response.json({ success: true, data: null })
    },
    configurable: true,
  })

  await signOut()

  assert.deepEqual(called, [
    { url: 'https://api.example.com/api/user/access_tokens/current', method: 'DELETE', auth: 'Bearer pat-a' },
    { url: 'https://api.example.com/api/user/auth/logout', method: 'POST', auth: 'Bearer pat-a' },
  ])
  assert.equal(authPresentDuringServerRevoke, true)
  assert.equal(authPresentDuringSignOutEvent, true)
  assert.equal(reloaded, true)
  assert.equal(streamController.signal.aborted, true)
  assert.equal(loadAuth(), null)
  assert.equal(localStorage.getItem('whaleclient:user'), null)
  assert.equal(localStorage.getItem('whaleclient:avatar'), null)
  assert.equal(localStorage.getItem('whaleclient:apikey'), null)
  assert.equal(localStorage.getItem('chat-demo:api-key'), null)
  assert.equal(useChatStore.getState().ready, false)
  assert.deepEqual(useChatStore.getState().sessions, [])
  assert.deepEqual(useChatStore.getState().sessionCache, {})
  assert.equal(useChatStore.getState().activeId, null)
  assert.equal(useDrafts.getState().drafts.size, 0)
  assert.deepEqual(useUploads.getState().tasks, {})
  assert.equal(getMemoryFileCount(), 0)
})

test('readSession prefers active auth.user.username over stale whaleclient:user cache', () => {
  rememberUser('old-alice')
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-bob',
    expiresAt: 9999999999,
    user: { id: 20, username: 'bob' },
  })
  assert.equal(readSession()?.username, 'bob')
})

test('password login and concurrent chat initialization reuse the session without issuing a PAT', async () => {
  rememberUser('old-alice')
  saveAvatar('/avatars/old-alice.png')
  localStorage.setItem('whaleclient:apikey', JSON.stringify({ server: location.origin, userId: 10, key: 'sk-old' }))
  localStorage.setItem('chat-demo:api-key', 'sk-old')

  const user = { id: 20, username: 'bob' }
  const steps = [
    ['GET /api/user/login/encryption-key', { enabled: false }],
    ['POST /api/user/login', {
      access_token: 'session-bob',
      access_expires_at: Math.floor(Date.now() / 1000) + 900,
      session: { sid: 'sid-bob' },
      user,
    }],
    ['GET /api/user/self', user],
    ['GET /api/token/?p=1&page_size=100', { items: [{ id: 8, name: 'WhaleClient Web', status: 1 }] }],
    ['POST /api/token/8/key', { key: 'sk-bob' }],
    ['GET /api/conversations', { items: [] }],
  ] as const
  const calls: string[] = []
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = new URL(input)
      const call = `${init?.method ?? 'GET'} ${url.pathname}${url.search}`
      const step = steps[calls.length]
      calls.push(call)
      assert.equal(call, step?.[0])
      assert.equal(init?.credentials, url.pathname === '/api/user/login' ? 'same-origin' : 'omit')
      if (calls.length > 2) assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer session-bob')
      return Response.json({ success: true, data: step[1] })
    },
    configurable: true,
  })

  const step = await login(location.origin, 'bob', 'secret-123')
  assert.equal(step.kind, 'done')
  if (step.kind !== 'done') return
  assert.equal(step.auth.sessionId, 'sid-bob')
  assert.equal(step.auth.user?.id, 20)
  assert.equal(localStorage.getItem(AUTH_STORAGE_KEY)?.includes('session-bob'), false)
  assert.equal(localStorage.getItem('whaleclient:avatar'), null)
  assert.equal(localStorage.getItem('whaleclient:apikey'), null)
  assert.equal(localStorage.getItem('chat-demo:api-key'), null)
  assert.equal(readSession()?.username, 'bob')

  assert.deepEqual(await Promise.all([fetchSelf(step.auth), fetchSelf(step.auth)]), [user, user])
  assert.deepEqual(await Promise.all([ensureApiKey(step.auth), ensureApiKey(step.auth)]), ['sk-bob', 'sk-bob'])
  await Promise.all([initChat(), initChat()])
  assert.equal(useChatStore.getState().ready, true)
  assert.deepEqual(calls, steps.map(([call]) => call))
})

test('password login keeps server-required 2FA and completes only after a valid code', async () => {
  const calls: string[] = []
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input).pathname
      calls.push(path)
      if (path === '/api/user/login/encryption-key') {
        return Response.json({ success: true, data: { enabled: false } })
      }
      if (path === '/api/user/login') {
        return Response.json({ success: true, data: {
          require_verification: true, flow_token: 'login-flow', methods: [{ method: '2fa', available: true }],
        } })
      }
      assert.equal(path, '/api/user/login/verify')
      assert.equal(init?.credentials, 'same-origin')
      const body = JSON.parse(String(init?.body))
      assert.deepEqual({ ...body, code: undefined }, { flow_token: 'login-flow', method: '2fa', code: undefined })
      if (body.code === 'wrong') return Response.json({ success: false, message: 'Invalid code' }, { status: 401 })
      return Response.json({ success: true, data: {
        access_token: 'verified-token', access_expires_at: Math.floor(Date.now() / 1000) + 900,
        session: { sid: 'verified-sid' }, user: { id: 20 },
      } })
    },
    configurable: true,
  })

  const step = await login(location.origin, 'bob', 'secret-123')
  assert.equal(step.kind, 'loginCode')
  assert.equal(loadAuth(), null)
  if (step.kind !== 'loginCode') return
  await assert.rejects(submitLoginCode(location.origin, step.flowToken, 'wrong', step.authMode), { status: 401 })
  assert.equal(loadAuth(), null)
  assert.equal((await submitLoginCode(location.origin, step.flowToken, '123456', step.authMode)).kind, 'done')
  assert.equal(loadAuth()?.sessionId, 'verified-sid')
  assert.deepEqual(calls, [
    '/api/user/login/encryption-key', '/api/user/login', '/api/user/login/verify', '/api/user/login/verify',
  ])
})

test('cookie restore is shared, binds the expected SID, and drops invalid sessions', async () => {
  const server = location.origin
  saveAuth({ server, token: '', sessionId: 'expected-sid', expiresAt: 0, user: { id: 20 } })
  let refreshCount = 0
  let mismatch = false
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      if (String(input) === server + '/api/user/auth/refresh') {
        ++refreshCount
        assert.equal(headers.get('X-Auth-Session'), 'expected-sid')
        assert.equal(headers.has('Authorization'), false)
        assert.equal(init?.credentials, 'same-origin')
        if (mismatch) {
          return Response.json({ success: false, message: 'Conflict' }, { status: 409 })
        }
        return Response.json({ success: true, data: {
          access_token: 'renewed-token', access_expires_at: Math.floor(Date.now() / 1000) + 900,
          session: { sid: 'expected-sid' },
        } })
      }
      assert.equal(String(input), server + '/api/user/self')
      assert.equal(headers.get('Authorization'), 'Bearer renewed-token')
      return Response.json({ success: true, data: { id: 20 } })
    },
    configurable: true,
  })

  assert.equal(loadAuth(), null)
  const [first, second] = await Promise.all([restoreBrowserAuth(), restoreBrowserAuth()])
  assert.deepEqual(first, second)
  assert.ok(first)
  assert.equal(refreshCount, 1)
  assert.deepEqual(await requestWithAuth(first, '/api/user/self'), { id: 20 })
  assert.equal(localStorage.getItem(AUTH_STORAGE_KEY)?.includes('renewed-token'), false)

  mismatch = true
  assert.equal(await restoreBrowserAuth(), null)
  assert.equal(loadAuth(), null)
  assert.equal(localStorage.getItem(AUTH_STORAGE_KEY), null)
})

test('signOut still clears local storage and reloads when revoke fails with network error or 401', async () => {
  for (const mode of ['network-error', 'unauthorized'] as const) {
    saveAuth({
      server: 'https://api.example.com',
      token: 'pat-expired',
      expiresAt: 9999999999,
      user: { id: 10, username: 'alice' },
    })
    rememberUser('alice')
    saveAvatar('/avatars/alice.png')
    localStorage.setItem('whaleclient:apikey', JSON.stringify({ server: 'https://api.example.com', userId: 10, key: 'sk-a' }))
    localStorage.setItem('chat-demo:api-key', 'sk-a')

    let reloaded = false
    Object.defineProperty(globalThis, 'location', {
      value: {
        origin: 'https://chat.example.com',
        reload: () => {
          reloaded = true
        },
      },
      configurable: true,
    })
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => {
        if (mode === 'network-error') {
          throw new Error('network down')
        }
        return Response.json({ success: false, message: 'Unauthorized' }, { status: 401 })
      },
      configurable: true,
    })

    await signOut()

    assert.equal(reloaded, true, mode)
    assert.equal(loadAuth(), null, mode)
    assert.equal(localStorage.getItem('whaleclient:user'), null, mode)
    assert.equal(localStorage.getItem('whaleclient:avatar'), null, mode)
    assert.equal(localStorage.getItem('whaleclient:apikey'), null, mode)
    assert.equal(localStorage.getItem('chat-demo:api-key'), null, mode)
  }
})

test('401 on stored PAT clears local auth once and notifies expiration without retrying', async () => {
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-revoked',
    expiresAt: 9999999999,
    user: { id: 10, username: 'alice' },
  })
  rememberUser('alice')
  saveAvatar('/avatars/alice.png')
  localStorage.setItem('whaleclient:apikey', JSON.stringify({ server: 'https://api.example.com', userId: 10, key: 'sk-a' }))
  localStorage.setItem('chat-demo:api-key', 'sk-a')

  let fetchCount = 0
  let expiredEvents = 0
  const onExpired = () => {
    expiredEvents += 1
  }
  window.addEventListener('whaleclient:auth-expired', onExpired)
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => {
      fetchCount += 1
      return Response.json(
        { success: false, message: 'Unauthorized, invalid access token', message_key: 'Unauthorized, invalid access token' },
        { status: 401 }
      )
    },
    configurable: true,
  })

  try {
    const { fetchSelf } = await import('../api/auth.js')
    await assert.rejects(() => fetchSelf(loadAuth()!), { status: 401 })
    assert.equal(fetchCount, 1)
    assert.equal(expiredEvents, 1)
    assert.equal(loadAuth(), null)
    assert.equal(localStorage.getItem('whaleclient:user'), null)
    assert.equal(localStorage.getItem('whaleclient:avatar'), null)
    assert.equal(localStorage.getItem('whaleclient:apikey'), null)
    assert.equal(localStorage.getItem('chat-demo:api-key'), null)
  } finally {
    window.removeEventListener('whaleclient:auth-expired', onExpired)
  }
})
