import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { isPinned, readPinned, setPinned } from '../../../../gate/pins.js'
import { saveAuth, type StoredAuth } from '../../../../gate/api/auth.js'
import type { ConversationDTO, MessageDTO } from '../../../../gate/api/conversations.js'

;(globalThis as { __API_ORIGIN__?: string }).__API_ORIGIN__ ??= 'https://api.example.com'

const { ApiError, buildSyncHeaders, encodeUtf8Base64 } = await import('../../api/client.js')
const { isExtendedInputLimit } = await import('../../api/errors.js')
const { useToast } = await import('../../../components/base/toastState.js')
const { setApiKey, useSettings } = await import('../../settings.js')
const { useUploads } = await import('../../attachments.js')
const { getMemoryFileCount, loadFile, saveFiles } = await import('../db.js')
const { clearHistory } = await import('../backup.js')
const { getVisibleMessages } = await import('../branches.js')
const { addDraftFiles, getDraft, setDraftText, useDrafts } = await import('../drafts.js')
const { groupSessions } = await import('../sessionGroups.js')
const { translate } = await import('../../../i18n/index.js')
const {
  ensureSessionLoaded,
  hydrateSessionFromCloud,
  importCloudSessions,
  initChat,
  pinSessions,
  removeSession,
  renameSession,
  resetChatStore,
  selectSession,
  sendMessage,
  useChatStore,
} = await import('../store.js')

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

const AUTH_A: StoredAuth = {
  server: 'https://api.example.com',
  token: 'pat-user-a',
  expiresAt: 9999999999,
  user: { id: 101, username: 'alice' },
}

