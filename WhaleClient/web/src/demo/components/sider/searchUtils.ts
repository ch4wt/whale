import type { ConversationSearchItem } from '../../../gate/api/conversations.js'
import { getReplyText } from '../../services/chat/reply.js'
import type { Session, SessionSummary } from '../../services/chat/types.js'

export const SEARCH_DEBOUNCE_MS = 250
export const SEARCH_DEFAULT_LIMIT = 30
const SNIPPET_CONTEXT_CHARS = 20
const DAY_MS = 86_400_000
const EN_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const

export type HighlightSegment = {
  text: string
  matched: boolean
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 将文本安全切分为高亮片段，供 React 元素渲染（绝不使用 dangerouslySetInnerHTML）。 */
export const splitHighlightSegments = (text: string, query: string): HighlightSegment[] => {
  if (!text) {
    return []
  }
  const keyword = query.trim()
  if (!keyword) {
    return [{ text, matched: false }]
  }
  const regex = new RegExp(escapeRegExp(keyword), 'gi')
  const segments: HighlightSegment[] = []
  let lastIndex = 0
  for (const match of text.matchAll(regex)) {
    const index = match.index ?? 0
    if (index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, index), matched: false })
    }
    const matchedText = match[0]
    if (matchedText.length > 0) {
      segments.push({ text: matchedText, matched: true })
      lastIndex = index + matchedText.length
    }
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), matched: false })
  }
  return segments
}

/** 相对时间格式化：今天 / 昨天 / M月D日（跨年显示 YYYY年M月D日），兼容英文环境。 */
export const formatSearchRelativeTime = (
  value: string | number | Date,
  now: number = Date.now(),
  locale: 'zh-CN' | 'en-US' = 'zh-CN'
): string => {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const nowDate = new Date(now)
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
  const targetStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const dayDiff = Math.round((todayStart - targetStart) / DAY_MS)

  if (dayDiff === 0) {
    return locale === 'en-US' ? 'Today' : '今天'
  }
  if (dayDiff === 1) {
    return locale === 'en-US' ? 'Yesterday' : '昨天'
  }

  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const day = date.getDate()
  const sameYear = year === nowDate.getFullYear()

  if (locale === 'en-US') {
    const monthName = EN_MONTHS[date.getMonth()]
    return sameYear ? `${monthName} ${day}` : `${monthName} ${day}, ${year}`
  }
  return sameYear ? `${month}月${day}日` : `${year}年${month}月${day}日`
}

/** 清理常见 Markdown 标记与多余空白，保持搜索摘要整洁可读。 */
export const stripMarkdown = (input: string): string =>
  input
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, ' $1 ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/** 围绕关键词首次命中位置截取前后约 20 字符摘要，截断处自动补省略号。 */
export const extractSearchSnippet = (
  rawText: string,
  query: string,
  contextChars = SNIPPET_CONTEXT_CHARS
): string => {
  const cleaned = stripMarkdown(rawText)
  const keyword = query.trim()
  const normalizedFallback = rawText.replace(/\s+/g, ' ').trim()
  const lowerKeyword = keyword.toLowerCase()

  const source =
    cleaned && (!lowerKeyword || cleaned.toLowerCase().includes(lowerKeyword))
      ? cleaned
      : normalizedFallback
  if (!source) {
    return ''
  }

  const chars = Array.from(source)
  if (!lowerKeyword) {
    const maxLen = contextChars * 2
    return chars.length > maxLen ? `${chars.slice(0, maxLen).join('')}...` : source
  }

  const lowerSource = source.toLowerCase()
  const matchByteIndex = lowerSource.indexOf(lowerKeyword)
  if (matchByteIndex < 0) {
    const maxLen = contextChars * 2
    return chars.length > maxLen ? `${chars.slice(0, maxLen).join('')}...` : source
  }

  const matchStart = Array.from(source.slice(0, matchByteIndex)).length
  const matchLen = Array.from(keyword).length
  const start = Math.max(0, matchStart - contextChars)
  const end = Math.min(chars.length, matchStart + matchLen + contextChars)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < chars.length ? '...' : ''
  return `${prefix}${chars.slice(start, end).join('')}${suffix}`
}

