/** 统一的 HTTP 封装：处理 new-api 的 {success, message, data} 包装 */
import { rateLimitMessage, translateServerMessage } from "./messages.js";

export const AUTH_EXPIRED_EVENT = "whaleclient:auth-expired";
export const AUTH_STORAGE_KEY = "whaleclient:auth";
export const SESSION_HEADER = "X-Auth-Session";
const STORED_AUTH_CLEANUP_KEYS = [
  AUTH_STORAGE_KEY,
  "whaleclient:avatar",
  "whaleclient:user",
  "whaleclient:apikey",
  "chat-demo:api-key",
];

export const handleUnauthorizedResponse = (
  status: number,
  bearer?: string,
  skipUnauthorizedHandler?: boolean,
): void => {
  if (skipUnauthorizedHandler || status !== 401 || !bearer || typeof localStorage === "undefined") {
    return;
  }
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { token?: string } | null;
    if (!parsed || parsed.token !== bearer) return;
  } catch {
    return;
  }
  clearExpiredAuth();
};

export const clearExpiredAuth = (): void => {
  for (const key of STORED_AUTH_CLEANUP_KEYS) {
    localStorage.removeItem(key);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
  }
};

export const PHONE_REQUIRED = "whaleclient:phone-required";
export const checkPhoneResponse = async (response: Response) => {
  if (response.status !== 403) return;
  const data = await response
    .clone()
    .json()
    .catch(() => null);
  if (data?.code === "PHONE_BINDING_REQUIRED") window.dispatchEvent(new Event(PHONE_REQUIRED));
};

export type ApiEnvelope<T> = {
  code?: string;
  success?: boolean;
  message?: string;
  data?: T;
  /** 后端错误的英文原文 key，用来翻译和判断是哪类错误 */
  message_key?: string;
  message_params?: Record<string, unknown>;
};

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** 后端的 message_key，界面据此把错误放到对应输入框下 */
    readonly key?: string,
    /** 429 响应携带的重试等待秒数 */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const parseRetryAfter = (value: string | null): number | undefined => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
};

/**
 * 把失败响应转成中文 ApiError。
 * 支付接口的失败是 {message: "error", data: 原文}，其他接口是 {success: false, message: 原文}。
 */
export const responseError = (response: Response, body: ApiEnvelope<unknown> | null): ApiError => {
  if (response.status === 429) {
    const original =
      body?.message === "error" && typeof body.data === "string" ? body.data : body?.message;
    const message =
      translateServerMessage(body?.message_key, body?.message_params) ||
      original ||
      rateLimitMessage(response.headers.get("Retry-After"));
    return new ApiError(
      message,
      429,
      body?.code ?? body?.message_key,
      parseRetryAfter(response.headers.get("Retry-After")),
    );
  }
  const original =
    body?.message === "error" && typeof body.data === "string" ? body.data : body?.message;
  const fallback = response.status === 401 ? "登录已过期，请重新登录" : `HTTP ${response.status}`;
  const message =
    translateServerMessage(body?.message_key, body?.message_params) || original || fallback;
  return new ApiError(message, response.status, body?.code ?? body?.message_key);
};

export const normalizeServer = (input: string): string => {
  const raw = input.trim();
  // 留空 = 与页面同源（走自带代理）
  if (!raw) return location.origin;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, "");
};

export const request = async <T>(
  server: string,
  path: string,
  init: RequestInit & { bearer?: string; json?: unknown; skipUnauthorizedHandler?: boolean } = {},
): Promise<T> => {
  const { bearer, json, headers, skipUnauthorizedHandler, ...rest } = init;
  const finalHeaders = new Headers(headers);
  if (json !== undefined) finalHeaders.set("Content-Type", "application/json");
  if (bearer) finalHeaders.set("Authorization", `Bearer ${bearer}`);

  const timeout = AbortSignal.timeout(30000);
  const signal = rest.signal ? AbortSignal.any([rest.signal, timeout]) : timeout;
  let response: Response;
  try {
    // 只有会话端点显式启用 Cookie，业务接口仍用 Bearer。
    response = await fetch(`${server}${path}`, {
      ...rest,
      signal,
      credentials: rest.credentials ?? "omit",
      headers: finalHeaders,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  } catch (error) {
    throw new ApiError(`连不上服务器：${(error as Error).message}`);
  }

  await checkPhoneResponse(response);
  const text = await response.text();
  let body: ApiEnvelope<T> | null = null;
  try {
    body = text ? (JSON.parse(text) as ApiEnvelope<T>) : null;
  } catch {
    if (response.status === 429) throw responseError(response, null);
    handleUnauthorizedResponse(response.status, bearer, skipUnauthorizedHandler);
    throw new ApiError(text.slice(0, 200) || `HTTP ${response.status}`, response.status);
  }

  if (!response.ok || body?.success === false) {
    if (response.status === 429) throw responseError(response, body);
    handleUnauthorizedResponse(response.status, bearer, skipUnauthorizedHandler);
    const translated = translateServerMessage(body?.message_key, body?.message_params);
    const fallback =
      response.status === 401
        ? bearer
          ? "登录已过期，请重新登录"
          : "用户名或密码不正确"
        : response.status >= 500
          ? "服务暂时不可用，请稍后再试"
          : `HTTP ${response.status}`;
    throw new ApiError(
      translated || body?.message || fallback,
      response.status,
      body?.code ?? body?.message_key,
    );
  }
  return (body?.data ?? (body as unknown)) as T;
};

export const requestRaw = async (
  server: string,
  path: string,
  init: RequestInit & { bearer?: string } = {},
): Promise<Response> => {
  const headers = new Headers(init.headers);
  if (init.bearer) headers.set("Authorization", `Bearer ${init.bearer}`);
  const response = await fetch(`${server}${path}`, { ...init, credentials: "omit", headers });
  await checkPhoneResponse(response);
  return response;
};