const jsonResponse = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({ success: status < 400, message: status >= 400 ? 'boom' : '', data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const sseResponse = (events: { event: string; data: unknown }[]): Response => {
  const payload = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

const waitForCondition = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

beforeEach(() => {
  const storage = new MemoryStorage()
  const events = new EventTarget()
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', {
    value: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'location', {
    value: { origin: 'https://chat.example.com', hash: '#chat', reload: () => {} },
    configurable: true,
  })
  useToast.setState({ id: 0, message: null })
  setApiKey('sk-test-key')
  resetChatStore()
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

test('encodeUtf8Base64 and buildSyncHeaders safely encode Chinese filenames and metadata', () => {
  const headers = buildSyncHeaders({
    conversationId: 'conv-1',
    userMessageId: 'u-1',
    assistantMessageId: 'a-1',
    parentMessageId: 'prev-1',
    attachments: [
      {
        id: 'att-1',
        serverId: 'file_srv_1',
        name: '需求文档_第一阶段.pdf',
        size: 1024,
        isImage: false,
        mimeType: 'application/pdf',
      },
    ],
    meta: {
      model: 'deepseek-flash',
      thinking: true,
      search: false,
      latestReminder: '当前时间：2026',
    },
  })

  assert.equal(headers['X-Conversation-Id'], 'conv-1')
  assert.equal(headers['X-User-Message-Id'], 'u-1')
  assert.equal(headers['X-Assistant-Message-Id'], 'a-1')
  assert.equal(headers['X-Parent-Message-Id'], 'prev-1')
  assert.ok(headers['X-Message-Attachments'])
  assert.ok(headers['X-Message-Meta'])

  const decodedAttachments = JSON.parse(
    Buffer.from(headers['X-Message-Attachments'], 'base64').toString('utf8')
  )
  assert.equal(decodedAttachments[0].name, '需求文档_第一阶段.pdf')
  assert.equal(decodedAttachments[0].serverId, 'file_srv_1')

  const decodedMeta = JSON.parse(Buffer.from(headers['X-Message-Meta'], 'base64').toString('utf8'))
  assert.equal(decodedMeta.model, 'deepseek-flash')
  assert.equal(decodedMeta.thinking, true)
  assert.equal(decodedMeta.latestReminder, '当前时间：2026')

  // Without attachments or parentId, optional headers are omitted
  const minimal = buildSyncHeaders({
    conversationId: 'conv-2',
    userMessageId: 'u-2',
    assistantMessageId: 'a-2',
    parentMessageId: null,
    attachments: [],
  })
  assert.equal(minimal['X-Parent-Message-Id'], undefined)
  assert.equal(minimal['X-Message-Attachments'], undefined)
  assert.equal(minimal['X-Message-Meta'], undefined)
  assert.deepEqual(buildSyncHeaders(undefined), {})

  // Round-trip sanity check on multi-byte unicode
  const text = '小虎鲸🐳云同步'
  assert.equal(Buffer.from(encodeUtf8Base64(text), 'base64').toString('utf8'), text)

  // Oversized attachment list (e.g. 75 photos) omits X-Message-Attachments from HTTP headers to avoid 431
  const manyImages = Array.from({ length: 75 }, (_, i) => ({
    id: `img-${i}`,
    serverId: `file-api-${i}`,
    name: `photo-${i}.jpg`,
    size: 200_000,
    isImage: true,
    mimeType: 'image/jpeg',
  }))
  const oversizedHeaders = buildSyncHeaders({
    conversationId: 'conv-3',
    userMessageId: 'u-3',
    assistantMessageId: 'a-3',
    attachments: manyImages,
  })
  assert.equal(oversizedHeaders['X-Message-Attachments'], undefined)
  assert.equal(oversizedHeaders['X-Conversation-Id'], 'conv-3')
})

test('#demo mode and unauthenticated state skip /api/conversations without crashing', async () => {
  let fetchCalled = 0
  Object.defineProperty(globalThis, 'fetch', {
    value: async () => {
      fetchCalled += 1
      throw new Error('Should not call fetch in demo or unauthenticated mode')
    },
    configurable: true,
  })

  // Unauthenticated
  await initChat()
  assert.equal(useChatStore.getState().ready, true)
  assert.deepEqual(useChatStore.getState().sessions, [])
  assert.equal(fetchCalled, 0)

  // Demo token
  resetChatStore()
  saveAuth({ server: 'https://api.example.com', token: 'demo', expiresAt: 0 })
  await initChat()
  assert.equal(useChatStore.getState().ready, true)
  assert.deepEqual(useChatStore.getState().sessions, [])
  assert.equal(fetchCalled, 0)
})

test('hydrateSessionFromCloud restores attachments, rich blocks, fallback text, interrupted status, and branches', () => {
  const conv: ConversationDTO = {
    id: 'conv-hydrate',
    title: '云端对话',
    model: 'deepseek-flash',
    system_prompt: '',
    created_at: 1000,
    updated_at: 4000,
  }
  const items: MessageDTO[] = [
    {
      id: 'u1',
      conversation_id: conv.id,
      role: 'user',
      content: '帮我看这张图',
      attachments: [
        {
          id: 'file-1',
          serverId: 'srv-file-1',
          name: '截图.png',
          size: 2048,
          isImage: true,
          mimeType: 'image/png',
        },
      ],
      metadata: { parentId: null },
      created_at: 1000,
    },
    {
      id: 'a1',
      conversation_id: conv.id,
      role: 'assistant',
      content: '第一版回答',
      metadata: {
        parentId: 'u1',
        model: 'deepseek-flash',
        thinking: true,
        status: 'interrupted',
        blocks: [
          { type: 'thinking', thinking: '先分析图片', startedAt: 1001, endedAt: 1002 },
          { type: 'text', text: '第一版回答' },
        ],
      },
      created_at: 2000,
    },
    {
      id: 'a2',
      conversation_id: conv.id,
      role: 'assistant',
      content: '第二版回答（无 blocks 降级）',
      metadata: {
        parentId: 'u1',
        status: 'done',
      },
      created_at: 3000,
    },
  ]

  const session = hydrateSessionFromCloud(conv, items)
  assert.equal(session.id, 'conv-hydrate')
  assert.equal(session.rootMessageId, 'u1')
  assert.equal(session.messages.length, 3)

  const u1 = session.messages[0]
  assert.equal(u1.role, 'user')
  assert.equal(u1.files.length, 1)
  assert.equal(u1.files[0].serverId, 'srv-file-1')

  const a1 = session.messages[1]
  assert.equal(a1.role, 'assistant')
  assert.equal(a1.status, 'stopped') // interrupted maps to stopped so continueReply works
  assert.equal(a1.blocks.length, 2)
  assert.equal(a1.blocks[0].type, 'thinking')

  const a2 = session.messages[2]
  assert.equal(a2.role, 'assistant')
  assert.equal(a2.status, 'done')
  assert.equal(a2.prefix, true)
  assert.deepEqual(a2.blocks, [{ type: 'text', text: '第二版回答（无 blocks 降级）' }])

  // Latest sibling branch (a2) is selected by default
  const visible = getVisibleMessages(session)
  assert.deepEqual(
    visible.map((m) => m.id),
    ['u1', 'a2']
  )

  // Edited root user message (metadata: null on both u1 and u1b, matching backend ConversationSync)
  const editedSession = hydrateSessionFromCloud(conv, [
    { id: 'u1', conversation_id: conv.id, role: 'user', content: '原问题', attachments: [], metadata: null, created_at: 1000 },
    { id: 'a1', conversation_id: conv.id, role: 'assistant', content: '原回答', attachments: [], metadata: { parentId: 'u1', status: 'done' }, created_at: 2000 },
    { id: 'u1b', conversation_id: conv.id, role: 'user', content: '修改后的问题', attachments: [], metadata: null, created_at: 3000 },
    { id: 'a1b', conversation_id: conv.id, role: 'assistant', content: '新回答', attachments: [], metadata: { parentId: 'u1b', status: 'done' }, created_at: 4000 },
  ])
  assert.equal(editedSession.rootMessageId, 'u1b')
  assert.deepEqual(
    getVisibleMessages(editedSession).map((m) => m.id),
    ['u1b', 'a1b']
  )
})

test('sendMessage creates cloud conversation before streaming and sends SSE sync headers without leaking to generateTitle', async () => {
  saveAuth(AUTH_A)
  const calls: { method: string; url: string; headers: Headers; body?: string }[] = []

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      const body = typeof init?.body === 'string' ? init.body : undefined
      calls.push({ method, url, headers, body })

      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({ items: [] })
      }
      if (method === 'POST' && url.endsWith('/api/conversations')) {
        const parsed = JSON.parse(body ?? '{}') as { id: string }
        return jsonResponse({
          id: parsed.id,
          title: '',
          model: 'deepseek-flash',
          system_prompt: '',
          created_at: 1000,
          updated_at: 1000,
        })
      }
      if (method === 'POST' && url.endsWith('/v1/messages')) {
        // First call: main chat turn (has X-Conversation-Id); second call: generateTitle (MUST NOT have X-Conversation-Id)
        if (headers.get('X-Conversation-Id')) {
          return sseResponse([
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好！' } } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ])
        }
        return sseResponse([
          { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '问候对话' } } },
          { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } } },
          { event: 'message_stop', data: { type: 'message_stop' } },
        ])
      }
      if (method === 'PATCH' && url.includes('/api/conversations/')) {
        const parsed = JSON.parse(body ?? '{}') as { title?: string }
        return jsonResponse({
          id: 'ok',
          title: parsed.title ?? '',
          model: 'deepseek-flash',
          system_prompt: '',
          created_at: 1000,
          updated_at: 1000,
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  setDraftText(null, '你好呀')
  assert.equal(sendMessage(null), true)

  // Optimistic session is immediately created and active
  const activeId = useChatStore.getState().activeId
  assert.ok(activeId)
  assert.equal(useChatStore.getState().sessions.length, 1)

  // Wait for streaming + generateTitle + PATCH to finish
  await waitForCondition(
    () =>
      Object.keys(useChatStore.getState().streaming).length === 0 &&
      useChatStore.getState().sessions[0]?.title === '问候对话'
  )

  const postConvIndex = calls.findIndex((c) => c.method === 'POST' && c.url.endsWith('/api/conversations'))
  const streamCalls = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/v1/messages'))
  assert.ok(postConvIndex >= 0)
  assert.equal(streamCalls.length, 2)
  assert.ok(calls.indexOf(streamCalls[0]) > postConvIndex)

  // Main turn carries sync headers
  assert.equal(streamCalls[0].headers.get('X-Conversation-Id'), activeId)
  assert.ok(streamCalls[0].headers.get('X-User-Message-Id'))
  assert.ok(streamCalls[0].headers.get('X-Assistant-Message-Id'))
  assert.ok(streamCalls[0].headers.get('X-Message-Meta'))

  // generateTitle MUST NOT send X-Conversation-Id
  assert.equal(streamCalls[1].headers.get('X-Conversation-Id'), null)
  assert.equal(streamCalls[1].headers.get('X-User-Message-Id'), null)

  // PATCH synced generated title to backend
  const patchCall = calls.find((c) => c.method === 'PATCH' && c.url.endsWith(`/api/conversations/${activeId}`))
  assert.ok(patchCall)
  assert.deepEqual(JSON.parse(patchCall.body ?? '{}'), { title: '问候对话' })
})

const extendedInputError = 'user input too long, 110509 tokens exceeds max 32768 tokens'

test('a rejected EPUB turn retries silently with the same file and thinking, then restores web tools', async () => {
  saveAuth(AUTH_A)
  const { thinking, search } = useSettings.getState()
  const calls: { headers: Headers; body: Record<string, unknown> }[] = []
  const uploads: FormData[] = []
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (input: string, init: RequestInit) => {
      if (input.endsWith('/v1/files')) {
        uploads.push(init.body as FormData)
        return Response.json({ id: 'file-api-book' })
      }
      if (!input.endsWith('/v1/messages')) throw new Error(input)
      const headers = new Headers(init.headers)
      calls.push({ headers, body: JSON.parse(String(init.body)) })
      if (calls.length === 1) {
        const message = extendedInputError + ' (request_id: upstream-1) (request id: gateway-1)'
        return Response.json({ error: { message } }, { status: 400 })
      }
      return sseResponse([
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    },
  })
  const session = { id: 'book', title: 'Book', messages: [], rootMessageId: null, createdAt: 1, updatedAt: 1 }
  useChatStore.setState({ ready: true, activeId: 'book', sessionCache: { book: session } })
  useSettings.setState({ thinking: true, search: true })
  try {
    setDraftText('book', '总结全书')
    assert.equal(addDraftFiles('book', [new File(['book'], 'book.epub')], 'test'), null)
    await waitForCondition(() => Object.values(useUploads.getState().tasks)[0]?.status === 'done')
    assert.equal(sendMessage('book'), true)
    await waitForCondition(() => !useChatStore.getState().streaming.book)
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].get('purpose'), 'user_data')
    assert.equal(calls.length, 2)
    const [first, retry] = calls
    assert.deepEqual(first.body.safety_check, { level: 'high' })
    assert.deepEqual(retry.body.messages, [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'file', file_id: 'file-api-book' } },
        { type: 'text', text: '总结全书' },
      ],
    }])
    assert.equal(retry.body.model, 'deepseek-flash')
    assert.deepEqual(retry.body.thinking, { type: 'enabled' })
    assert.deepEqual(retry.body.tools, [])
    assert.equal(retry.body.safety_check, undefined)
    assert.equal(retry.body.max_tokens, undefined)
    for (const name of ['X-User-Message-Id', 'X-Assistant-Message-Id', 'anthropic-beta']) {
      assert.ok(first.headers.get(name))
      assert.equal(retry.headers.get(name), first.headers.get(name))
    }
    const meta = JSON.parse(Buffer.from(retry.headers.get('X-Message-Meta')!, 'base64').toString())
    assert.equal(meta.search, false)
    assert.equal(useToast.getState().message, null)
    setDraftText('book', '继续')
    assert.equal(sendMessage('book'), true)
    await waitForCondition(() => !useChatStore.getState().streaming.book)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[2].body.tools, first.body.tools)
    assert.deepEqual(calls[2].body.safety_check, { level: 'high' })
  } finally {
    useSettings.setState({ thinking, search })
  }
})