/** 离线 / 未登录 / Demo 模式下的本地搜索降级实现，返回与云端一致的数据模型。 */
export const searchLocalConversations = (
  sessions: readonly SessionSummary[],
  sessionCache: Readonly<Record<string, Session>>,
  query: string,
  limit = SEARCH_DEFAULT_LIMIT
): ConversationSearchItem[] => {
  const keyword = query.trim()
  if (!keyword) {
    return []
  }
  const lowerKeyword = keyword.toLowerCase()
  const cappedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  const hits: { item: ConversationSearchItem; sortTime: number }[] = []

  for (const summary of sessions) {
    const detail = Object.hasOwn(sessionCache, summary.id) ? sessionCache[summary.id] : undefined
    const title = detail?.title ?? summary.title ?? ''
    let matchedMessageCount = 0

    if (detail) {
      for (const message of detail.messages) {
        const rawText = message.role === 'user' ? message.content : getReplyText(message)
        if (!rawText) {
          continue
        }
        const cleaned = stripMarkdown(rawText)
        if (
          !cleaned.toLowerCase().includes(lowerKeyword) &&
          !rawText.toLowerCase().includes(lowerKeyword)
        ) {
          continue
        }
        matchedMessageCount += 1
        const ts = Number.isFinite(message.createdAt) ? message.createdAt : summary.updatedAt
        hits.push({
          sortTime: ts,
          item: {
            conversation_id: summary.id,
            message_id: message.id,
            title,
            snippet: extractSearchSnippet(rawText, keyword),
            match_type: 'message',
            updated_at: new Date(ts).toISOString(),
          },
        })
      }
    }

    if (matchedMessageCount === 0 && title.toLowerCase().includes(lowerKeyword)) {
      const ts = Number.isFinite(summary.updatedAt) ? summary.updatedAt : Date.now()
      hits.push({
        sortTime: ts,
        item: {
          conversation_id: summary.id,
          message_id: null,
          title,
          snippet: extractSearchSnippet(title, keyword),
          match_type: 'title',
          updated_at: new Date(ts).toISOString(),
        },
      })
    }
  }

  hits.sort((a, b) => b.sortTime - a.sortTime)
  return hits.slice(0, cappedLimit).map((entry) => entry.item)
}

export type SearchKeyboardEventLike = {
  key: string
  isComposing?: boolean
  keyCode?: number
}

export type SearchKeyAction =
  | { type: 'none' }
  | { type: 'close' }
  | { type: 'move'; index: number }
  | { type: 'select'; index: number }

/** 统一键盘导航决策（内含中文 IME 合成态保护）。 */
export const resolveSearchKeyAction = (
  event: SearchKeyboardEventLike,
  state: { composing: boolean; resultCount: number; activeIndex: number }
): SearchKeyAction => {
  if (state.composing || event.isComposing || event.keyCode === 229) {
    return { type: 'none' }
  }
  if (event.key === 'Escape') {
    return { type: 'close' }
  }
  if (event.key === 'ArrowDown') {
    if (state.resultCount <= 0) {
      return { type: 'none' }
    }
    const next = state.activeIndex < 0 ? 0 : (state.activeIndex + 1) % state.resultCount
    return { type: 'move', index: next }
  }
  if (event.key === 'ArrowUp') {
    if (state.resultCount <= 0) {
      return { type: 'none' }
    }
    const next =
      state.activeIndex <= 0 ? state.resultCount - 1 : (state.activeIndex - 1) % state.resultCount
    return { type: 'move', index: next }
  }
  if (event.key === 'Enter') {
    if (state.activeIndex >= 0 && state.activeIndex < state.resultCount) {
      return { type: 'select', index: state.activeIndex }
    }
    return { type: 'none' }
  }
  return { type: 'none' }
}

