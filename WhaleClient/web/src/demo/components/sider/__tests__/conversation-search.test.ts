import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { saveAuth, type StoredAuth } from '../../../../gate/api/auth.js'
import { searchConversations, type ConversationSearchItem } from '../../../../gate/api/conversations.js'
import { en } from '../../../i18n/en.js'
import { zh } from '../../../i18n/zh.js'
import { getVisibleMessages, revealMessageInBranch } from '../../../services/chat/branches.js'
import {
  clearPendingMessageJump,
  consumeMessageJump,
  useMessageJump,
} from '../../../services/chat/messageJumpState.js'
import type { Session, SessionSummary } from '../../../services/chat/types.js'
import {
  createConversationSearchController,
  extractSearchSnippet,
  formatSearchRelativeTime,
  resolveSearchKeyAction,
  resolveSearchViewState,
  searchLocalConversations,
  splitHighlightSegments,
  stripMarkdown,
} from '../searchUtils.js'

;(globalThis as { __API_ORIGIN__?: string }).__API_ORIGIN__ ??= 'https://api.example.com'

const { initChat, newChat, openSessionFromSearch, resetChatStore, selectSession, useChatStore } =
  await import('../../../services/chat/store.js')

const siderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const messagesDir = path.resolve(siderDir, '../messages')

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

const AUTH_USER: StoredAuth = {
  server: 'https://api.example.com',
  token: 'pat-search-user',
  expiresAt: 9999999999,
  user: { id: 7, username: 'tester' },
}

const jsonResponse = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify({ success: status < 400, message: status >= 400 ? 'err' : '', data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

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
  clearPendingMessageJump()
  resetChatStore()
})