test('a repeated 32K rejection stops after one retry and preserves the full pasted text', async () => {
  const calls: Record<string, unknown>[] = []
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (_input: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)))
      return Response.json({ error: { message: extendedInputError } }, { status: 400 })
    },
  })
  await initChat()
  const text = 'blue '.repeat(110508) + 'end'
  setDraftText(null, text)
  assert.equal(sendMessage(null), true)
  await waitForCondition(() => Object.keys(useChatStore.getState().streaming).length === 0)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].title, { enabled: true })
  assert.equal(calls[1].title, undefined)
  assert.deepEqual(calls[1].messages, [{ role: 'user', content: text }])
  const state = useChatStore.getState()
  const reply = state.sessionCache[state.activeId!].messages.at(-1)
  assert.ok(reply?.role === 'assistant')
  assert.equal(reply.error?.message, extendedInputError)
})

test('only a pre-stream 400 for the DeepSeek extended input limit matches', () => {
  assert.equal(isExtendedInputLimit(new ApiError('http', extendedInputError, 400)), true)
  assert.equal(isExtendedInputLimit(new ApiError('stream', extendedInputError)), false)
  assert.equal(isExtendedInputLimit(new ApiError('http', extendedInputError, 429)), false)
  assert.equal(isExtendedInputLimit(new ApiError('http', 'Content Exists Risk', 400)), false)
  assert.equal(isExtendedInputLimit(new ApiError('http', 'max_tokens exceeds max 32768 tokens', 400)), false)
  assert.equal(isExtendedInputLimit(new ApiError('http', 'user input too long, 1100509 tokens exceeds max 1048576 tokens', 400)), false)
})