export type SearchControllerState = {
  results: ConversationSearchItem[]
  appliedQuery: string
  loading: boolean
  error: boolean
  activeIndex: number
  composing: boolean
}

export type SearchViewState = 'hint' | 'loading' | 'error' | 'empty' | 'results'

/** 决定结果区展示态：IME 首次合成期或尚未完成检索时展示提示态，避免误闪「没有匹配的对话」。 */
export const resolveSearchViewState = (
  trimmedQuery: string,
  state: SearchControllerState
): SearchViewState => {
  if (!trimmedQuery) {
    return 'hint'
  }
  if (state.loading) {
    return 'loading'
  }
  if (state.error) {
    return 'error'
  }
  if (state.results.length > 0) {
    return 'results'
  }
  if (state.composing || !state.appliedQuery) {
    return 'hint'
  }
  return 'empty'
}

export type ConversationSearchFetcher = (
  query: string,
  signal: AbortSignal
) => Promise<ConversationSearchItem[]>

/**
 * 历史搜索控制器：封装 250ms 防抖、IME 合成期延迟触发、AbortController 取消与单调序号防竞态。
 */
export const createConversationSearchController = (options: {
  fetcher: ConversationSearchFetcher
  onStateChange: (state: SearchControllerState) => void
  debounceMs?: number
}) => {
  const debounceMs = options.debounceMs ?? SEARCH_DEBOUNCE_MS
  let composing = false
  let requestSeq = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let activeAbort: AbortController | null = null
  let disposed = false
  let state: SearchControllerState = {
    results: [],
    appliedQuery: '',
    loading: false,
    error: false,
    activeIndex: -1,
    composing: false,
  }

  const emit = (patch: Partial<SearchControllerState>) => {
    if (disposed) {
      return
    }
    state = { ...state, ...patch }
    options.onStateChange(state)
  }

  const cancelPending = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (activeAbort) {
      activeAbort.abort()
      activeAbort = null
    }
  }

  const schedule = (rawQuery: string) => {
    if (disposed) {
      return
    }
    cancelPending()
    requestSeq += 1
    const trimmed = rawQuery.trim()
    if (!trimmed) {
      emit({
        results: [],
        appliedQuery: '',
        loading: false,
        error: false,
        activeIndex: -1,
        composing,
      })
      return
    }
    const seq = requestSeq
    emit({ loading: true, error: false, composing })
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (disposed || seq !== requestSeq) {
        return
      }
      const controller = new AbortController()
      activeAbort = controller
      void Promise.resolve()
        .then(() => options.fetcher(trimmed, controller.signal))
        .then(
          (items) => {
            if (disposed || seq !== requestSeq || controller.signal.aborted) {
              return
            }
            if (activeAbort === controller) {
              activeAbort = null
            }
            emit({
              results: items,
              appliedQuery: trimmed,
              loading: false,
              error: false,
              activeIndex: items.length > 0 ? 0 : -1,
            })
          },
          () => {
            if (disposed || seq !== requestSeq || controller.signal.aborted) {
              return
            }
            if (activeAbort === controller) {
              activeAbort = null
            }
            emit({
              results: [],
              appliedQuery: trimmed,
              loading: false,
              error: true,
              activeIndex: -1,
            })
          }
        )
    }, debounceMs)
  }

  return {
    isComposing: () => composing,
    getState: () => state,
    onCompositionStart: () => {
      composing = true
      emit({ composing: true })
    },
    onCompositionEnd: (value: string) => {
      composing = false
      schedule(value)
    },
    onInputChange: (value: string, nativeComposing = false) => {
      if (composing || nativeComposing) {
        return
      }
      schedule(value)
    },
    setActiveIndex: (index: number) => {
      if (index !== state.activeIndex) {
        emit({ activeIndex: index })
      }
    },
    clear: () => {
      composing = false
      schedule('')
    },
    dispose: () => {
      disposed = true
      requestSeq += 1
      cancelPending()
    },
  }
}