afterEach(() => {
  clearPendingMessageJump()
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

test('splitHighlightSegments safely highlights case-insensitive matches and regex special characters', () => {
  assert.deepEqual(splitHighlightSegments('配置系统置顶设置', '置'), [
    { text: '配', matched: false },
    { text: '置', matched: true },
    { text: '系统', matched: false },
    { text: '置', matched: true },
    { text: '顶设', matched: false },
    { text: '置', matched: true },
  ])

  assert.deepEqual(splitHighlightSegments('Use DeepSeek and deepseek API', 'DEEPSEEK'), [
    { text: 'Use ', matched: false },
    { text: 'DeepSeek', matched: true },
    { text: ' and ', matched: false },
    { text: 'deepseek', matched: true },
    { text: ' API', matched: false },
  ])

  // Regex metacharacters [, \, %, (, *, ?, $ must match literally without throwing
  assert.deepEqual(splitHighlightSegments('pattern [a\\b]% end', '[a\\b]%'), [
    { text: 'pattern ', matched: false },
    { text: '[a\\b]%', matched: true },
    { text: ' end', matched: false },
  ])

  assert.deepEqual(splitHighlightSegments('keep plain', '   '), [
    { text: 'keep plain', matched: false },
  ])
  assert.deepEqual(splitHighlightSegments('', 'abc'), [])
})

test('formatSearchRelativeTime formats today, yesterday, M月D日, cross-year, and English locales', () => {
  const now = new Date(2026, 11, 12, 15, 30, 0).getTime() // 2026-12-12 15:30 local
  const today = new Date(2026, 11, 12, 8, 5, 0)
  const yesterday = new Date(2026, 11, 11, 23, 59, 0)
  const sameYearEarlier = new Date(2026, 4, 3, 12, 0, 0) // 2026-05-03
  const prevYear = new Date(2025, 2, 9, 10, 0, 0) // 2025-03-09

  assert.equal(formatSearchRelativeTime(today, now, 'zh-CN'), '今天')
  assert.equal(formatSearchRelativeTime(yesterday, now, 'zh-CN'), '昨天')
  assert.equal(formatSearchRelativeTime(sameYearEarlier, now, 'zh-CN'), '5月3日')
  assert.equal(formatSearchRelativeTime(prevYear, now, 'zh-CN'), '2025年3月9日')

  assert.equal(formatSearchRelativeTime(today, now, 'en-US'), 'Today')
  assert.equal(formatSearchRelativeTime(yesterday, now, 'en-US'), 'Yesterday')
  assert.equal(formatSearchRelativeTime(sameYearEarlier, now, 'en-US'), 'May 3')
  assert.equal(formatSearchRelativeTime(prevYear, now, 'en-US'), 'Mar 9, 2025')

  // Year boundary: Jan 1 -> Dec 31 of previous year is still "昨天"
  const newYearsDay = new Date(2026, 0, 1, 9, 0, 0).getTime()
  const newYearsEve = new Date(2025, 11, 31, 22, 0, 0)
  assert.equal(formatSearchRelativeTime(newYearsEve, newYearsDay, 'zh-CN'), '昨天')
  assert.equal(formatSearchRelativeTime('invalid-date', now, 'zh-CN'), '')
})

test('stripMarkdown, extractSearchSnippet, and searchLocalConversations support single-char Chinese, multi-hit messages, and title-only fallback', () => {
  const cleaned = stripMarkdown('## 标题\n请检查 **配置** 和 [文档](https://example.com) 中的 `参数`')
  assert.equal(cleaned, '标题 请检查 配置 和 文档 中的 参数')

  const longText = `${'前'.repeat(30)}置顶配置说明${'后'.repeat(30)}`
  const snippet = extractSearchSnippet(longText, '置')
  assert.ok(snippet.startsWith('...'))
  assert.ok(snippet.endsWith('...'))
  assert.ok(snippet.includes('置'))

  const sessions: SessionSummary[] = [
    { id: 's1', title: '普通会话', createdAt: 1000, updatedAt: 5000 },
    { id: 's2', title: '置顶标题命中', createdAt: 1000, updatedAt: 4000 },
  ]
  const cache: Record<string, Session> = {
    s1: {
      id: 's1',
      title: '普通会话',
      createdAt: 1000,
      updatedAt: 5000,
      messages: [
        { id: 'm1', role: 'user', content: '第一条配置消息', files: [], createdAt: 2000 },
        {
          id: 'm2',
          role: 'assistant',
          createdAt: 6000,
          model: 'deepseek-flash',
          prefix: true,
          status: 'done',
          blocks: [{ type: 'text', text: '**第二条**设置回复' }],
        },
      ],
    },
    s2: {
      id: 's2',
      title: '置顶标题命中',
      createdAt: 1000,
      updatedAt: 4000,
      messages: [{ id: 'm3', role: 'user', content: '这里不含关键词', files: [], createdAt: 3000 }],
    },
  }

  const hits = searchLocalConversations(sessions, cache, '置', 10)
  assert.equal(hits.length, 3)
  assert.deepEqual(
    hits.map((h) => ({ conv: h.conversation_id, msg: h.message_id, type: h.match_type })),
    [
      { conv: 's1', msg: 'm2', type: 'message' },
      { conv: 's2', msg: null, type: 'title' },
      { conv: 's1', msg: 'm1', type: 'message' },
    ]
  )
  assert.equal(hits[0].snippet, '第二条设置回复')
  assert.equal(hits[1].snippet, '置顶标题命中')

  // Respects limit
  assert.equal(searchLocalConversations(sessions, cache, '置', 2).length, 2)
})

test('searchConversations calls GET /api/conversations/search with q, limit, bearer, and skips offline/demo', async () => {
  const requests: { url: string; auth: string | null; hasSignal: boolean }[] = []
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      requests.push({
        url: String(input),
        auth: headers.get('Authorization'),
        hasSignal: Boolean(init?.signal),
      })
      return jsonResponse({
        items: [
          {
            conversation_id: 'c-1',
            message_id: 'm-1',
            title: '配置说明',
            snippet: '...置顶...',
            match_type: 'message',
            updated_at: '2026-12-12T00:00:00.000Z',
          },
        ],
      })
    },
    configurable: true,
  })

  // Unauthenticated skips fetch
  assert.deepEqual(await searchConversations('置'), [])
  assert.equal(requests.length, 0)

  // Logged-in calls cloud search endpoint
  saveAuth(AUTH_USER)
  const controller = new AbortController()
  const items = await searchConversations('  置  ', { limit: 30, signal: controller.signal })
  assert.equal(requests.length, 1)
  assert.equal(
    requests[0].url,
    'https://api.example.com/api/conversations/search?q=%E7%BD%AE&limit=30'
  )
  assert.equal(requests[0].auth, 'Bearer pat-search-user')
  assert.equal(requests[0].hasSignal, true)
  assert.equal(items.length, 1)
  assert.equal(items[0].conversation_id, 'c-1')
  assert.equal(items[0].message_id, 'm-1')

  // Empty/whitespace query skips fetch
  assert.deepEqual(await searchConversations('   '), [])
  assert.equal(requests.length, 1)
})