test('sendMessage rolls back optimistic session, restores draft, and shows toast when POST /api/conversations fails', async () => {
  saveAuth(AUTH_A)
  let messagesCalled = false

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({ items: [] })
      }
      if (method === 'POST' && url.endsWith('/api/conversations')) {
        return jsonResponse(null, 500)
      }
      if (url.endsWith('/v1/messages')) {
        messagesCalled = true
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  setDraftText(null, '不要丢掉我的输入')
  assert.equal(sendMessage(null), true)
  assert.equal(useChatStore.getState().sessions.length, 1)

  await waitForCondition(() => Object.keys(useChatStore.getState().streaming).length === 0)

  assert.equal(messagesCalled, false)
  assert.equal(useChatStore.getState().sessions.length, 0)
  assert.deepEqual(useChatStore.getState().sessionCache, {})
  assert.equal(useChatStore.getState().activeId, null)
  assert.equal(getDraft(null).text, '不要丢掉我的输入')
  assert.deepEqual(useToast.getState().message, { key: 'sessionCreateFailed', type: 'error' })
})

test('renameSession optimistically updates title and rolls back with error toast on PATCH failure', async () => {
  saveAuth(AUTH_A)
  let failPatch = false

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c1', title: '原标题', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
          ],
        })
      }
      if (method === 'PATCH' && url.endsWith('/api/conversations/c1')) {
        if (failPatch) {
          return jsonResponse(null, 500)
        }
        return jsonResponse({
          id: 'c1',
          title: '新标题',
          model: 'deepseek-flash',
          system_prompt: '',
          created_at: 1,
          updated_at: 10,
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  const ok = await renameSession('c1', '新标题')
  assert.equal(ok, true)
  assert.equal(useChatStore.getState().sessions[0]?.title, '新标题')

  // Now fail PATCH and verify rollback + toast
  failPatch = true
  const renamePromise = renameSession('c1', '失败标题')
  assert.equal(useChatStore.getState().sessions[0]?.title, '失败标题') // optimistic
  const failed = await renamePromise
  assert.equal(failed, false)
  assert.equal(useChatStore.getState().sessions[0]?.title, '新标题') // rolled back
  assert.deepEqual(useToast.getState().message, { key: 'sessionRenameFailed', type: 'error' })
})

test('removeSession optimistically removes session and rolls back with error toast on DELETE failure', async () => {
  saveAuth(AUTH_A)
  let failDelete = true

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c1', title: '会话一', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
          ],
        })
      }
      if (method === 'GET' && url.endsWith('/api/conversations/c1/messages')) {
        return jsonResponse({
          conversation: { id: 'c1', title: '会话一', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
          items: [],
        })
      }
      if (method === 'DELETE' && url.endsWith('/api/conversations/c1')) {
        return failDelete ? jsonResponse(null, 500) : jsonResponse({ id: 'c1', deleted: true })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  selectSession('c1')
  await ensureSessionLoaded('c1')
  setDraftText('c1', '草稿保留')
  assert.equal(useChatStore.getState().activeId, 'c1')

  const deletePromise = removeSession('c1')
  // Optimistically removed immediately
  assert.equal(useChatStore.getState().sessions.length, 0)
  assert.equal(useChatStore.getState().activeId, null)

  const ok = await deletePromise
  assert.equal(ok, false)
  // Rolled back!
  assert.equal(useChatStore.getState().sessions.length, 1)
  assert.equal(useChatStore.getState().sessions[0]?.id, 'c1')
  assert.ok(useChatStore.getState().sessionCache['c1'])
  assert.equal(useChatStore.getState().activeId, 'c1')
  assert.equal(getDraft('c1').text, '草稿保留')
  assert.deepEqual(useToast.getState().message, { key: 'sessionDeleteFailed', type: 'error' })

  // Succeed on retry
  failDelete = false
  assert.equal(await removeSession('c1'), true)
  assert.equal(useChatStore.getState().sessions.length, 0)
  assert.equal(useChatStore.getState().activeId, null)
  assert.equal(getDraft('c1').text, '')
})

