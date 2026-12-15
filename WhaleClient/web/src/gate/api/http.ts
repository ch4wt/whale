/** 统一的 HTTP 封装：处理 new-api 的 {success, message, data} 包装 */
import { rateLimitMessage, translateServerMessage } from './messages.js'

export const AUTH_EXPIRED_EVENT = 'whaleclient:auth-expired'
const AUTH_STORAGE_KEY = 'whaleclient:auth'
const STORED_AUTH_CLEANUP_KEYS = [
  AUTH_STORAGE_KEY,
  'whaleclient:avatar',
  'whaleclient:user',
  'whaleclient:apikey',
  'chat-demo:api-key',
]

export const handleUnauthorizedResponse = (
  status: number,
  bearer?: string,
  skipUnauthorizedHandler?: boolean
): void => {
  if (skipUnauthorizedHandler || status !== 401 || !bearer || typeof localStorage === 'undefined') {
    return
  }
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as { token?: string } | null
    if (!parsed || parsed.token !== bearer) return
    for (const key of STORED_AUTH_CLEANUP_KEYS) {
      localStorage.removeItem(key)
    }
  } catch {
    return
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT))
  }
}

export type ApiEnvelope<T> = {
  success?: boolean
  message?: string
  data?: T
  /** 后端错误的英文原文 key，用来翻译和判断是哪类错误 */
  message_key?: string
  message_params?: Record<string, unknown>
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** 后端的 message_key，界面据此把错误放到对应输入框下 */
    readonly key?: string
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * 把失败响应转成中文 ApiError。
 * 支付接口的失败是 {message: "error", data: 原文}，其他接口是 {success: false, message: 原文}。
 */
export const responseError = (response: Response, body: ApiEnvelope<unknown> | null): ApiError => {
  if (response.status === 429) return new ApiError(rateLimitMessage(response.headers.get('Retry-After')), 429)
  const original = body?.message === 'error' && typeof body.data === 'string' ? body.data : body?.message
  const fallback = response.status === 401 ? '登录已过期，请重新登录' : `HTTP ${response.status}`
  const message =
    translateServerMessage(body?.message_key, body?.message_params) || original || fallback
  return new ApiError(message, response.status, body?.message_key)
}

export const normalizeServer = (input: string): string => {
  const raw = input.trim()
  // 留空 = 与页面同源（走自带代理）
  if (!raw) return location.origin
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  return withScheme.replace(/\/+$/, '')
}

export const request = async <T>(
  server: string,
  path: string,
  init: RequestInit & { bearer?: string; json?: unknown; skipUnauthorizedHandler?: boolean } = {}
): Promise<T> => {
  const { bearer, json, headers, skipUnauthorizedHandler, ...rest } = init
  const finalHeaders = new Headers(headers)
  if (json !== undefined) finalHeaders.set('Content-Type', 'application/json')
  if (bearer) finalHeaders.set('Authorization', `Bearer ${bearer}`)

  let response: Response
  try {
    // 客户端只用 Bearer 令牌，不带 cookie：避免和后台管理端的会话 cookie 抢同一个域
    response = await fetch(`${server}${path}`, {
      ...rest,
      credentials: 'omit',
      headers: finalHeaders,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    })
  } catch (error) {
    throw new ApiError(`连不上服务器：${(error as Error).message}`)
  }

  const text = await response.text()
  let body: ApiEnvelope<T> | null = null
  try {
    body = text ? (JSON.parse(text) as ApiEnvelope<T>) : null
  } catch {
    if (response.status === 429) throw responseError(response, null)
    handleUnauthorizedResponse(response.status, bearer, skipUnauthorizedHandler)
    throw new ApiError(text.slice(0, 200) || `HTTP ${response.status}`, response.status)
  }

  if (!response.ok || body?.success === false) {
    if (response.status === 429) throw responseError(response, body)
    handleUnauthorizedResponse(response.status, bearer, skipUnauthorizedHandler)
    const translated = translateServerMessage(body?.message_key, body?.message_params)
    const fallback =
      response.status === 401
        ? bearer
          ? '登录已过期，请重新登录'
          : '用户名或密码不正确'
        : response.status >= 500
          ? '服务暂时不可用，请稍后再试'
          : `HTTP ${response.status}`
    throw new ApiError(translated || body?.message || fallback, response.status, body?.message_key)
  }
  return (body?.data ?? (body as unknown)) as T
}

export const requestRaw = async (
  server: string,
  path: string,
  init: RequestInit & { bearer?: string } = {}
): Promise<Response> => {
  const headers = new Headers(init.headers)
  if (init.bearer) headers.set('Authorization', `Bearer ${init.bearer}`)
  return fetch(`${server}${path}`, { ...init, credentials: 'omit', headers })
}