test('createConversationSearchController enforces debounce, IME composition guard, AbortController, and race-condition safety', async () => {
  const snapshots: { appliedQuery: string; loading: boolean; ids: string[]; error: boolean }[] = []
  const fetchedQueries: { query: string; signal: AbortSignal }[] = []
  const resolvers = new Map<string, (items: ConversationSearchItem[]) => void>()

  const ctrl = createConversationSearchController({
    debounceMs: 30,
    fetcher: (query, signal) => {
      fetchedQueries.push({ query, signal })
      return new Promise<ConversationSearchItem[]>((resolve) => {
        resolvers.set(query, resolve)
      })
    },
    onStateChange: (state) => {
      snapshots.push({
        appliedQuery: state.appliedQuery,
        loading: state.loading,
        ids: state.results.map((item) => item.message_id ?? item.conversation_id),
        error: state.error,
      })
    },
  })

  // 1. IME composition must NOT trigger search until compositionend and must NOT flash empty state
  ctrl.onCompositionStart()
  ctrl.onInputChange('z', true)
  ctrl.onInputChange('zh', true)
  assert.equal(ctrl.getState().composing, true)
  assert.equal(resolveSearchViewState('zh', ctrl.getState()), 'hint')
  await delay(50)
  assert.equal(fetchedQueries.length, 0)

  // 2. compositionend schedules debounced search and transitions to loading
  ctrl.onCompositionEnd('置')
  assert.equal(ctrl.getState().composing, false)
  assert.equal(resolveSearchViewState('置', ctrl.getState()), 'loading')
  await delay(50)
  assert.equal(fetchedQueries.length, 1)
  assert.equal(fetchedQueries[0].query, '置')
  assert.equal(fetchedQueries[0].signal.aborted, false)

  // Empty state appears only after a real search completes with zero results
  assert.equal(
    resolveSearchViewState('不存在', {
      results: [],
      appliedQuery: '不存在',
      loading: false,
      error: false,
      activeIndex: -1,
      composing: false,
    }),
    'empty'
  )

  // 3. Typing a newer query aborts the previous in-flight request
  ctrl.onInputChange('配置')
  await delay(50)
  assert.equal(fetchedQueries.length, 2)
  assert.equal(fetchedQueries[0].signal.aborted, true)
  assert.equal(fetchedQueries[1].query, '配置')

  // 4. Out-of-order response: newer resolves first, then stale older resolves — stale MUST be ignored
  resolvers.get('配置')?.([
    {
      conversation_id: 'c-new',
      message_id: 'm-new',
      title: '新结果',
      snippet: '配置',
      match_type: 'message',
      updated_at: '2026-12-12T00:00:00.000Z',
    },
  ])
  await delay(10)
  assert.deepEqual(ctrl.getState().results.map((r) => r.message_id), ['m-new'])
  assert.equal(ctrl.getState().activeIndex, 0)

  resolvers.get('置')?.([
    {
      conversation_id: 'c-old',
      message_id: 'm-old',
      title: '旧结果',
      snippet: '置',
      match_type: 'message',
      updated_at: '2026-12-12T00:00:00.000Z',
    },
  ])
  await delay(10)
  assert.deepEqual(ctrl.getState().results.map((r) => r.message_id), ['m-new'])
  assert.equal(ctrl.getState().appliedQuery, '配置')

  ctrl.clear()
  assert.deepEqual(ctrl.getState().results, [])
  assert.equal(ctrl.getState().loading, false)
  assert.equal(ctrl.getState().activeIndex, -1)
  assert.ok(snapshots.length > 0)
  ctrl.dispose()
})