test('removeSession treats HTTP 404 as already deleted without rolling back ghost session or showing error toast', async () => {
  saveAuth(AUTH_A)

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c-ghost', title: '已在其他设备删除', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
          ],
        })
      }
      if (method === 'DELETE' && url.endsWith('/api/conversations/c-ghost')) {
        return jsonResponse(null, 404)
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  useChatStore.setState({
    activeId: 'c-ghost',
    sessionCache: {
      'c-ghost': {
        id: 'c-ghost',
        title: '已在其他设备删除',
        createdAt: 1,
        updatedAt: 10,
        messages: [],
        rootMessageId: null,
      },
    },
  })
  setDraftText('c-ghost', 'stale draft')

  const ok = await removeSession('c-ghost')
  assert.equal(ok, true)
  assert.equal(useChatStore.getState().sessions.length, 0)
  assert.deepEqual(useChatStore.getState().sessionCache, {})
  assert.equal(useChatStore.getState().activeId, null)
  assert.equal(getDraft('c-ghost').text, '')
  assert.equal(useToast.getState().message, null)
})

test('clearHistory deletes all cloud conversations and clears memory state and file blobs', async () => {
  saveAuth(AUTH_A)
  const deleted: string[] = []

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c1', title: '一', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
            { id: 'c2', title: '二', model: 'deepseek-flash', system_prompt: '', created_at: 2, updated_at: 20 },
          ],
        })
      }
      if (method === 'DELETE' && url.includes('/api/conversations/')) {
        deleted.push(url.split('/').pop() ?? '')
        return jsonResponse({ id: deleted.at(-1), deleted: true })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  await saveFiles([{ id: 'blob-1', blob: new Blob(['x']) }])
  setDraftText('c1', 'draft')
  assert.equal(getMemoryFileCount(), 1)

  await clearHistory()

  assert.deepEqual(deleted.sort(), ['c1', 'c2'])
  assert.deepEqual(useChatStore.getState().sessions, [])
  assert.deepEqual(useChatStore.getState().sessionCache, {})
  assert.equal(useChatStore.getState().activeId, null)
  assert.equal(useDrafts.getState().drafts.size, 0)
  assert.equal(getMemoryFileCount(), 0)
})

