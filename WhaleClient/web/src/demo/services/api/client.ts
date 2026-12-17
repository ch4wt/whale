import {checkPhoneResponse} from '../../../gate/api/http.js'
import { translate, type TranslationMessage } from '../../i18n/index.js'
import type { FileAttachment } from '../chat/types.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type {
  ApiErrorBody,
  ChatModel,
  CreateMessageRequest,
  FileObject,
  FilePurpose,
  MessageStreamEvent,
} from './types.js'

/** 构建期 API 地址，默认 https://api.deepseek.com；本地开发支持开发服务器代理 */
export const API_ORIGIN = __API_ORIGIN__
/** Anthropic 兼容接口的前缀 */
const ANTHROPIC_BASE_URL = `${API_ORIGIN}/v1`
/** 引用 Files API 上传的图片、调用 Anthropic 兼容 Files API 时必须携带 */
const FILES_BETA = 'files-api-2025-04-14'

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number,
    readonly requestId?: string
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const isMessageBody = (value: unknown): value is { message: string } =>
  typeof value === 'object' &&
  value !== null &&
  'message' in value &&
  typeof (value as { message: unknown }).message === 'string'

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    } else if (isMessageBody(body) && body.message) {
      message = body.message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  const id =
    response.headers.get('x-oneapi-request-id') ??
    response.headers.get('x-ds-request-id') ??
    response.headers.get('x-request-id') ??
    /\(request[ _]id: ([\w-]+)\)/i.exec(message)?.[1]
  return new ApiError(
    kind,
    message,
    response.status,
    id && /^[\w-]{1,128}$/.test(id) ? id : undefined
  )
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    await checkPhoneResponse(response)
    throw await readErrorResponse(response)
  }
  return response
}

const anthropicHeaders = (apiKey: string, beta: boolean): Record<string, string> => ({
  // DeepSeek 兼容接口的鉴权方式，也可使用 Authorization: Bearer。
  'x-api-key': apiKey,
  // Files API 和通过 file_id 引用图片时必传；纯文本聊天无需携带。
  ...(beta ? { 'anthropic-beta': FILES_BETA } : {}),
})

/** 用 GET /models 校验 API Key（不产生费用） */
export const verifyApiKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  await request(`${API_ORIGIN}/v1/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
}

/**
 * POST /anthropic/v1/files 上传附件（不设过期时间，会话里的历史附件一直可用）。
 * purpose 为 null 时不传该字段（图片）；purpose 必须排在 file 之前。
 */
export const uploadFile = async (
  apiKey: string,
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  const form = new FormData()
  if (purpose) {
    form.append('purpose', purpose)
  }
  form.append('file', file)
  const response = await request(`${ANTHROPIC_BASE_URL}/files`, {
    method: 'POST',
    headers: {
      ...anthropicHeaders(apiKey, true),
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
    signal,
  })
  const raw = await response.text()
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    throw new ApiError('protocol', raw, response.status)
  }
  if (
    typeof body !== 'object' ||
    body === null ||
    !('id' in body) ||
    typeof body.id !== 'string' ||
    !body.id
  ) {
    throw new ApiError('protocol', raw, response.status)
  }
  return body as FileObject
}

/** GET /v1/files/{file_id}/content 下载已上传的附件原件 */
export const fetchFileContent = async (
  apiKey: string,
  fileId: string,
  signal?: AbortSignal
): Promise<Blob> => {
  const response = await request(
    `${ANTHROPIC_BASE_URL}/files/${encodeURIComponent(fileId)}/content`,
    {
      method: 'GET',
      signal,
      headers: {
        ...anthropicHeaders(apiKey, true),
        Authorization: `Bearer ${apiKey}`,
      },
    }
  )
  return response.blob()
}

/** DELETE /anthropic/v1/files/{file_id} */
export const deleteFile = async (
  apiKey: string,
  fileId: string,
  signal?: AbortSignal
): Promise<void> => {
  await request(`${ANTHROPIC_BASE_URL}/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    signal,
    headers: {
      ...anthropicHeaders(apiKey, true),
      Authorization: `Bearer ${apiKey}`,
    },
  })
}

const hasFile = (body: CreateMessageRequest) =>
  body.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

export type StreamSyncContext = {
  conversationId: string
  userMessageId: string
  assistantMessageId: string
  parentMessageId?: string | null
  attachments?: FileAttachment[]
  meta?: {
    model?: ChatModel | null
    thinking?: boolean
    search?: boolean
    latestReminder?: string
  }
}

/** UTF-8 安全 Base64 编码：支持中文文件名等非 Latin-1 字符，避免 btoa 抛 InvalidCharacterError。 */
export const encodeUtf8Base64 = (value: string): string => {
  const bytes = new TextEncoder().encode(value)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

/**
 * X-Message-Attachments 单头长度上限（Base64 字符数）。
 * 超过此阈值（如 75~600 张图片）时不再写入 HTTP 头，避免触发 Node/代理 431 Request Header Fields Too Large，
 * 改为流式结束后通过 PUT /api/conversations/:id/messages/:messageId/attachments 落库。
 */
export const MAX_ATTACHMENTS_HEADER_BYTES = 4096

export const hasOversizedAttachmentsHeader = (attachments?: FileAttachment[]): boolean => {
  if (!attachments || attachments.length === 0) return false
  return encodeUtf8Base64(JSON.stringify(attachments)).length > MAX_ATTACHMENTS_HEADER_BYTES
}

/** 生成 SSE 自动落库请求头；仅真实对话轮次携带，标题生成等辅助请求不传。 */
export const buildSyncHeaders = (syncContext?: StreamSyncContext): Record<string, string> => {
  if (!syncContext?.conversationId) {
    return {}
  }
  const headers: Record<string, string> = {
    'X-Conversation-Id': syncContext.conversationId,
    'X-User-Message-Id': syncContext.userMessageId,
    'X-Assistant-Message-Id': syncContext.assistantMessageId,
  }
  if (syncContext.parentMessageId) {
    headers['X-Parent-Message-Id'] = syncContext.parentMessageId
  }
  if (syncContext.attachments && syncContext.attachments.length > 0) {
    const encoded = encodeUtf8Base64(JSON.stringify(syncContext.attachments))
    if (encoded.length <= MAX_ATTACHMENTS_HEADER_BYTES) {
      headers['X-Message-Attachments'] = encoded
    }
  }
  if (syncContext.meta) {
    const metaPayload: Record<string, unknown> = {}
    if (syncContext.meta.model !== undefined) {
      metaPayload.model = syncContext.meta.model
    }
    if (syncContext.meta.thinking !== undefined) {
      metaPayload.thinking = syncContext.meta.thinking
    }
    if (syncContext.meta.search !== undefined) {
      metaPayload.search = syncContext.meta.search
    }
    if (syncContext.meta.latestReminder !== undefined) {
      metaPayload.latestReminder = syncContext.meta.latestReminder
    }
    if (Object.keys(metaPayload).length > 0) {
      headers['X-Message-Meta'] = encodeUtf8Base64(JSON.stringify(metaPayload))
    }
  }
  return headers
}

/**
 * POST /anthropic/v1/messages（stream: true），逐个产出流式事件，收到 message_stop 时结束。
 * ping、保活注释与无法解析的内容不产出；中止请求时抛出 signal 的 AbortError。
 */
export async function* streamMessage(
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal,
  syncContext?: StreamSyncContext
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(`${ANTHROPIC_BASE_URL}/messages`, {
    method: 'POST',
    headers: {
      ...anthropicHeaders(apiKey, hasFile(body)),
      ...buildSyncHeaders(syncContext),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}