test('resolveSearchKeyAction supports ArrowUp/ArrowDown/Enter/Esc and blocks actions during IME composition', () => {
  // Blocked during composition or keyCode 229
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'Enter' }, { composing: true, resultCount: 3, activeIndex: 0 }),
    { type: 'none' }
  )
  assert.deepEqual(
    resolveSearchKeyAction(
      { key: 'Enter', isComposing: true },
      { composing: false, resultCount: 3, activeIndex: 0 }
    ),
    { type: 'none' }
  )
  assert.deepEqual(
    resolveSearchKeyAction(
      { key: 'Enter', keyCode: 229 },
      { composing: false, resultCount: 3, activeIndex: 0 }
    ),
    { type: 'none' }
  )

  // Normal navigation and wrap-around
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'ArrowDown' }, { composing: false, resultCount: 3, activeIndex: 0 }),
    { type: 'move', index: 1 }
  )
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'ArrowDown' }, { composing: false, resultCount: 3, activeIndex: 2 }),
    { type: 'move', index: 0 }
  )
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'ArrowUp' }, { composing: false, resultCount: 3, activeIndex: 0 }),
    { type: 'move', index: 2 }
  )
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'Enter' }, { composing: false, resultCount: 3, activeIndex: 1 }),
    { type: 'select', index: 1 }
  )
  assert.deepEqual(
    resolveSearchKeyAction({ key: 'Escape' }, { composing: false, resultCount: 3, activeIndex: 1 }),
    { type: 'close' }
  )
})

test('openSessionFromSearch lazy-loads unopened cloud conversations, reveals non-active branches, and manages pending message jumps', async () => {
  saveAuth(AUTH_USER)

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/api/conversations')) {
        return jsonResponse({
          items: [
            {
              id: 'conv-recent',
              title: '最近会话',
              model: 'deepseek-flash',
              system_prompt: '',
              created_at: 1000,
              updated_at: 2000,
            },
          ],
        })
      }
      if (url.endsWith('/api/conversations/conv-archived/messages')) {
        return jsonResponse({
          conversation: {
            id: 'conv-archived',
            title: '历史未打开会话',
            model: 'deepseek-flash',
            system_prompt: '',
            created_at: 500,
            updated_at: 900,
          },
          items: [
            {
              id: 'u1',
              conversation_id: 'conv-archived',
              role: 'user',
              content: '请问如何配置？',
              metadata: { parentId: null },
              created_at: 500,
            },
            {
              id: 'a1-old-branch',
              conversation_id: 'conv-archived',
              role: 'assistant',
              content: '旧分支包含置顶参数',
              metadata: { parentId: 'u1', status: 'done' },
              created_at: 600,
            },
            {
              id: 'a2-latest-branch',
              conversation_id: 'conv-archived',
              role: 'assistant',
              content: '最新分支回答',
              metadata: { parentId: 'u1', status: 'done' },
              created_at: 700,
            },
          ],
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    },
    configurable: true,
  })

  await initChat()
  assert.equal(useChatStore.getState().sessions.length, 1)

  // Jump to an archived cloud conversation NOT in initial sidebar list, targeting an older branch message
  const loadPromise = openSessionFromSearch('conv-archived', 'a1-old-branch')
  assert.equal(useChatStore.getState().activeId, 'conv-archived')
  assert.equal(useMessageJump.getState().target?.conversationId, 'conv-archived')
  assert.equal(useMessageJump.getState().target?.messageId, 'a1-old-branch')

  await loadPromise

  const loaded = useChatStore.getState().sessionCache['conv-archived']
  assert.ok(loaded)
  assert.ok(useChatStore.getState().sessions.some((s) => s.id === 'conv-archived'))
  assert.deepEqual(
    getVisibleMessages(loaded).map((m) => m.id),
    ['u1', 'a1-old-branch']
  )

  // Consuming the jump clears it
  const token = useMessageJump.getState().target!.token
  consumeMessageJump(token)
  assert.equal(useMessageJump.getState().target, null)

  // Switching away cancels any pending jump
  void openSessionFromSearch('conv-archived', 'u1')
  assert.equal(useMessageJump.getState().target?.messageId, 'u1')
  selectSession('conv-recent')
  assert.equal(useMessageJump.getState().target, null)

  // Title-only match clears pending jump
  void openSessionFromSearch('conv-archived', 'u1')
  assert.ok(useMessageJump.getState().target)
  await openSessionFromSearch('conv-archived', null)
  assert.equal(useMessageJump.getState().target, null)

  // New chat clears pending jump
  void openSessionFromSearch('conv-archived', 'u1')
  newChat()
  assert.equal(useMessageJump.getState().target, null)

  // Direct unit check on revealMessageInBranch when message is already visible (no-op reference stability)
  const unchanged = revealMessageInBranch(loaded, 'a1-old-branch')
  assert.equal(unchanged, loaded)
})