test('resetChatStore bumps historyEpoch so stale Account A fetches cannot leak into Account B', async () => {
  saveAuth(AUTH_A)
  let resolveAccountA: ((res: Response) => void) | undefined

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/api/conversations')) {
        return new Promise<Response>((resolve) => {
          resolveAccountA = resolve
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
    configurable: true,
  })

  await saveFiles([{ id: 'a-file', blob: new Blob(['secret']) }])
  useUploads.setState({ tasks: { 'a-file': { status: 'done', serverId: 'srv-a' } } })

  const initA = initChat()
  // User logs out / switches account while Account A's list request is still in-flight
  resetChatStore()

  resolveAccountA?.(
    jsonResponse({
      items: [
        { id: 'secret-a', title: 'Account A Secret', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 2 },
      ],
    })
  )
  await initA

  assert.deepEqual(useChatStore.getState().sessions, [])
  assert.equal(useChatStore.getState().ready, false)
  assert.equal(await loadFile('a-file'), undefined)
  assert.deepEqual(useUploads.getState().tasks, {})
})

test('importCloudSessions remaps archive IDs to fresh UUIDs, replaces old cloud sessions atomically, and rolls back on failure', async () => {
  saveAuth(AUTH_A)
  type ImportedBatch = {
    conversations?: {
      id: string
      title: string
      messages: { id: string; role: string; metadata?: Record<string, unknown> | null }[]
    }[]
    delete_ids?: string[]
  }
  const importedBodies: ImportedBatch[] = []
  let listCount = 0

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        listCount += 1
        if (listCount === 1) {
          return jsonResponse({
            items: [
              { id: 'old-conv-1', title: '旧会话', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
            ],
          })
        }
        const latest = importedBodies.at(-1)
        return jsonResponse({
          items: (latest?.conversations ?? []).map((c) => ({
            id: c.id,
            title: c.title,
            model: 'deepseek-flash',
            system_prompt: '',
            created_at: 1730000000000,
            updated_at: 1730000005000,
          })),
        })
      }
      if (method === 'POST' && url.endsWith('/api/conversations/import')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as ImportedBatch
        importedBodies.push(parsed)
        return jsonResponse({
          imported: parsed.conversations?.length ?? 0,
          items: (parsed.conversations ?? []).map((c) => ({
            id: c.id,
            title: c.title,
            model: 'deepseek-flash',
            system_prompt: '',
            created_at: 1730000000000,
            updated_at: 1730000005000,
          })),
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  const progressSteps: [number, number][] = []
  const count = await importCloudSessions(
    [
      {
        id: 'archive-s1',
        title: '导入会话 1',
        createdAt: 1730000000000,
        updatedAt: 1730000005000,
        rootMessageId: '1',
        messages: [
          {
            id: '1',
            role: 'user',
            content: '你好',
            files: [],
            createdAt: 1730000001000,
            parentId: null,
            selectedChildId: '2',
          },
          {
            id: '2',
            role: 'assistant',
            createdAt: 1730000002000,
            model: 'deepseek-flash',
            prefix: true,
            status: 'done',
            blocks: [{ type: 'text', text: '世界' }],
            parentId: '1',
          },
        ],
      },
    ],
    [{ id: 'img-1', blob: new Blob(['img']) }],
    (processed, total) => progressSteps.push([processed, total])
  )

  assert.equal(count, 1)
  assert.equal(importedBodies.length, 1)
  const importedBody = importedBodies[0]
  assert.deepEqual(importedBody.delete_ids, ['old-conv-1'])
  assert.equal(importedBody.conversations?.length, 1)
  const importedConv = importedBody.conversations![0]
  assert.notEqual(importedConv.id, 'archive-s1')
  assert.equal(importedConv.messages.length, 2)
  const [m1, m2] = importedConv.messages
  assert.notEqual(m1.id, '1')
  assert.notEqual(m2.id, '2')
  assert.equal(m1.metadata?.parentId, null)
  assert.equal(m1.metadata?.selectedChildId, m2.id)
  assert.equal(m2.metadata?.parentId, m1.id)
  assert.equal(useChatStore.getState().sessions.length, 1)
  assert.equal(useChatStore.getState().sessions[0].title, '导入会话 1')
  assert.ok(await loadFile('img-1'))
  assert.deepEqual(progressSteps, [
    [0, 1],
    [1, 1],
  ])
})

test('groupSessions places pinned sessions first and separates them from time groups', () => {
  const now = new Date('2026-12-10T15:00:00Z').getTime()
  const day = 86_400_000
  const sessions = [
    { id: 's-today', title: 'Today Chat', createdAt: now - 1000, updatedAt: now - 1000 },
    { id: 's-pinned-old', title: 'Pinned Old', createdAt: now - 10 * day, updatedAt: now - 10 * day },
    { id: 's-week', title: 'Week Chat', createdAt: now - 3 * day, updatedAt: now - 3 * day },
  ]
  const groups = groupSessions(sessions, now, translate, new Set(['s-pinned-old']))

  assert.equal(groups.length, 3)
  assert.equal(groups[0].key, 'pinned')
  assert.deepEqual(
    groups[0].sessions.map((item) => item.id),
    ['s-pinned-old']
  )
  assert.equal(groups[1].key, 'sessionHistoryTimelineLabelToday')
  assert.deepEqual(
    groups[1].sessions.map((item) => item.id),
    ['s-today']
  )
  assert.equal(groups[2].key, 'sessionHistoryTimelineLabel7days')
  assert.deepEqual(
    groups[2].sessions.map((item) => item.id),
    ['s-week']
  )
})

test('removeSession clears pinned ID only after deletion succeeds and clearHistory clears all pins', async () => {
  saveAuth(AUTH_A)
  let failDelete = true

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c1', title: '一', model: 'deepseek-flash', system_prompt: '', created_at: 1, updated_at: 10 },
            { id: 'c2', title: '二', model: 'deepseek-flash', system_prompt: '', created_at: 2, updated_at: 20 },
          ],
        })
      }
      if (method === 'DELETE' && url.includes('/api/conversations/')) {
        if (failDelete) {
          return jsonResponse({}, 500)
        }
        const id = url.split('/').pop() ?? ''
        return jsonResponse({ id, deleted: true })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  setPinned(['c1', 'c2'], true)

  assert.equal(await removeSession('c1'), false)
  assert.equal(isPinned('c1'), true)

  failDelete = false
  assert.equal(await removeSession('c1'), true)
  assert.equal(isPinned('c1'), false)
  assert.equal(isPinned('c2'), true)

  await clearHistory()
  assert.equal(readPinned().size, 0)
})

