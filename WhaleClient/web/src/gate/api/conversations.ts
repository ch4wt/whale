/** 云端会话同步 API：以服务端数据库为会话与消息的唯一数据源 */
import type { FileAttachment } from '../../demo/services/chat/types.js'
import { loadAuth, type StoredAuth } from './auth.js'
import { ApiError, request } from './http.js'

export type ConversationDTO = {
  id: string
  title: string
  model: string
  system_prompt: string
  is_pinned?: boolean
  created_at: number
  updated_at: number
}

export type MessageDTO = {
  id: string
  conversation_id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  attachments?: FileAttachment[] | null
  metadata?: Record<string, unknown> | null
  created_at: number
}

export type ConversationListResponse = {
  items: ConversationDTO[]
}

export type ConversationMessagesResponse = {
  conversation: ConversationDTO
  items: MessageDTO[]
}

export type CreateConversationInput = {
  id: string
  title?: string
  model?: string
  system_prompt?: string
  is_pinned?: boolean
}

export type UpdateConversationInput = {
  title?: string
  model?: string
  system_prompt?: string
  is_pinned?: boolean
}

export type DeleteConversationResponse = {
  id: string
  deleted: boolean
}

export type ImportMessagePayload = {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  attachments?: FileAttachment[]
  metadata?: Record<string, unknown> | null
  created_at: number
}

export type ImportConversationPayload = {
  id: string
  title: string
  model: string
  system_prompt: string
  is_pinned?: boolean
  created_at: number
  updated_at: number
  messages: ImportMessagePayload[]
}

export type ImportConversationsBatchInput = {
  conversations: ImportConversationPayload[]
  delete_ids?: string[]
}

export type ImportConversationsResponse = {
  imported: number
  items: ConversationDTO[]
}

export type ConversationSearchMatchType = 'title' | 'message'

export type ConversationSearchItem = {
  conversation_id: string
  message_id: string | null
  title: string
  snippet: string
  match_type: ConversationSearchMatchType
  updated_at: string
}

export type ConversationSearchResponse = {
  items: ConversationSearchItem[]
}

const isDemoHash = (): boolean =>
  typeof location !== 'undefined' && typeof location.hash === 'string' && location.hash === '#demo'

/** 判断当前会话是否启用了云端同步（#demo、未登录或 keyOnly 模式不请求 /api/conversations） */
export const canSyncConversations = (auth: StoredAuth | null = loadAuth()): auth is StoredAuth => {
  if (isDemoHash()) return false
  return Boolean(auth && auth.token && auth.token !== 'demo' && !auth.keyOnly)
}

export const listConversations = async (
  auth: StoredAuth | null = loadAuth()
): Promise<ConversationDTO[]> => {
  if (!canSyncConversations(auth)) {
    return []
  }
  const data = await request<ConversationListResponse>(auth.server, '/api/conversations', {
    method: 'GET',
    bearer: auth.token,
  })
  return Array.isArray(data?.items) ? data.items : []
}

export const getConversationMessages = async (
  id: string,
  auth: StoredAuth | null = loadAuth()
): Promise<ConversationMessagesResponse> => {
  if (!canSyncConversations(auth)) {
    throw new ApiError('当前未启用云端同步', 401)
  }
  const data = await request<ConversationMessagesResponse>(
    auth.server,
    `/api/conversations/${encodeURIComponent(id)}/messages`,
    {
      method: 'GET',
      bearer: auth.token,
    }
  )
  return {
    conversation: data.conversation,
    items: Array.isArray(data?.items) ? data.items : [],
  }
}

export const createConversation = async (
  input: CreateConversationInput,
  auth: StoredAuth | null = loadAuth()
): Promise<ConversationDTO> => {
  if (!canSyncConversations(auth)) {
    const now = Date.now()
    return {
      id: input.id,
      title: input.title ?? '',
      model: input.model ?? '',
      system_prompt: input.system_prompt ?? '',
      is_pinned: Boolean(input.is_pinned),
      created_at: now,
      updated_at: now,
    }
  }
  return request<ConversationDTO>(auth.server, '/api/conversations', {
    method: 'POST',
    bearer: auth.token,
    json: input,
  })
}

export const updateConversation = async (
  id: string,
  input: UpdateConversationInput,
  auth: StoredAuth | null = loadAuth()
): Promise<ConversationDTO> => {
  if (!canSyncConversations(auth)) {
    const now = Date.now()
    return {
      id,
      title: input.title ?? '',
      model: input.model ?? '',
      system_prompt: input.system_prompt ?? '',
      ...(input.is_pinned !== undefined ? { is_pinned: input.is_pinned } : {}),
      created_at: now,
      updated_at: now,
    }
  }
  return request<ConversationDTO>(auth.server, `/api/conversations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    bearer: auth.token,
    json: input,
  })
}

export const updateConversationMessageAttachments = async (
  conversationId: string,
  messageId: string,
  attachments: FileAttachment[],
  auth: StoredAuth | null = loadAuth()
): Promise<void> => {
  if (!canSyncConversations(auth)) {
    return
  }
  await request<{ updated: boolean }>(
    auth.server,
    `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/attachments`,
    {
      method: 'PUT',
      bearer: auth.token,
      json: { attachments },
    }
  )
}

export const deleteConversation = async (
  id: string,
  auth: StoredAuth | null = loadAuth()
): Promise<DeleteConversationResponse> => {
  if (!canSyncConversations(auth)) {
    return { id, deleted: true }
  }
  return request<DeleteConversationResponse>(
    auth.server,
    `/api/conversations/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      bearer: auth.token,
    }
  )
}

export const searchConversations = async (
  query: string,
  options?: { limit?: number; signal?: AbortSignal; auth?: StoredAuth | null }
): Promise<ConversationSearchItem[]> => {
  const trimmed = query.trim()
  if (!trimmed) {
    return []
  }
  const auth = options?.auth !== undefined ? options.auth : loadAuth()
  if (!canSyncConversations(auth)) {
    return []
  }
  const params = new URLSearchParams({ q: trimmed })
  const limit = options?.limit ?? 30
  if (Number.isFinite(limit) && limit > 0) {
    params.set('limit', String(Math.min(100, Math.floor(limit))))
  }
  const data = await request<ConversationSearchResponse>(
    auth.server,
    `/api/conversations/search?${params.toString()}`,
    {
      method: 'GET',
      bearer: auth.token,
      signal: options?.signal,
    }
  )
  return Array.isArray(data?.items) ? data.items : []
}

export const importConversationsBatch = async (
  input: ImportConversationsBatchInput,
  auth: StoredAuth | null = loadAuth()
): Promise<ImportConversationsResponse> => {
  if (!canSyncConversations(auth)) {
    const items: ConversationDTO[] = input.conversations.map((item) => ({
      id: item.id,
      title: item.title,
      model: item.model,
      system_prompt: item.system_prompt,
      is_pinned: Boolean(item.is_pinned),
      created_at: item.created_at,
      updated_at: item.updated_at,
    }))
    return { imported: items.length, items }
  }
  const data = await request<ImportConversationsResponse>(auth.server, '/api/conversations/import', {
    method: 'POST',
    bearer: auth.token,
    json: input,
  })
  return {
    imported: typeof data?.imported === 'number' ? data.imported : 0,
    items: Array.isArray(data?.items) ? data.items : [],
  }
}
