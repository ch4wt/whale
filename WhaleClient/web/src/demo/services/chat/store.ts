import { create } from 'zustand'
import { ApiError as GateApiError } from '../../../gate/api/http.js'
import {
  canSyncConversations,
  createConversation,
  deleteConversation,
  getConversationMessages,
  importConversationsBatch,
  listConversations,
  updateConversation,
  updateConversationMessageAttachments,
  type ConversationDTO,
  type ImportConversationPayload,
  type ImportMessagePayload,
  type MessageDTO,
} from '../../../gate/api/conversations.js'
import { clearPinned, setPinned } from '../../../gate/pins.js'
import { showToast } from '../../components/base/toastState.js'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { isUploadImageOversized } from '../../utils/resizeUploadImage.js'
import {
  ApiError,
  hasOversizedAttachmentsHeader,
  streamMessage,
  type StreamSyncContext,
} from '../api/client.js'
import type {
  ChatModel,
  CreateMessageRequest,
  MessageUsage,
  StopDetails,
  StopReason,
} from '../api/types.js'
import {
  extractFileIds,
  getFileErrorCode,
  isExtendedInputLimit,
  isRetryableApiError,
} from '../api/errors.js'
import {
  cancelUpload,
  describeUploadError,
  isServerIdResized,
  markServerIdResized,
  resetUploads,
  setUploadTask,
  uploadAttachment,
  useUploads,
  validateImageBudget,
} from '../attachments.js'
import { summarizeText, needsTextBatches, validateDocumentBudget } from '../textBatches.js'
import { useSettings } from '../settings.js'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  revealMessageInBranch,
  selectVersion,
} from './branches.js'
import * as db from './db.js'
import { clearPendingMessageJump, requestMessageJump } from './messageJumpState.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
  useDrafts,
  type DraftAttachment,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  getReplyText,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type ReplyBlock,
  type ReplyStatus,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** deepseek-flash 同时支持深度思考与图片输入 */
const MODEL: ChatModel = 'deepseek-flash'
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 正常请求使用增强审核，长输入回退到标准模式时使用上游默认审核。 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