test('initChat hydrates is_pinned from cloud and pinSessions syncs via PATCH with per-item rollback', async () => {
  saveAuth(AUTH_A)
  const patches: { id: string; is_pinned?: boolean }[] = []
  let failId: string | null = 'c2'

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            { id: 'c1', title: '已置顶', model: 'deepseek-flash', system_prompt: '', is_pinned: true, created_at: 1, updated_at: 10 },
            { id: 'c2', title: '普通二', model: 'deepseek-flash', system_prompt: '', is_pinned: false, created_at: 2, updated_at: 20 },
            { id: 'c3', title: '普通三', model: 'deepseek-flash', system_prompt: '', is_pinned: false, created_at: 3, updated_at: 30 },
          ],
        })
      }
      if (method === 'PATCH' && url.includes('/api/conversations/')) {
        const id = url.split('/').pop() ?? ''
        const body = JSON.parse(String(init?.body ?? '{}')) as { is_pinned?: boolean }
        patches.push({ id, is_pinned: body.is_pinned })
        if (id === failId) {
          return jsonResponse({}, 500)
        }
        return jsonResponse({
          id,
          title: id,
          model: 'deepseek-flash',
          system_prompt: '',
          is_pinned: Boolean(body.is_pinned),
          created_at: 1,
          updated_at: 20,
        })
      }
      throw new Error(`Unexpected request: ${method} ${url}`)
    },
    configurable: true,
  })

  await initChat()
  const initial = new Map(useChatStore.getState().sessions.map((s) => [s.id, Boolean(s.pinned)]))
  assert.equal(initial.get('c1'), true)
  assert.equal(initial.get('c2'), false)
  assert.equal(initial.get('c3'), false)

  // Batch pin c2 and c3; c2 fails PATCH and rolls back while c3 stays pinned.
  const partialOk = await pinSessions(['c2', 'c3'], true)
  assert.equal(partialOk, false)
  const afterPartial = new Map(useChatStore.getState().sessions.map((s) => [s.id, Boolean(s.pinned)]))
  assert.equal(afterPartial.get('c2'), false)
  assert.equal(afterPartial.get('c3'), true)
  assert.deepEqual(patches, [
    { id: 'c2', is_pinned: true },
    { id: 'c3', is_pinned: true },
  ])
  assert.deepEqual(useToast.getState().message, { key: 'sessionPinFailed', type: 'error' })

  // Unpin c1 and c3 succeeds cleanly.
  failId = null
  const unpinOk = await pinSessions(['c1', 'c3'], false)
  assert.equal(unpinOk, true)
  const afterUnpin = new Map(useChatStore.getState().sessions.map((s) => [s.id, Boolean(s.pinned)]))
  assert.equal(afterUnpin.get('c1'), false)
  assert.equal(afterUnpin.get('c3'), false)
})