test('SearchDialog and message components satisfy DeepSeek white card styling, XSS safety, and jump-highlight contracts', () => {
  const searchTsx = readFileSync(path.join(siderDir, 'SearchDialog.tsx'), 'utf8')
  const searchCss = readFileSync(path.join(siderDir, 'SearchDialog.module.css'), 'utf8')
  const userMsgTsx = readFileSync(path.join(messagesDir, 'UserMessage.tsx'), 'utf8')
  const userMsgCss = readFileSync(path.join(messagesDir, 'UserMessage.module.css'), 'utf8')
  const assistantMsgTsx = readFileSync(path.join(messagesDir, 'AssistantMessage.tsx'), 'utf8')
  const assistantMsgCss = readFileSync(path.join(messagesDir, 'AssistantMessage.module.css'), 'utf8')

  // XSS safety: never use dangerouslySetInnerHTML
  assert.equal(searchTsx.includes('dangerouslySetInnerHTML'), false)
  assert.ok(searchTsx.includes('onCompositionStart'))
  assert.ok(searchTsx.includes('onCompositionEnd'))
  assert.ok(searchTsx.includes('searchConversations'))

  // DeepSeek official bright-white card CSS tokens
  assert.match(searchCss, /background\s*:\s*#ffffff/i)
  assert.match(searchCss, /border-radius\s*:\s*16px/)
  assert.match(searchCss, /width\s*:\s*min\(640px,\s*92vw\)/)
  assert.match(searchCss, /max-height\s*:\s*70vh/)
  assert.match(searchCss, /box-shadow\s*:\s*0 12px 32px rgba\(0,\s*0,\s*0,\s*0\.12\)/)
  assert.match(searchCss, /background\s*:\s*rgba\(0,\s*0,\s*0,\s*0\.25\)/)
  assert.match(searchCss, /backdrop-filter\s*:\s*blur\(/)
  assert.match(searchCss, /border-bottom\s*:\s*1px solid #f0f0f0/i)
  assert.match(searchCss, /background\s*:\s*#f3f4f6/i)

  // Message jump anchors & ~1.5s highlight animation
  assert.ok(userMsgTsx.includes('data-message-id={message.id}'))
  assert.ok(assistantMsgTsx.includes('data-message-id={message.id}'))
  assert.match(userMsgCss, /1\.5s/)
  assert.match(assistantMsgCss, /1\.5s/)

  // i18n parity
  assert.equal(zh.searchConversationsEmpty, '没有匹配的对话')
  assert.ok(en.searchConversationsEmpty.length > 0)
})