const CHAT_MODELS = new Set<ChatModel>(['deepseek-flash', 'deepseek-v4-pro'])
const STOP_REASONS = new Set<StopReason>(['end_turn', 'max_tokens', 'tool_use', 'refusal'])
const REPLY_BLOCK_TYPES = new Set<ReplyBlock['type']>([
  'text',
  'thinking',
  'server_tool_use',
  'web_search_tool_result',
  'web_fetch_tool_result',
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNotFoundError = (error: unknown): boolean =>
  error instanceof GateApiError && error.status === 404

const isChatModel = (value: unknown): value is ChatModel =>
  typeof value === 'string' && CHAT_MODELS.has(value as ChatModel)

const isStopReason = (value: unknown): value is StopReason =>
  typeof value === 'string' && STOP_REASONS.has(value as StopReason)

const isReplyBlock = (value: unknown): value is ReplyBlock =>
  isRecord(value) && typeof value.type === 'string' && REPLY_BLOCK_TYPES.has(value.type as ReplyBlock['type'])

const sanitizeAttachments = (raw: unknown): FileAttachment[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const result: FileAttachment[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
      continue
    }
    result.push({
      id: item.id,
      serverId: typeof item.serverId === 'string' && item.serverId ? item.serverId : null,
      name: item.name,
      size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
      ...(typeof item.summaryBytes === 'number' && Number.isSafeInteger(item.summaryBytes) &&
        item.summaryBytes > 0 && { summaryBytes: item.summaryBytes }),
      isImage: Boolean(item.isImage),
      mimeType: typeof item.mimeType === 'string' ? item.mimeType : '',
    })
  }
  return result
}

const mapCloudReplyStatus = (raw: unknown): ReplyStatus => {
  if (raw === 'done' || raw === 'stopped' || raw === 'error') {
    return raw
  }
  if (raw === 'interrupted' || raw === 'pending' || raw === 'streaming') {
    return 'stopped'
  }
  return 'done'
}

const toSummaryFromDTO = (dto: ConversationDTO): SessionSummary => ({
  id: dto.id,
  title: dto.title ?? '',
  createdAt: dto.created_at,
  updatedAt: dto.updated_at,
  ...(dto.is_pinned ? { pinned: true } : {}),
})

/** 将后端返回的 ConversationDTO 与 MessageDTO[] 还原为前端 Session（含分支关系、思考/搜索块、附件元数据）。 */
export const hydrateSessionFromCloud = (
  conversation: ConversationDTO,
  items: MessageDTO[]
): Session => {
  const mapped: {
    message: Message
    hasExplicitParent: boolean
    explicitParentId: string | null | undefined
    explicitSelectedChildId: string | undefined
  }[] = []

  for (const dto of items) {
    if (dto.role !== 'user' && dto.role !== 'assistant') {
      continue
    }
    const meta = isRecord(dto.metadata) ? dto.metadata : {}
    const hasExplicitParent =
      Object.hasOwn(meta, 'parentId') && (typeof meta.parentId === 'string' || meta.parentId === null)
    const explicitParentId = hasExplicitParent ? (meta.parentId as string | null) : undefined
    const explicitSelectedChildId =
      typeof meta.selectedChildId === 'string' && meta.selectedChildId
        ? meta.selectedChildId
        : undefined

    if (dto.role === 'user') {
      const userMessage: UserMessage = {
        id: dto.id,
        role: 'user',
        content: typeof dto.content === 'string' ? dto.content : '',
        files: sanitizeAttachments(dto.attachments),
        createdAt: dto.created_at,
      }
      mapped.push({
        message: userMessage,
        hasExplicitParent,
        explicitParentId,
        explicitSelectedChildId,
      })
      continue
    }

    const rawBlocks = Array.isArray(meta.blocks) ? meta.blocks.filter(isReplyBlock) : []
    const blocks: ReplyBlock[] =
      rawBlocks.length > 0
        ? rawBlocks
        : dto.content
          ? [{ type: 'text', text: dto.content }]
          : []
    const status = mapCloudReplyStatus(meta.status)
    const rawStopReason = meta.stopReason ?? meta.stop_reason
    const rawStopDetails = meta.stopDetails ?? meta.stop_details
    const rawError = meta.error
    let error: AssistantMessage['error']
    if (status === 'error') {
      if (isRecord(rawError) && typeof rawError.message === 'string') {
        const kind =
          rawError.kind === 'http' ||
          rawError.kind === 'stream' ||
          rawError.kind === 'network' ||
          rawError.kind === 'interrupted' ||
          rawError.kind === 'protocol' ||
          rawError.kind === 'upload'
            ? rawError.kind
            : 'stream'
        error = {
          kind,
          message: rawError.message,
          ...(typeof rawError.status === 'number' ? { status: rawError.status } : {}),
        }
      } else if (typeof rawError === 'string' && rawError) {
        error = { kind: 'stream', message: rawError }
      }
    }

    const assistantMessage: AssistantMessage = {
      id: dto.id,
      role: 'assistant',
      createdAt: dto.created_at,
      model: isChatModel(meta.model)
        ? meta.model
        : isChatModel(conversation.model)
          ? conversation.model
          : null,
      ...(typeof meta.thinking === 'boolean' ? { thinking: meta.thinking } : {}),
      ...(typeof meta.search === 'boolean' ? { search: meta.search } : {}),
      ...(typeof meta.latestReminder === 'string' ? { latestReminder: meta.latestReminder } : {}),
      prefix: typeof meta.prefix === 'boolean' ? meta.prefix : true,
      status,
      blocks,
      ...(isStopReason(rawStopReason) ? { stopReason: rawStopReason } : {}),
      ...(isRecord(rawStopDetails) && rawStopDetails.type === 'refusal'
        ? { stopDetails: rawStopDetails as StopDetails }
        : {}),
      ...(isRecord(meta.usage) ? { usage: meta.usage as MessageUsage } : {}),
      ...(error ? { error } : {}),
    }
    mapped.push({
      message: assistantMessage,
      hasExplicitParent,
      explicitParentId,
      explicitSelectedChildId,
    })
  }

  const base = toSummaryFromDTO(conversation)
  if (mapped.length === 0) {
    return { ...base, messages: [], rootMessageId: null }
  }

  const anyExplicitParent = mapped.some((entry) => entry.hasExplicitParent)
  if (!anyExplicitParent) {
    return normalizeSession({
      ...base,
      messages: mapped.map((entry) => entry.message),
    })
  }

  const idSet = new Set(mapped.map((entry) => entry.message.id))
  const parentById = new Map<string, string | null>()
  for (let i = 0; i < mapped.length; i += 1) {
    const entry = mapped[i]
    let parentId: string | null
    if (entry.hasExplicitParent) {
      parentId =
        entry.explicitParentId !== null &&
        entry.explicitParentId !== undefined &&
        idSet.has(entry.explicitParentId)
          ? entry.explicitParentId
          : entry.explicitParentId === null
            ? null
            : (mapped[i - 1]?.message.id ?? null)
    } else {
      parentId = entry.message.role === 'user' ? null : (mapped[i - 1]?.message.id ?? null)
    }
    parentById.set(entry.message.id, parentId)
  }

  const latestChildByParent = new Map<string, string>()
  let rootMessageId: string | null = null
  for (const entry of mapped) {
    const parentId = parentById.get(entry.message.id) ?? null
    if (parentId === null) {
      rootMessageId = entry.message.id
    } else {
      latestChildByParent.set(parentId, entry.message.id)
    }
  }
  if (!rootMessageId) {
    rootMessageId = mapped[0].message.id
  }

  const messages: Message[] = mapped.map((entry) => {
    const parentId = parentById.get(entry.message.id) ?? null
    const explicitChild =
      entry.explicitSelectedChildId &&
      parentById.get(entry.explicitSelectedChildId) === entry.message.id
        ? entry.explicitSelectedChildId
        : undefined
    const selectedChildId = explicitChild ?? latestChildByParent.get(entry.message.id)
    return {
      ...entry.message,
      parentId,
      ...(selectedChildId ? { selectedChildId } : {}),
    }
  })

  return {
    ...base,
    messages,
    rootMessageId,
  }
}

/** 扩展模式下开启阅读链接，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()
const manuallyRenamed = new Set<string>()
const renameSeq = new Map<string, number>()
const pinSeq = new Map<string, number>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 全部删除等批量操作期间锁定交互，避免并发写入。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title &&
  a.createdAt === b.createdAt &&
  a.updatedAt === b.updatedAt &&
  Boolean(a.pinned) === Boolean(b.pinned)

const sessionAccess = new Map<string, number>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const applySessionTitle = (id: string, title: string) =>
  set((state) => {
    const cached = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    const nextCache = cached
      ? { ...state.sessionCache, [id]: { ...cached, title } }
      : state.sessionCache
    const nextSessions = state.sessions.map((summary) =>
      summary.id === id ? { ...summary, title } : summary
    )
    return { sessionCache: nextCache, sessions: nextSessions }
  })

const applySessionsPinned = (entries: { id: string; pinned: boolean }[]) => {
  if (entries.length === 0) return
  const pinnedMap = new Map(entries.map((entry) => [entry.id, entry.pinned]))
  set((state) => {
    let cacheChanged = false
    const nextCache = { ...state.sessionCache }
    for (const [id, pinned] of pinnedMap) {
      const cached = Object.hasOwn(nextCache, id) ? nextCache[id] : undefined
      if (cached && Boolean(cached.pinned) !== pinned) {
        nextCache[id] = { ...cached, pinned }
        cacheChanged = true
      }
    }
    const nextSessions = state.sessions.map((summary) => {
      const pinned = pinnedMap.get(summary.id)
      return pinned === undefined || Boolean(summary.pinned) === pinned
        ? summary
        : { ...summary, pinned }
    })
    return {
      sessionCache: cacheChanged ? nextCache : state.sessionCache,
      sessions: nextSessions,
    }
  })
}

/** 离开前先合并尚未绘制的流式增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const flushAll = () => {
    if (get().importingHistory || !get().ready) {
      return
    }
    for (const flush of streamFlushes.values()) {
      flush()
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      flushAll()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', flushAll)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', flushAll)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: MODEL,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或断流时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

/**
 * 切换账号或退出登录时重置全部内存会话状态、草稿、上传任务与内存附件缓存。
 * 同时递增 historyEpoch，确保旧账号在途的异步读取、流式回复、重命名、删除和标题生成不会写入新账号。
 */
export const resetChatStore = (): void => {
  historyEpoch += 1
  initTask = undefined
  for (const controller of Object.values(get().streaming)) {
    controller.abort()
  }
  titleRequests.clear()
  manuallyRenamed.clear()
  renameSeq.clear()
  pinSeq.clear()
  sessionLoads.clear()
  sessionAccess.clear()
  deletingSessions.clear()
  deletionTasks.clear()
  streamFlushes.clear()
  accessSequence = 0
  clearAllDrafts()
  resetUploads()
  db.clearMemoryFiles()
  clearPendingMessageJump()
  set({
    ready: false,
    initError: false,
    importingHistory: false,
    sessions: [],
    sessionCache: {},
    sessionLoadErrors: {},
    sessionSaveErrors: {},
    activeId: null,
    streaming: {},
  })
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      if (!canSyncConversations()) {
        if (epoch === historyEpoch) {
          set({ ready: true, sessions: [] })
        }
        return
      }
      const items = await listConversations()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(items.map(toSummaryFromDTO)) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('load cloud conversations')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 供导出等场景按需读取单个云端会话详情，不填满内存缓存。 */
export const loadCloudSession = async (id: string): Promise<Session> => {
  const { conversation, items } = await getConversationMessages(id)
  return settleInterrupted(hydrateSessionFromCloud(conversation, items))
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
export const ensureSessionLoaded = (
  id: string,
  options?: { allowMissingSummary?: boolean }
): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  const startPinSeq = pinSeq.get(id) ?? 0
  const allowMissingSummary = Boolean(options?.allowMissingSummary)
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const hydrated = await loadCloudSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load || deletingSessions.has(id)) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary && !allowMissingSummary) {
        return
      }
      // 读取期间若用户刚手动重命名或切换置顶，保留最新本地状态；否则以云端元数据为准。
      const session: Session = summary
        ? {
            ...hydrated,
            ...(manuallyRenamed.has(id) ? { title: summary.title } : {}),
            ...((pinSeq.get(id) ?? 0) !== startPinSeq ? { pinned: Boolean(summary.pinned) } : {}),
          }
        : hydrated
      touchSession(id)
      set((state) => ({
        sessionCache: { ...state.sessionCache, [id]: session },
        sessions: summary
          ? sameSummary(summary, session)
            ? state.sessions
            : sortSessions(
                state.sessions.map((item) => (item.id === id ? toSessionSummary(session) : item))
              )
          : state.sessions.some((item) => item.id === id)
            ? state.sessions
            : sortSessions([...state.sessions, toSessionSummary(session)]),
      }))
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read cloud session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有或指定会话的流收尾完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/** 删除当前账号的全部云端会话并清空内存态与草稿。 */
export const clearAllSessions = async (): Promise<void> => {
  if (get().importingHistory) {
    throw new Error('History cleanup is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    await Promise.all(deletionTasks)
    await waitForIdle()
    const epoch = historyEpoch
    if (!canSyncConversations()) {
      if (epoch === historyEpoch) {
        historyEpoch += 1
        sessionLoads.clear()
        sessionAccess.clear()
        manuallyRenamed.clear()
        renameSeq.clear()
        pinSeq.clear()
        clearAllDrafts()
        db.clearMemoryFiles()
        clearPinned()
        set({
          ready: true,
          initError: false,
          sessions: [],
          sessionCache: {},
          sessionLoadErrors: {},
          sessionSaveErrors: {},
          activeId: null,
        })
      }
      return
    }

    const remoteItems = await listConversations()
    if (epoch !== historyEpoch) {
      return
    }
    const allIds = Array.from(
      new Set([...get().sessions.map((s) => s.id), ...remoteItems.map((item) => item.id)])
    )
    const deletedIds = new Set<string>()
    let firstError: unknown = null

    for (const id of allIds) {
      if (epoch !== historyEpoch) {
        return
      }
      try {
        await deleteConversation(id)
        deletedIds.add(id)
      } catch (error) {
        if (isNotFoundError(error)) {
          deletedIds.add(id)
        } else {
          firstError ??= error
          db.reportStorageError('delete cloud session')(error)
        }
      }
    }

    if (epoch !== historyEpoch) {
      return
    }

    if (firstError) {
      // 保留删除失败的会话，移除已成功删除的会话
      if (deletedIds.size > 0) {
        for (const id of deletedIds) {
          sessionLoads.delete(id)
          sessionAccess.delete(id)
          clearDraft(id)
        }
        set((state) => ({
          sessions: state.sessions.filter((item) => !deletedIds.has(item.id)),
          sessionCache: Object.fromEntries(
            Object.entries(state.sessionCache).filter(([id]) => !deletedIds.has(id))
          ),
          sessionLoadErrors: Object.fromEntries(
            Object.entries(state.sessionLoadErrors).filter(([id]) => !deletedIds.has(id))
          ),
          activeId: state.activeId && deletedIds.has(state.activeId) ? null : state.activeId,
        }))
      }
      throw firstError
    }

    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    sessionAccess.clear()
    manuallyRenamed.clear()
    renameSeq.clear()
    pinSeq.clear()
    clearAllDrafts()
    db.clearMemoryFiles()
    clearPinned()
    set({
      ready: true,
      initError: false,
      sessions: [],
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
  } finally {
    set({ importingHistory: false })
  }
}

const MAX_IMPORT_BATCH_SESSIONS = 10
const MAX_IMPORT_BATCH_BYTES = 1536 * 1024

/** 为导入会话重新分配全局唯一的 UUID（含消息树 parentId/selectedChildId 重映射），避免跨会话与跨账号主键冲突。 */
const remapSessionForImport = (
  session: Session
): { session: Session; payload: ImportConversationPayload } => {
  const newSessionId = createId()
  const messageIdMap = new Map<string, string>()
  for (const message of session.messages) {
    messageIdMap.set(message.id, createId())
  }
  const remapId = (id: string | null | undefined): string | null | undefined => {
    if (id === null || id === undefined) return id
    return messageIdMap.get(id) ?? id
  }

  let sessionModel = ''
  const remappedMessages: Message[] = session.messages.map((message) => {
    const id = messageIdMap.get(message.id) ?? createId()
    const parentId = remapId(message.parentId)
    const selectedChildId = remapId(message.selectedChildId)
    const branch = {
      ...(parentId !== undefined ? { parentId } : {}),
      ...(typeof selectedChildId === 'string' ? { selectedChildId } : {}),
    }
    if (message.role === 'user') {
      return { ...message, ...branch, id }
    }
    if (!sessionModel && message.model) {
      sessionModel = message.model
    }
    return { ...message, ...branch, id }
  })

  const rootMessageId =
    session.rootMessageId === null || session.rootMessageId === undefined
      ? session.rootMessageId
      : (messageIdMap.get(session.rootMessageId) ?? session.rootMessageId)

  const remappedSession: Session = {
    ...session,
    id: newSessionId,
    messages: remappedMessages,
    ...(rootMessageId !== undefined ? { rootMessageId } : {}),
  }

  const payloadMessages: ImportMessagePayload[] = remappedMessages.map((message) => {
    const branchMeta: Record<string, unknown> = {}
    if (message.parentId !== undefined) {
      branchMeta.parentId = message.parentId
    }
    if (message.selectedChildId) {
      branchMeta.selectedChildId = message.selectedChildId
    }
    if (message.role === 'user') {
      return {
        id: message.id,
        role: 'user',
        content: message.content,
        ...(message.files.length > 0 ? { attachments: message.files } : {}),
        metadata: Object.keys(branchMeta).length > 0 ? branchMeta : null,
        created_at: message.createdAt,
      }
    }
    const meta: Record<string, unknown> = {
      ...branchMeta,
      status: message.status,
      prefix: message.prefix,
      blocks: message.blocks,
      ...(message.model ? { model: message.model } : {}),
      ...(message.thinking !== undefined ? { thinking: message.thinking } : {}),
      ...(message.search !== undefined ? { search: message.search } : {}),
      ...(message.latestReminder ? { latestReminder: message.latestReminder } : {}),
      ...(message.stopReason ? { stopReason: message.stopReason } : {}),
      ...(message.stopDetails ? { stopDetails: message.stopDetails } : {}),
      ...(message.usage ? { usage: message.usage } : {}),
      ...(message.error ? { error: message.error } : {}),
    }
    return {
      id: message.id,
      role: 'assistant',
      content: getReplyText(message),
      metadata: meta,
      created_at: message.createdAt,
    }
  })

  return {
    session: remappedSession,
    payload: {
      id: newSessionId,
      title: session.title,
      model: sessionModel || MODEL,
      system_prompt: '',
      ...(session.pinned ? { is_pinned: true } : {}),
      created_at: session.createdAt,
      updated_at: session.updatedAt,
      messages: payloadMessages,
    },
  }
}

/**
 * 将解析后的归档会话分批导入云端数据库并覆盖旧会话；
 * 任一批次失败时回滚已上传的新会话，保留原有云端历史。
 */
export const importCloudSessions = async (
  sessions: Session[],
  files: db.StoredFile[] = [],
  onProgress?: (processed: number, total: number) => void
): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    await Promise.all(deletionTasks)
    await waitForIdle()
    const epoch = historyEpoch

    const remapped = sessions.map(remapSessionForImport)
    const total = remapped.length
    onProgress?.(0, total)

    if (!canSyncConversations()) {
      if (epoch !== historyEpoch) {
        return 0
      }
      historyEpoch += 1
      initTask = undefined
      sessionLoads.clear()
      sessionAccess.clear()
      manuallyRenamed.clear()
      renameSeq.clear()
      pinSeq.clear()
      clearAllDrafts()
      db.clearMemoryFiles()
      clearPinned()
      await db.saveFiles(files)
      const nextSessions = sortSessions(remapped.map((item) => toSessionSummary(item.session)))
      const nextCache: Record<string, Session> = {}
      for (const item of remapped.slice(0, SESSION_CACHE_LIMIT)) {
        nextCache[item.session.id] = item.session
      }
      set({
        ready: true,
        initError: false,
        sessions: nextSessions,
        sessionCache: nextCache,
        sessionLoadErrors: {},
        sessionSaveErrors: {},
        activeId: null,
      })
      onProgress?.(total, total)
      return total
    }

    const remoteItems = await listConversations()
    if (epoch !== historyEpoch) {
      return 0
    }
    const oldIds = Array.from(
      new Set([...get().sessions.map((s) => s.id), ...remoteItems.map((item) => item.id)])
    )

    const batches: ImportConversationPayload[][] = []
    let currentBatch: ImportConversationPayload[] = []
    let currentBytes = 0
    for (const { payload } of remapped) {
      const estimatedBytes = JSON.stringify(payload).length
      if (
        currentBatch.length > 0 &&
        (currentBatch.length >= MAX_IMPORT_BATCH_SESSIONS ||
          currentBytes + estimatedBytes > MAX_IMPORT_BATCH_BYTES)
      ) {
        batches.push(currentBatch)
        currentBatch = []
        currentBytes = 0
      }
      currentBatch.push(payload)
      currentBytes += estimatedBytes
    }
    if (currentBatch.length > 0 || (batches.length === 0 && oldIds.length > 0)) {
      batches.push(currentBatch)
    }

    const uploadedIds: string[] = []
    const importedSummaries: SessionSummary[] = []
    let processed = 0
    try {
      for (let i = 0; i < batches.length; i += 1) {
        if (epoch !== historyEpoch) {
          throw new Error('Account changed during history import')
        }
        const batch = batches[i]
        const isLast = i === batches.length - 1
        const res = await importConversationsBatch({
          conversations: batch,
          ...(isLast && oldIds.length > 0 ? { delete_ids: oldIds } : {}),
        })
        for (const item of batch) {
          uploadedIds.push(item.id)
        }
        for (const dto of res.items) {
          importedSummaries.push(toSummaryFromDTO(dto))
        }
        processed += batch.length
        onProgress?.(processed, total)
      }
    } catch (error) {
      // 回滚已上传的新会话，保持原有云端记录不变
      for (const id of uploadedIds) {
        await deleteConversation(id).catch(() => undefined)
      }
      throw error
    }

    if (epoch !== historyEpoch) {
      return importedSummaries.length
    }

    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    sessionAccess.clear()
    manuallyRenamed.clear()
    renameSeq.clear()
    pinSeq.clear()
    clearAllDrafts()
    db.clearMemoryFiles()
    clearPinned()
    await db.saveFiles(files)

    // 以服务端拉取结果刷新（兼顾 LIMIT 100 与服务端排序）
    let finalSummaries = sortSessions(importedSummaries)
    try {
      const latest = await listConversations()
      if (latest.length > 0 || total === 0) {
        finalSummaries = sortSessions(latest.map(toSummaryFromDTO))
      }
    } catch {
      // 回落使用本次导入返回的摘要列表
    }

    set({
      ready: true,
      initError: false,
      sessions: finalSummaries,
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return total
  } finally {
    set({ importingHistory: false })
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    clearPendingMessageJump()
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  const state = get()
  if (state.importingHistory) {
    return
  }
  const hasSummary = state.sessions.some((session) => session.id === id)
  const canRetryCloud =
    !hasSummary && state.activeId === id && state.sessionLoadErrors[id] === true && canSyncConversations()
  if (!hasSummary && !canRetryCloud) {
    return
  }
  clearPendingMessageJump()
  touchSession(id)
  set({ activeId: id })
  void ensureSessionLoaded(id, canRetryCloud ? { allowMissingSummary: true } : undefined)
  trimSessionCache()
}

/** 从历史搜索结果打开会话，并按需等待云端加载完成与展开分支以定位目标消息。 */
export const openSessionFromSearch = (
  conversationId: string,
  messageId: string | null = null
): Promise<void> => {
  const state = get()
  if (state.importingHistory || deletingSessions.has(conversationId)) {
    return Promise.resolve()
  }
  const hasSummary = state.sessions.some((session) => session.id === conversationId)
  const canLoadFromCloud = canSyncConversations()
  if (!hasSummary && !canLoadFromCloud) {
    return Promise.resolve()
  }

  if (messageId) {
    requestMessageJump(conversationId, messageId)
  } else {
    clearPendingMessageJump()
  }

  const epoch = historyEpoch
  touchSession(conversationId)
  set({ activeId: conversationId })
  trimSessionCache()

  const revealIfNeeded = () => {
    if (!messageId || epoch !== historyEpoch || get().activeId !== conversationId) {
      return
    }
    updateSession(conversationId, (session) => revealMessageInBranch(session, messageId))
  }

  if (getSession(conversationId)) {
    revealIfNeeded()
    return Promise.resolve()
  }
  if (!canLoadFromCloud) {
    return Promise.resolve()
  }
  return ensureSessionLoaded(conversationId, { allowMissingSummary: !hasSummary }).then(revealIfNeeded)
}

/** 乐观重命名：先更新侧栏与缓存，再 PATCH 云端；失败则回滚旧标题并弹出错误提示。 */
export const renameSession = async (id: string, title: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const summary = get().sessions.find((session) => session.id === id)
  if (!summary) {
    return false
  }
  const previousTitle = summary.title
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  manuallyRenamed.add(id)
  const epoch = historyEpoch
  const seq = (renameSeq.get(id) ?? 0) + 1
  renameSeq.set(id, seq)

  applySessionTitle(id, title)

  if (!canSyncConversations()) {
    return true
  }

  try {
    await updateConversation(id, { title })
    return true
  } catch (error) {
    db.reportStorageError('rename session')(error)
    if (epoch === historyEpoch && renameSeq.get(id) === seq && !deletingSessions.has(id)) {
      applySessionTitle(id, previousTitle)
      showToast({ key: 'sessionRenameFailed', type: 'error' })
    }
    return false
  }
}

/** 乐观置顶/取消置顶：立即更新列表与缓存并 PATCH 云端；失败按会话逐个回滚并提示。 */
export const pinSessions = async (ids: Iterable<string>, pinned: boolean): Promise<boolean> => {
  if (get().importingHistory) {
    return false
  }
  const byId = new Map(get().sessions.map((session) => [session.id, session]))
  const targetIds: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id) || deletingSessions.has(id) || !byId.has(id)) {
      continue
    }
    seen.add(id)
    targetIds.push(id)
  }
  if (targetIds.length === 0) {
    return true
  }

  const epoch = historyEpoch
  const prevById = new Map<string, boolean>()
  const seqById = new Map<string, number>()
  for (const id of targetIds) {
    prevById.set(id, Boolean(byId.get(id)?.pinned))
    const seq = (pinSeq.get(id) ?? 0) + 1
    pinSeq.set(id, seq)
    seqById.set(id, seq)
  }

  applySessionsPinned(targetIds.map((id) => ({ id, pinned })))

  if (!canSyncConversations()) {
    setPinned(targetIds, pinned)
    return true
  }

  const results = await Promise.allSettled(
    targetIds.map((id) => updateConversation(id, { is_pinned: pinned }))
  )

  const rollbacks: { id: string; pinned: boolean }[] = []
  for (let i = 0; i < targetIds.length; i += 1) {
    const result = results[i]
    if (result.status === 'fulfilled') {
      continue
    }
    const id = targetIds[i]
    db.reportStorageError('pin session')(result.reason)
    if (epoch === historyEpoch && pinSeq.get(id) === seqById.get(id) && !deletingSessions.has(id)) {
      rollbacks.push({ id, pinned: prevById.get(id) ?? false })
    }
  }

  if (rollbacks.length > 0) {
    applySessionsPinned(rollbacks)
    showToast({ key: 'sessionPinFailed', type: 'error' })
  }
  return results.every((result) => result.status === 'fulfilled')
}

const cleanupSessionMemoryFiles = (removed: Session | undefined) => {
  if (!removed) {
    return
  }
  const referencedByOthers = new Set<string>()
  for (const session of Object.values(get().sessionCache)) {
    for (const message of session.messages) {
      if (message.role === 'user') {
        for (const file of message.files) {
          referencedByOthers.add(file.id)
        }
      }
    }
  }
  const toDelete: string[] = []
  for (const message of removed.messages) {
    if (message.role === 'user') {
      for (const file of message.files) {
        if (!referencedByOthers.has(file.id)) {
          toDelete.push(file.id)
        }
      }
    }
  }
  if (toDelete.length > 0) {
    for (const id of toDelete) {
      if (useUploads.getState().tasks[id]?.status === 'staged') cancelUpload(id)
    }
    db.deleteMemoryFiles(toDelete)
  }
}

/**
 * 乐观删除会话：立即中止流并从列表和缓存移除，再调用 DELETE /api/conversations/:id；
 * 若服务端失败则回滚快照并弹出错误提示。远端附件不删（可能被多分支或跨会话复用）。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const stateBefore = get()
  const prevSummary = stateBefore.sessions.find((session) => session.id === id)
  if (!prevSummary) {
    return false
  }
  const prevCachedSession = getSession(id)
  const wasActive = stateBefore.activeId === id
  const prevLoadError = stateBefore.sessionLoadErrors[id]
  const prevSaveError = stateBefore.sessionSaveErrors[id]

  const epoch = historyEpoch
  deletingSessions.add(id)
  clearPendingMessageJump(id)
  try {
    getStreamController(id)?.abort()
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    // 乐观移除，保证点击删除后界面即时响应
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))

    // 等本会话中止后的流收尾，避免竞态
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }

    try {
      await deleteConversation(id)
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error
      }
    }
    if (epoch === historyEpoch) {
      clearDraft(id)
      setPinned([id], false)
      manuallyRenamed.delete(id)
      renameSeq.delete(id)
      pinSeq.delete(id)
      cleanupSessionMemoryFiles(prevCachedSession)
    }
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    if (epoch === historyEpoch) {
      // 删除失败：回滚快照并提示用户
      if (prevCachedSession) {
        touchSession(id)
      }
      set((state) => {
        const exists = state.sessions.some((session) => session.id === id)
        const nextSessions = exists
          ? state.sessions
          : sortSessions([prevSummary, ...state.sessions])
        const nextCache = prevCachedSession
          ? { ...state.sessionCache, [id]: prevCachedSession }
          : state.sessionCache
        const nextLoadErrors =
          prevLoadError !== undefined
            ? { ...state.sessionLoadErrors, [id]: prevLoadError }
            : state.sessionLoadErrors
        const nextSaveErrors =
          prevSaveError !== undefined
            ? { ...state.sessionSaveErrors, [id]: prevSaveError }
            : state.sessionSaveErrors
        return {
          sessions: nextSessions,
          sessionCache: nextCache,
          sessionLoadErrors: nextLoadErrors,
          sessionSaveErrors: nextSaveErrors,
          activeId: wasActive && state.activeId === null ? id : state.activeId,
        }
      })
      showToast({ key: 'sessionDeleteFailed', type: 'error' })
    }
    return false
  } finally {
    deletingSessions.delete(id)
  }
}

export const stopReply = (sessionId: string) => getStreamController(sessionId)?.abort()

type NewSessionRollback = {
  prevActiveId: string | null
  draftText: string
  draftAttachments: Pick<DraftAttachment, 'id' | 'file' | 'isImage'>[]
  savedFileIds: string[]
}

const restoreNewChatDraft = (rollback: NewSessionRollback) => {
  const existing = getDraft(null)
  if (existing.text || existing.attachments.length > 0) {
    return
  }
  const attachments: DraftAttachment[] = rollback.draftAttachments.map((item) => ({
    id: item.id,
    file: item.file,
    isImage: item.isImage,
    previewUrl:
      item.isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(item.file)
        : null,
  }))
  if (!rollback.draftText && attachments.length === 0) {
    return
  }
  useDrafts.setState((state) => {
    const drafts = new Map(state.drafts)
    drafts.set(null, { text: rollback.draftText, attachments })
    return { drafts }
  })
}

const rollbackNewSession = (sessionId: string, rollback: NewSessionRollback) => {
  sessionLoads.delete(sessionId)
  sessionAccess.delete(sessionId)
  manuallyRenamed.delete(sessionId)
  renameSeq.delete(sessionId)
  pinSeq.delete(sessionId)
  if (rollback.savedFileIds.length > 0) {
    db.deleteMemoryFiles(rollback.savedFileIds)
  }
  set((state) => ({
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([key]) => key !== sessionId)
    ),
    sessionLoadErrors: Object.fromEntries(
      Object.entries(state.sessionLoadErrors).filter(([key]) => key !== sessionId)
    ),
    sessionSaveErrors: Object.fromEntries(
      Object.entries(state.sessionSaveErrors).filter(([key]) => key !== sessionId)
    ),
    activeId: state.activeId === sessionId ? rollback.prevActiveId : state.activeId,
  }))
  restoreNewChatDraft(rollback)
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 新建会话先乐观写入内存，再 POST /api/conversations 建云端会话，失败则回滚会话与草稿并提示。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const draftSnapshot = getDraft(targetSessionId)
  const prepared = prepareDraftMessage(draftSnapshot, useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  let newSessionRollback: NewSessionRollback | undefined
  if (sessionId === null) {
    const prevActiveId = get().activeId
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
    newSessionRollback = {
      prevActiveId,
      draftText: draftSnapshot.text,
      draftAttachments: draftSnapshot.attachments.map(({ id, file, isImage }) => ({
        id,
        file,
        isImage,
      })),
      savedFileIds: files.map((file) => file.id),
    }
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    void db.saveFiles(files.map(({ id, blob }) => ({ id, blob })))
  }
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question }, newSessionRollback)
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { thinking, search } = useSettings.getState()
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? MODEL,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) =>
              serverIds.has(file.id)
                ? { ...file, serverId: serverIds.get(file.id) ?? null, summaryBytes: db.loadSummary(file.id)?.size }
                : file
            ),
          }
        : message
    ),
  }))
}

/**
 * 附件的服务端 id：已有直接用（若为本标签页刚上传且未缩放的超限图片则按内存原件重新缩放补传）；
 * 正在上传的等待同一任务；否则读取本标签页内存原件补传。
 * 跨设备加载且没有本地原件时返回 null，该附件只展示、不进入请求（已有 serverId 的不受影响）。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    if (!file.isImage || isServerIdResized(file.serverId)) {
      return file.serverId
    }
    const blob = await db.loadFile(file.id)
    if (!blob) {
      return file.serverId
    }
    let oversized = false
    try {
      oversized = await isUploadImageOversized(blob)
    } catch {
      // 无法本地解码时沿用现有 serverId，交由服务端校验
    }
    if (!oversized) {
      markServerIdResized(file.serverId)
      return file.serverId
    }
    return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'staged') return null
  if (task?.status === 'done') {
    return task.serverId
  }
  if (file.summaryBytes) {
    const summary = db.loadSummary(file.id)
    if (!summary) throw new ApiError('protocol', { key: 'batchMissingOriginal' })
    return uploadAttachment(apiKey, file.id, summary, summary.name, false)
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件从最新的消息往前逐张补传，失败静默跳过。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of [...getContextRounds(request.history)].reverse()) {
    for (const file of user.files) {
      const needsUpload = !file.serverId || (file.isImage && !isServerIdResized(file.serverId))
      if (needsUpload && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch (error) {
      throwIfAborted(signal)
      if (file.summaryBytes) throw error
    }
  }

  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/** 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  localIds.forEach(cancelUpload)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/** 刷新云端标题（当流中未下发 delta.title 且本地标题生成未产出时，同步服务端兜底标题）。 */
const syncSessionTitleFromCloud = async (sessionId: string, epoch: number) => {
  if (!canSyncConversations()) {
    return
  }
  try {
    const items = await listConversations()
    if (epoch !== historyEpoch || deletingSessions.has(sessionId) || manuallyRenamed.has(sessionId)) {
      return
    }
    const remote = items.find((item) => item.id === sessionId)
    if (remote?.title?.trim() && !getSession(sessionId)?.title) {
      applySessionTitle(sessionId, remote.title.trim())
    }
  } catch {
    // 刷新标题失败不影响对话
  }
}

/**
 * 服务端流中未返回标题时，辅助生成一个短标题并 PATCH 同步到云端；
 * 注意：标题请求绝不携带 X-Conversation-Id 等同步头，避免污染消息表。
 */
const generateTitle = async (sessionId: string) => {
  const epoch = historyEpoch
  const session = getSession(sessionId)
  if (!session || manuallyRenamed.has(sessionId)) return
  const firstUser = session.messages.find((message) => message.role === 'user')
  const firstAssistant = session.messages.find((message) => message.role === 'assistant')
  const question = firstUser?.content?.trim()
  if (!question) return
  const answer =
    firstAssistant?.blocks
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .slice(0, 300) ?? ''

  const controller = new AbortController()
  try {
    const events = streamMessage(
      useSettings.getState().apiKey ?? '',
      {
        model: MODEL,
        system: '根据这轮问答概括会话主题，只输出不超过 12 个汉字，不要标点，不要解释。',
        messages: [
          {
            role: 'user',
            content: `用户：${question.slice(0, 200)}\n助手：${answer}`,
          },
        ],
        thinking: { type: 'disabled' },
        safety_check: SAFETY_CHECK,
        tools: [],
      },
      controller.signal
    )
    let text = ''
    for await (const event of events) {
      if (epoch !== historyEpoch || deletingSessions.has(sessionId) || manuallyRenamed.has(sessionId)) {
        controller.abort()
        return
      }
      if (event.type === 'content_block_delta' && event.delta.type === 'text_delta' && event.delta.text) {
        text += event.delta.text
        if (text.length > 40) {
          controller.abort()
          break
        }
      }
    }
    if (epoch !== historyEpoch || deletingSessions.has(sessionId) || manuallyRenamed.has(sessionId)) {
      return
    }
    const title = text.replace(/[\n"“”《》【】]/g, '').trim().slice(0, 14)
    if (title && !getSession(sessionId)?.title) {
      applySessionTitle(sessionId, title)
      if (canSyncConversations()) {
        await updateConversation(sessionId, { title }).catch(
          db.reportStorageError('sync generated title')
        )
      }
      return
    }
    await syncSessionTitleFromCloud(sessionId, epoch)
  } catch {
    // 标题生成失败时尝试拉取服务端兜底标题，不影响对话
    await syncSessionTitleFromCloud(sessionId, epoch)
  }
}

/**
 * 请求并消费流：
 * - 新会话先 POST /api/conversations 建云端记录，失败则回滚乐观会话与草稿；
 * - 补齐附件 serverId 后带同步请求头调用 streamMessage，由后端中间件自动落库消息；
 * - 流式增量按动画帧刷新内存。
 */
const streamReply = async (
  sessionId: string,
  initial: AssistantMessage,
  request: Request,
  newSessionRollback?: NewSessionRollback
) => {
  const epoch = historyEpoch
  const controller = new AbortController()
  if (!getSession(sessionId)?.title && !manuallyRenamed.has(sessionId)) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  let rolledBack = false
  const flush = () => {
    if (frame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frame)
    }
    frame = 0
    if (epoch !== historyEpoch || rolledBack) {
      return
    }
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    if (newSessionRollback && canSyncConversations()) {
      try {
        const created = await createConversation({
          id: sessionId,
          title: '',
          model: initial.model ?? MODEL,
          system_prompt: SYSTEM_PROMPT,
        })
        if (epoch !== historyEpoch) {
          return
        }
        if (controller.signal.aborted) {
          // 创建期间已被中止：回滚空会话避免侧栏残留无效项
          rolledBack = true
          rollbackNewSession(sessionId, newSessionRollback)
          return
        }
        updateSession(sessionId, (session) => ({
          ...session,
          createdAt: created.created_at || session.createdAt,
          updatedAt: created.updated_at || session.updatedAt,
        }))
      } catch (error) {
        if (epoch !== historyEpoch) {
          return
        }
        rolledBack = true
        db.reportStorageError('create conversation')(error)
        rollbackNewSession(sessionId, newSessionRollback)
        if (!controller.signal.aborted) {
          showToast({ key: 'sessionCreateFailed', type: 'error' })
        }
        return
      }
    }

    let standardMode = false
    let fileRetries = 0
    for (;;) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        let prepared: Request = await prepareFiles(sessionId, request, controller.signal)
        if (epoch !== historyEpoch) {
          return
        }
        preparing = false
        const historyFiles = getContextRounds(prepared.history).flatMap(([user]) => user.files)
        const staged = prepared.question.files.filter(
          (file) => !file.serverId && !file.isImage && needsTextBatches(file.name, file.mimeType, file.size)
        )
        const requestFiles = [...historyFiles, ...prepared.question.files]
        validateDocumentBudget(requestFiles, staged.length)
        validateImageBudget(requestFiles)
        for (const [index, file] of staged.entries()) {
          const task = useUploads.getState().tasks[file.id]
          if (task?.status !== 'staged') {
            throw new ApiError('protocol', { key: 'batchMissingOriginal' })
          }
          const { serverId, digest } = await summarizeText(
            useSettings.getState().apiKey ?? '',
            initial.model ?? MODEL,
            task.parts,
            prepared.question.content,
            controller.signal,
            (batchProgress) => {
              reply = { ...reply, batchProgress }
              flush()
            }
          )
          throwIfAborted(controller.signal)
          if (epoch !== historyEpoch) return
          db.saveSummary(file.id, digest)
          setUploadTask(file.id, { status: 'done', serverId })
          saveServerIds(sessionId, new Map([[file.id, serverId]]))
          prepared = refreshRequest(sessionId, prepared)
          validateDocumentBudget([...historyFiles, ...prepared.question.files], staged.length - index - 1)
          reply = { ...reply, batchProgress: undefined }
          flush()
        }
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        const messages = toRequestMessages(
          prepared.history,
          prepared.question,
          prepared.prefix,
          initial.thinking ?? false
        )
        const syncContext: StreamSyncContext | undefined = canSyncConversations()
          ? {
              conversationId: sessionId,
              userMessageId: prepared.question.id,
              assistantMessageId: reply.id,
              parentMessageId: prepared.question.parentId ?? null,
              attachments: prepared.question.files,
              meta: {
                model: initial.model ?? MODEL,
                thinking: initial.thinking ?? false,
                search: reply.search ?? false,
                latestReminder,
              },
            }
          : undefined
        const events = streamMessage(
          useSettings.getState().apiKey ?? '',
          {
            model: initial.model ?? MODEL,
            system: latestReminder ? `${SYSTEM_PROMPT}\n${latestReminder}` : SYSTEM_PROMPT,
            messages,
            thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
            tools: standardMode ? [] : serverTools(initial.search ?? false),
            ...(!standardMode && { safety_check: SAFETY_CHECK }),
            ...(!standardMode && titleRequests.has(controller) && { title: { enabled: true } }),
          },
          controller.signal,
          syncContext
        )
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          if (epoch !== historyEpoch) {
            return
          }
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !manuallyRenamed.has(sessionId) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (
            (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
            typeof requestAnimationFrame !== 'function'
          ) {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        reply = settleReply(reply, 'done', Date.now())
        if (syncContext && hasOversizedAttachmentsHeader(syncContext.attachments)) {
          void updateConversationMessageAttachments(
            sessionId,
            syncContext.userMessageId,
            syncContext.attachments ?? []
          ).catch(db.reportStorageError('sync message attachments'))
        }
        if (
          epoch === historyEpoch &&
          !getSession(sessionId)?.title &&
          !manuallyRenamed.has(sessionId) &&
          titleRequests.has(controller)
        ) {
          titleRequests.delete(controller)
          void generateTitle(sessionId)
        }
        break
      } catch (error) {
        if (epoch !== historyEpoch) {
          return
        }
        const inBatch = Boolean(reply.batchProgress)
        if (inBatch) reply = { ...reply, batchProgress: undefined }
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (inBatch) {
          const reason = describeUploadError(error)
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error instanceof ApiError ? error.kind : 'protocol',
            message: '',
            status: error instanceof ApiError ? error.status : undefined,
            localMessage: reason.key === 'uploadFileStatusFailed' ? { key: 'batchFailed' } : reason,
          })
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 文件在上游展开后才知道实际长度。仅本轮重试，保留全文、文件引用、思考和同步 ID。
        if (!standardMode && !receivedContent && isExtendedInputLimit(error)) {
          standardMode = true
          reply = { ...reply, search: false }
          continue
        }
        if (
          fileRetries < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(fileRetries, controller.signal)
          fileRetries += 1
          if (epoch !== historyEpoch) {
            return
          }
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    if (streamFlushes.get(sessionId) === flush) {
      streamFlushes.delete(sessionId)
    }
    if (frame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frame)
    }
    if (epoch === historyEpoch) {
      if (!rolledBack) {
        updateReply(sessionId, reply)
      }
      set((state) => ({
        streaming: Object.fromEntries(
          Object.entries(state.streaming).filter(([id]) => id !== sessionId)
        ),
      }))
    }
  }
}