test('a large TXT stays one attachment and only the final digest enters the synced conversation', async () => {
  saveAuth(AUTH_A)
  const session = { id: 'long', title: 'Long', messages: [], rootMessageId: null, createdAt: 1, updatedAt: 1 }
  useChatStore.setState({ ready: true, activeId: 'long', sessionCache: { long: session } })
  const original = '中😀\n'.repeat(1024 * 1024) + '末尾'
  const files: File[] = []
  const deleted: string[] = []
  const batches: string[] = []
  const final: { headers: Headers; body: string }[] = []
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (url: string, init: RequestInit) => {
      if (init.method === 'DELETE') {
        deleted.push(url.split('/').at(-1)!)
        return Response.json({})
      }
      if (url.endsWith('/v1/files')) {
        const form = init.body as FormData
        assert.equal(form.get('purpose'), 'user_data')
        files.push(form.get('file') as File)
        return Response.json({ id: 'file-api-' + files.length })
      }
      const headers = new Headers(init.headers)
      const body = String(init.body)
      if (headers.has('X-Conversation-Id')) {
        final.push({ headers, body })
        if (final.length === 2) {
          return Response.json({ error: { message: 'file data not found for file_id file-api-' + files.length } }, { status: 400 })
        }
      } else {
        batches.push(body)
      }
      return sseResponse([
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'note-' + batches.length + '.' } } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    },
  })
  setDraftText('long', '提取重点')
  assert.equal(addDraftFiles('long', [new File([original], 'large.txt')], 'key'), null)
  const [draft] = getDraft('long').attachments
  await waitForCondition(() => useUploads.getState().tasks[draft.id]?.status !== 'uploading')
  assert.equal(files.length, 0)
  assert.equal(sendMessage('long'), true)
  await waitForCondition(() => !useChatStore.getState().streaming.long)
  assert.ok(batches.length > 1)
  assert.equal(files.length, batches.length + 1)
  assert.equal((await Promise.all(files.slice(0, -1).map((file) => file.text()))).join(''), original)
  const digest = await files.at(-1)!.text()
  for (const [index, body] of batches.entries()) {
    assert.ok(files[index].size <= 8 * 1024 * 1024)
    assert.ok(body.includes('提取重点'))
    assert.equal(body.match(/"file_id"/g)?.length, 1)
    assert.equal(JSON.parse(body).messages[0].content[0].source.file_id, 'file-api-' + (index + 1))
    assert.ok(digest.includes('note-' + (index + 1) + '.'))
  }
  assert.deepEqual(deleted, batches.map((_, index) => 'file-api-' + (index + 1)))
  assert.equal(final.length, 1)
  const attachments = JSON.parse(Buffer.from(final[0].headers.get('X-Message-Attachments')!, 'base64').toString())
  assert.equal(attachments.length, 1)
  assert.equal(attachments[0].name, 'large.txt')
  assert.equal(attachments[0].summaryBytes, files.at(-1)!.size)
  assert.equal(await (await loadFile(draft.id))!.text(), original)
  assert.equal(attachments[0].serverId, 'file-api-' + files.length)
  assert.equal(JSON.parse(final[0].body).messages[0].content[0].source.file_id, attachments[0].serverId)
  assert.equal(final[0].body.includes('note-'), false)
  setDraftText('long', '继续')
  assert.equal(sendMessage('long'), true)
  await waitForCondition(() => !useChatStore.getState().streaming.long, 5000)
  assert.equal(files.length, batches.length + 2)
  assert.equal(final.length, 3)
  assert.ok(final[1].body.includes(attachments[0].serverId))
  assert.ok(final[2].body.includes('file-api-' + files.length))
  assert.equal(await files.at(-1)!.text(), digest)
})

test('stopping a batch removes its temporary file and retries resume without accepting partial notes', async () => {
  const { summarizeText } = await import('../../textBatches.js')
  const parts = [new Blob(['one']), new Blob(['two'])]
  const uploads: string[] = []
  const deleted: string[] = []
  let calls = 0
  const controller = new AbortController()
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (url: string, init: RequestInit) => {
      if (init.method === 'DELETE') {
        deleted.push(url.split('/').at(-1)!)
        return Response.json({})
      }
      if (url.endsWith('/v1/files')) {
        uploads.push(await ((init.body as FormData).get('file') as File).text())
        return Response.json({ id: 'file-api-' + uploads.length })
      }
      calls++
      if (calls === 2) {
        controller.abort()
        throw controller.signal.reason
      }
      return sseResponse([
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'n' + calls } } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: calls === 3 ? 'max_tokens' : 'end_turn' } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
    },
  })
  const progress: number[] = []
  const run = (signal: AbortSignal) => summarizeText('key', 'deepseek-flash', parts, 'Q', signal,
    ({ current }) => progress.push(current))
  await assert.rejects(run(controller.signal), { name: 'AbortError' })
  assert.deepEqual(deleted, ['file-api-1', 'file-api-2'])
  await assert.rejects(run(new AbortController().signal),
    (error: unknown) => error instanceof ApiError && error.localMessage?.key === 'batchIncomplete')
  assert.deepEqual(uploads, ['one', 'two', 'two'])
  const { digest } = await run(new AbortController().signal)
  assert.deepEqual(progress, [1, 2, 2, 2])
  assert.deepEqual(deleted, ['file-api-1', 'file-api-2', 'file-api-3', 'file-api-4'])
  assert.deepEqual(uploads.slice(0, -1), ['one', 'two', 'two', 'two'])
  assert.match(await digest.text(), /n1[\s\S]*n4/)
  assert.ok(!uploads.at(-1)!.includes('n3'))
})
