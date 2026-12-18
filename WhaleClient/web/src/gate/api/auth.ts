import { authorizeWeChat } from "./wechat.js";
/**
 * 密码登录使用服务端会话。微信扫码使用服务端会话。
 */
import { translate } from "../../demo/i18n/index.js";
import { ensureApiKey, forgetApiKey } from "./chat.js";
import {
  ApiError,
  AUTH_STORAGE_KEY,
  SESSION_HEADER,
  clearExpiredAuth,
  handleUnauthorizedResponse,
  normalizeServer,
  request,
  requestRaw,
} from "./http.js";

export { AUTH_STORAGE_KEY } from "./http.js";

/** usage:read、wallet:read 给用量与余额页用 */
export const PAT_SCOPES = [
  "api_key:read",
  "api_key:reveal",
  "api_key:write",
  "profile:read",
  "profile:write",
  "usage:read",
  "wallet:read",
  "wallet:write",
  "account_security:write",
];
const PAT_LIFETIME_SECONDS = 90 * 24 * 3600;

export type AuthUser = {
  email?: string;
  phone?: string;
  wechat_openid?: string;
  has_password?: boolean;
  initial_wechat_email_binding?: boolean;
  username_next_change_at?: string | null;
  compliance?: {
    email_verified: boolean;
    phone_verified: boolean;
    requires_phone_binding: boolean;
  };
  id?: number;
  username?: string;
  display_name?: string;
  avatar?: string;
  quota?: number;
};

export type StoredAuth = {
  server: string;
  token: string;
  expiresAt: number;
  user?: AuthUser;
  /** 没有长期令牌，只缓存了 API Key（见 keyOnlyAuth）：能聊天，不能调管理接口 */
  keyOnly?: boolean;
  /** PAT 的权限；旧版本登录保存的凭证没有这个字段 */
  scopes?: string[];
  /** 密码登录只持久化会话标识，Bearer 保留在内存中 */
  sessionId?: string;
};

/** 旧凭证不记录 scopes，一律视为没有，需要重新登录换新 PAT */
export const hasScope = (auth: StoredAuth, scope: string): boolean =>
  Boolean(auth.scopes?.includes(scope));

export const USER_STORAGE_KEY = "whaleclient:user";
export const DEMO_API_KEY_STORAGE = "chat-demo:api-key";

const pickAuthUser = (raw: AuthUser | null | undefined): AuthUser | undefined => {
  if (!raw) return undefined;
  const user: AuthUser = {};
  if (typeof raw.email === "string" && raw.email.trim()) user.email = raw.email.trim();
  if (typeof raw.phone === "string" && raw.phone.trim()) user.phone = raw.phone.trim();
  if (raw.compliance) user.compliance = raw.compliance;
  if (typeof raw.has_password === "boolean") user.has_password = raw.has_password;
  if (typeof raw.initial_wechat_email_binding === "boolean")
    user.initial_wechat_email_binding = raw.initial_wechat_email_binding;
  if (typeof raw.wechat_openid === "string") user.wechat_openid = raw.wechat_openid;
  if (typeof raw.id === "number" && Number.isFinite(raw.id) && raw.id > 0) user.id = raw.id;
  if (typeof raw.username === "string" && raw.username.trim()) user.username = raw.username.trim();
  if (typeof raw.avatar === "string") user.avatar = raw.avatar;
  if (typeof raw.quota === "number" && Number.isFinite(raw.quota)) user.quota = raw.quota;
  if (typeof raw.username_next_change_at === "string" || raw.username_next_change_at === null) {
    user.username_next_change_at = raw.username_next_change_at;
  }
  if (typeof raw.display_name === "string" && raw.display_name.trim()) {
    user.display_name = raw.display_name.trim();
  }
  return Object.keys(user).length > 0 ? user : undefined;
};

const readStoredAuth = (): StoredAuth | null => {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredAuth) : null;
  } catch {
    return null;
  }
};

type BrowserSession = { server: string; sid: string; token: string; expiresAt: number };
let browserSession: BrowserSession | undefined;
let refreshing: { server: string; sid: string; promise: Promise<BrowserSession> } | undefined;

const matchesSession = (auth: StoredAuth | null, server: string, sid: string): boolean =>
  auth?.server === server && auth.sessionId === sid;

export const loadAuth = (): StoredAuth | null => {
  const auth = readStoredAuth();
  if (
    auth?.sessionId &&
    (!browserSession || !matchesSession(auth, browserSession.server, browserSession.sid))
  ) {
    return null;
  }
  return auth;
};

export const saveAuth = (auth: StoredAuth): void => {
  if (!auth.sessionId) browserSession = undefined;
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify(auth.sessionId ? { ...auth, token: "" } : auth),
  );
};

/** 合并更新本地凭证中的用户元数据（保留稳定 id，供分库与展示使用） */
export const updateAuthUser = (patch: AuthUser): StoredAuth | null => {
  const current = loadAuth();
  if (!current) return null;
  const merged = pickAuthUser({ ...current.user, ...patch });
  const next: StoredAuth = { ...current, user: merged };
  saveAuth(next);
  return next;
};

export const clearAuth = (): void => {
  browserSession = undefined;
  localStorage.removeItem(AUTH_STORAGE_KEY);
  // 头像缓存跟账号走，换账号登录不能沿用上一个人的
  localStorage.removeItem(AVATAR_KEY);
};

type EncryptionKey = { enabled: boolean; kid?: string; public_key?: string };

/** 服务端开启密码加密时用 RSA-OAEP 加密；否则明文，靠 HTTPS 保护 */
const encryptPassword = async (
  server: string,
  password: string,
): Promise<Record<string, string>> => {
  const key = await request<EncryptionKey>(server, "/api/user/login/encryption-key", {
    method: "GET",
  });
  if (!key?.enabled || !key.kid || !key.public_key) {
    return { password };
  }
  const pem = key.public_key;
  const base64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    der,
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const cipher = await crypto.subtle.encrypt(
    { name: "RSA-OAEP" },
    cryptoKey,
    new TextEncoder().encode(password),
  );
  return {
    password_encrypted: btoa(String.fromCharCode(...new Uint8Array(cipher))),
    encryption_key_id: key.kid,
  };
};

type LoginResponse = {
  access_token?: string;
  access_expires_at?: number;
  session?: { sid: string };
  require_verification?: boolean;
  flow_token?: string;
  methods?: { method: string; available: boolean }[];
  user?: AuthUser;
};

const sessionFromResponse = (server: string, result: LoginResponse): BrowserSession => {
  const { access_token: token, access_expires_at: expiresAt, session } = result;
  if (
    !token ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= 0 ||
    !session?.sid
  ) {
    throw new ApiError(translate("accountSessionInvalid"));
  }
  return { server, sid: session.sid, token, expiresAt };
};

const refreshBrowserSession = (server: string, sid: string): Promise<BrowserSession> => {
  if (refreshing?.server === server && refreshing.sid === sid) return refreshing.promise;
  const refresh = async () => {
    try {
      if (!matchesSession(readStoredAuth(), server, sid) || server !== location.origin) {
        throw new ApiError(translate("accountSessionExpired"), 401);
      }
      const result = await request<LoginResponse>(server, "/api/user/auth/refresh", {
        method: "POST",
        credentials: "same-origin",
        headers: { [SESSION_HEADER]: sid },
      });
      const next = sessionFromResponse(server, result);
      if (next.sid !== sid || !matchesSession(readStoredAuth(), server, sid)) {
        throw new ApiError(translate("accountSessionExpired"), 401);
      }
      browserSession = next;
      if (result.user) updateAuthUser(result.user);
      return next;
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 409) &&
        matchesSession(readStoredAuth(), server, sid)
      ) {
        browserSession = undefined;
        clearExpiredAuth();
      }
      throw error;
    }
  };
  const locks = globalThis.navigator?.locks;
  const promise = (
    locks ? locks.request("whaleclient:session-refresh", refresh) : refresh()
  ).finally(() => {
    if (refreshing?.promise === promise) refreshing = undefined;
  });
  refreshing = { server, sid, promise };
  return promise;
};

export const hasSavedBrowserSession = (): boolean => Boolean(readStoredAuth()?.sessionId);

export const restoreBrowserAuth = async (): Promise<StoredAuth | null> => {
  const stored = readStoredAuth();
  if (!stored?.sessionId) return stored;
  try {
    await refreshBrowserSession(stored.server, stored.sessionId);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 409)) return null;
    throw error;
  }
  return loadAuth();
};

const authBearer = async ({ server, sessionId, token }: StoredAuth): Promise<string> => {
  if (!sessionId) return token;
  if (!matchesSession(readStoredAuth(), server, sessionId)) {
    throw new ApiError(translate("accountSessionExpired"), 401);
  }
  if (
    browserSession?.server === server &&
    browserSession.sid === sessionId &&
    browserSession.expiresAt > Date.now() / 1000 + 10
  ) {
    return browserSession.token;
  }
  return (await refreshBrowserSession(server, sessionId)).token;
};

const handleAuthFailure = (auth: StoredAuth, bearer: string, status?: number): void => {
  if (status !== 401) return;
  if (!auth.sessionId) {
    handleUnauthorizedResponse(status, bearer);
  } else if (
    browserSession?.token === bearer &&
    matchesSession(readStoredAuth(), auth.server, auth.sessionId)
  ) {
    browserSession = undefined;
    clearExpiredAuth();
  }
};

export const requestWithAuth = async <T>(
  auth: StoredAuth,
  path: string,
  init?: RequestInit & { json?: unknown },
): Promise<T> => {
  const bearer = auth.sessionId ? await authBearer(auth) : auth.token;
  try {
    return await request<T>(auth.server, path, { ...init, bearer, skipUnauthorizedHandler: true });
  } catch (error) {
    if (error instanceof ApiError) handleAuthFailure(auth, bearer, error.status);
    throw error;
  }
};

export const requestRawWithAuth = async (
  auth: StoredAuth,
  path: string,
  init: RequestInit,
): Promise<Response> => {
  const bearer = auth.sessionId ? await authBearer(auth) : auth.token;
  const response = await requestRaw(auth.server, path, { ...init, bearer });
  handleAuthFailure(auth, bearer, response.status);
  return response;
};

/** 拿到临时会话、还没换成长期令牌时的中间状态 */
export type PendingSession = { server: string; sessionToken: string; user?: AuthUser };
type AuthMode = "wechat-oauth" | "password" | "wechat";

/**
 * 登录的下一步：
 * - done：已登录
 * - loginCode：账号开了两步验证，登录本身要验证码
 * - stepUpCode：创建长期令牌要再验证一次。method 为 2fa 时输入新的两步验证码；
 *   为 wechat 时（纯微信账号）在公众号再获取一个验证码。同一个验证码都不能重复用
 */
export type LoginStep =
  | { kind: "done"; auth: StoredAuth }
  | { kind: "loginCode"; flowToken: string; authMode: AuthMode }
  | { kind: "stepUpCode"; pending: PendingSession; method: StepUpMethod };

/** 服务端开启 Turnstile 时，new-api 从查询参数 turnstile 读取 token */
const withTurnstile = (path: string, turnstile?: string): string =>
  turnstile ? `${path}?turnstile=${encodeURIComponent(turnstile)}` : path;

export const login = async (
  rawServer: string,
  username: string,
  password: string,
  turnstile?: string,
  captcha?: CaptchaProof,
): Promise<LoginStep> => {
  const server = normalizeServer(rawServer);
  const passwordBody = await encryptPassword(server, password);
  const result = await request<LoginResponse>(server, withTurnstile("/api/auth/login", turnstile), {
    method: "POST",
    credentials: "same-origin",
    json: { identifier: username, ...passwordBody, ...captcha },
  });
  return afterLogin(server, result, "password");
};

/** 微信公众号验证码登录：用户关注公众号并回复「验证码」拿到 code；首次登录会自动注册 */
export const wechatLogin = async (rawServer: string, code: string): Promise<LoginStep> => {
  const server = normalizeServer(rawServer);
  const result = await request<LoginResponse>(
    server,
    `/api/auth/wechat/callback?code=${encodeURIComponent(code)}`,
    {
      credentials: "same-origin",
      method: "GET",
    },
  );
  return afterLogin(server, result, "wechat");
};

export const submitLoginCode = async (
  rawServer: string,
  flowToken: string,
  code: string,
  authMode: AuthMode,
): Promise<LoginStep> => {
  const server = normalizeServer(rawServer);
  const result = await request<LoginResponse>(server, "/api/user/login/verify", {
    method: "POST",
    credentials: "same-origin",
    json: { flow_token: flowToken, method: "2fa", code },
  });
  return afterLogin(server, result, authMode);
};

export type StepUpMethod = "2fa" | "wechat";

export const submitStepUpCode = async (
  pending: PendingSession,
  method: StepUpMethod,
  code: string,
): Promise<StoredAuth> => createAccessToken(pending, { method, code });

const afterLogin = async (
  server: string,
  result: LoginResponse,
  authMode: AuthMode,
): Promise<LoginStep> => {
  if (result.require_verification) {
    if (!result.flow_token) throw new ApiError("登录响应缺少 flow_token");
    if (!(result.methods ?? []).some((m) => m.method === "2fa" && m.available)) {
      throw new ApiError("该账号需要 Passkey 验证登录，暂不支持，请先在网页控制台启用两步验证");
    }
    return { kind: "loginCode", flowToken: result.flow_token, authMode };
  }
  if (!result.access_token) throw new ApiError("登录响应缺少 access_token");
  const user = pickAuthUser(result.user);
  if (
    authMode === "password" ||
    authMode === "wechat-oauth" ||
    user?.compliance?.requires_phone_binding
  ) {
    const session = sessionFromResponse(server, result);
    const auth: StoredAuth = {
      server,
      token: "",
      expiresAt: session.expiresAt,
      sessionId: session.sid,
      user,
    };
    resetAccountCaches();
    browserSession = session;
    saveAuth(auth);
    return { kind: "done", auth };
  }
  return exchangeSession({ server, sessionToken: result.access_token, user });
};

/**
 * 用临时会话（15 分钟）换长期令牌（PAT）。创建 PAT 需要一次安全验证：
 * 根据服务端提供的方法，使用 2FA 或公众号验证码验证。
 * 没有可用验证方法时，用临时会话直接取 API Key，只能聊天。
 */
const exchangeSession = async (pending: PendingSession): Promise<LoginStep> => {
  const requirements = await request<{
    methods: { method: string; available: boolean }[];
    oauth_providers?: { slug: string }[];
  }>(pending.server, "/api/verify/methods?scope=access_token.generate", {
    method: "GET",
    bearer: pending.sessionToken,
  });
  const available = new Set(
    (requirements.methods ?? []).filter((m) => m.available).map((m) => m.method),
  );
  if (available.has("2fa")) {
    return { kind: "stepUpCode", pending, method: "2fa" };
  }
  // 纯微信账号（没有密码、2FA、Passkey）用新的公众号验证码授权
  if (available.has("wechat")) {
    return { kind: "stepUpCode", pending, method: "wechat" };
  }
  return { kind: "done", auth: await keyOnlyAuth(pending) };
};

const resolvePendingUser = async (pending: PendingSession): Promise<AuthUser | undefined> => {
  if (
    typeof pending.user?.id === "number" &&
    Number.isFinite(pending.user.id) &&
    pending.user.id > 0
  ) {
    return pending.user;
  }
  const fetched = await fetchSelf({
    server: pending.server,
    token: pending.sessionToken,
    expiresAt: 0,
  }).catch(() => undefined);
  return pickAuthUser({ ...pending.user, ...fetched });
};

const resetAccountCaches = (): void => {
  forgetApiKey();
  localStorage.removeItem(AVATAR_KEY);
  localStorage.removeItem(USER_STORAGE_KEY);
  localStorage.removeItem(DEMO_API_KEY_STORAGE);
};

const createAccessToken = async (
  pending: PendingSession,
  verification: Record<string, unknown>,
): Promise<StoredAuth> => {
  const { server, sessionToken } = pending;
  // 安全证明绑定了这组 scopes 和过期时间，两个请求必须一致
  const scopes = [...PAT_SCOPES].sort();
  const expiresAt = Math.floor(Date.now() / 1000) + PAT_LIFETIME_SECONDS;
  const context = { scopes, expires_at: expiresAt };

  const proof = await request<{ proof_token: string }>(server, "/api/verify", {
    method: "POST",
    bearer: sessionToken,
    json: { scope: "access_token.generate", context, ...verification },
  });

  const created = await request<{ token: string; item?: { scopes?: string[] } }>(
    server,
    "/api/user/access_tokens",
    {
      method: "POST",
      bearer: sessionToken,
      headers: { "X-Security-Proof": proof.proof_token },
      json: {
        name: `小虎鲸 Web · ${navigator.platform || "browser"}`,
        scopes,
        expires_at: expiresAt,
      },
    },
  );

  const user = await resolvePendingUser(pending);
  await endSession(pending);
  resetAccountCaches();
  const grantedScopes =
    Array.isArray(created.item?.scopes) && created.item.scopes.length > 0
      ? created.item.scopes
      : scopes;
  const auth: StoredAuth = { server, token: created.token, expiresAt, scopes: grantedScopes, user };
  saveAuth(auth);
  if (user?.username) {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify({ username: user.username }));
  }
  return auth;
};

/** 无法创建 PAT 时，趁临时会话还有效取到 API Key 与用户标识并缓存，然后注销会话 */
const keyOnlyAuth = async (pending: PendingSession): Promise<StoredAuth> => {
  resetAccountCaches();
  const user = await resolvePendingUser(pending);
  await ensureApiKey({ server: pending.server, token: pending.sessionToken, expiresAt: 0, user });
  await endSession(pending);
  const auth: StoredAuth = { server: pending.server, token: "", expiresAt: 0, keyOnly: true, user };
  saveAuth(auth);
  if (user?.username) {
    localStorage.setItem(USER_STORAGE_KEY, JSON.stringify({ username: user.username }));
  }
  return auth;
};

const endSession = async ({ server, sessionToken }: PendingSession): Promise<void> => {
  await request(server, "/api/user/auth/logout", {
    method: "POST",
    bearer: sessionToken,
  }).catch(() => undefined);
};

/** 退出登录时撤销当前会话或设备 PAT */
export const revokeSessionOnSignOut = async (): Promise<void> => {
  const auth = readStoredAuth();
  if (!auth?.server || auth.token === "demo" || auth.keyOnly) return;
  const { server, sessionId } = auth;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    if (sessionId) {
      const current = browserSession;
      const bearer =
        current?.server === server && current.sid === sessionId ? current.token : undefined;
      const logout = () =>
        request(server, "/api/user/auth/logout", {
          method: "POST",
          bearer,
          credentials: "same-origin",
          headers: { [SESSION_HEADER]: sessionId },
          signal: controller.signal,
          skipUnauthorizedHandler: true,
        });
      const locks = globalThis.navigator?.locks;
      await (
        locks
          ? locks.request("whaleclient:session-refresh", { signal: controller.signal }, logout)
          : logout()
      ).catch(() => undefined);
      return;
    }
    await Promise.allSettled([
      request(auth.server, "/api/user/access_tokens/current", {
        method: "DELETE",
        bearer: auth.token,
        signal: controller.signal,
        skipUnauthorizedHandler: true,
      }),
      request(auth.server, "/api/user/auth/logout", {
        method: "POST",
        bearer: auth.token,
        signal: controller.signal,
        skipUnauthorizedHandler: true,
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const profilesInFlight = new Map<string, Promise<AuthUser | undefined>>();

export const fetchSelf = (auth: StoredAuth): Promise<AuthUser | undefined> => {
  if (auth.keyOnly) return Promise.resolve(undefined);
  const identity = JSON.stringify([auth.server, auth.sessionId ?? auth.token]);
  const pending = profilesInFlight.get(identity);
  if (pending) return pending;
  const request = requestWithAuth<AuthUser | undefined>(auth, "/api/user/self").finally(() => {
    profilesInFlight.delete(identity);
  });
  profilesInFlight.set(identity, request);
  return request;
};

export type ServerStatus = {
  sms_enabled?: boolean;
  email_register_enabled: boolean;
  captcha_enabled: boolean;
  wechat_mode: "disabled" | "coming_soon" | "enabled";
  wechat_provider?: string;
  turnstile_check?: boolean;
  turnstile_site_key?: string;
};

export type CaptchaProof = { captcha_id: string; captcha_code: string };
export type Captcha = { captcha_id: string; image: string };

export const fetchStatus = async (
  rawServer: string,
  signal: AbortSignal,
): Promise<ServerStatus> => {
  const status = await request<ServerStatus>(normalizeServer(rawServer), "/api/auth/capabilities", {
    cache: "no-store",
    signal,
  });
  if (
    typeof status?.email_register_enabled !== "boolean" ||
    typeof status.captcha_enabled !== "boolean" ||
    !["disabled", "coming_soon", "enabled"].includes(status.wechat_mode)
  ) {
    throw new ApiError(translate("whaleAuthUnavailable"));
  }
  return status;
};

export const registerAccount = async (
  rawServer: string,
  input: {
    email: string;
    email_code: string;
    password: string;
    invite_code: string;
    agreed_terms: boolean;
  },
  turnstile?: string,
): Promise<LoginStep> => {
  const server = normalizeServer(rawServer);
  const result = await request<LoginResponse>(
    server,
    withTurnstile("/api/auth/register", turnstile),
    {
      method: "POST",
      credentials: "same-origin",
      json: input,
    },
  );
  return afterLogin(server, result, "password");
};

export const wechatOAuth = async (server: string, _direct = true) =>
  afterLogin(server, await authorizeWeChat<LoginResponse>(server), "wechat-oauth");

export const updateUsername = (auth: StoredAuth, username: string) =>
  requestWithAuth<AuthUser>(auth, "/api/user/username", { method: "PATCH", json: { username } });

/** 修改或首次设置密码：先用安全验证拿凭证，再提交新密码 */
export const changePassword = async (
  auth: StoredAuth,
  currentPassword: string,
  newPassword: string,
  options: { hasPassword?: boolean; code?: string; wechatCode?: string; skipProof?: boolean } = {},
): Promise<void> => {
  const hasPassword = options.hasPassword ?? true;
  const scope = hasPassword ? "account.password.change" : "account.password.set";
  const token = options.skipProof
    ? ""
    : await verifyAccountOperation(
        auth,
        scope,
        {},
        currentPassword,
        options.code ?? "",
        options.wechatCode ?? "",
      );
  const result = await requestWithAuth<LoginResponse>(auth, "/api/user/self", {
    method: "PUT",
    json: hasPassword
      ? { password: newPassword, original_password: currentPassword }
      : { password: newPassword },
    headers: { "X-Security-Proof": token },
  });
  if (
    auth.sessionId &&
    result?.access_token &&
    matchesSession(readStoredAuth(), auth.server, auth.sessionId)
  ) {
    const rotated = sessionFromResponse(auth.server, result);
    if (rotated.sid === auth.sessionId) browserSession = rotated;
  }
  updateAuthUser({ has_password: true });
};

/** 上传头像到服务端，返回头像路径 */
export const uploadAvatar = async (auth: StoredAuth, file: File): Promise<string> => {
  const form = new FormData();
  form.append("file", file);
  const res = await requestRawWithAuth(auth, "/api/user/avatar", {
    method: "POST",
    body: form,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.success === false) {
    throw new Error(body?.message || `HTTP ${res.status}`);
  }
  return body?.data?.avatar as string;
};

/** 本地头像缓存（服务端路径或 dataURL） */
const AVATAR_KEY = "whaleclient:avatar";

/** 服务端返回的是 /avatars/... 相对路径，要拼上后端地址；客户端页面和后端不同源（开发服务器、APK 内 file://） */
export const readAvatar = (): string | null => {
  try {
    const value = localStorage.getItem(AVATAR_KEY);
    if (!value?.startsWith("/")) return value;
    const server = loadAuth()?.server;
    return server ? server + value : value;
  } catch {
    return null;
  }
};

export const saveAvatar = (dataUrl: string): void => {
  localStorage.setItem(AVATAR_KEY, dataUrl);
};

export type VerificationMethod = { method: string; available: boolean; reason?: string };
export type VerificationRequirements = {
  methods: VerificationMethod[];
  oauth_providers?: { slug: string; name?: string }[];
  password_encryption_enabled?: boolean;
};

export const fetchVerificationRequirements = (auth: StoredAuth, scope: string) =>
  requestWithAuth<VerificationRequirements>(
    auth,
    "/api/verify/methods?" + new URLSearchParams({ scope }),
  );

export type AccountEmailBinding = {
  flow_token: string;
  email: string;
  current_email?: string;
  old_email_required: boolean;
  expires_at: number;
  resend_at: number;
  notification_warning: boolean;
};

const ACCOUNT_EMAIL_BIND_SCOPE = "account.binding.bind";

export const startEmailBinding = async (
  auth: StoredAuth,
  email: string,
  verification: { password?: string; code?: string; wechatCode?: string; skipProof?: boolean },
): Promise<AccountEmailBinding> => {
  const headers: Record<string, string> = {};
  if (!verification.skipProof) {
    const proof = await verifyAccountOperation(
      auth,
      ACCOUNT_EMAIL_BIND_SCOPE,
      { provider: "email", email },
      verification.password ?? "",
      verification.code ?? "",
      verification.wechatCode ?? "",
    );
    headers["X-Security-Proof"] = proof;
  }
  return requestWithAuth<AccountEmailBinding>(auth, "/api/oauth/email/bind/start", {
    method: "POST",
    json: { email },
    headers,
  });
};

export const resendEmailBinding = (
  auth: StoredAuth,
  flowToken: string,
): Promise<AccountEmailBinding> =>
  requestWithAuth<AccountEmailBinding>(auth, "/api/oauth/email/bind/resend", {
    method: "POST",
    json: { flow_token: flowToken },
  });

export const finishEmailBinding = (
  auth: StoredAuth,
  flowToken: string,
  newCode: string,
  oldCode: string,
): Promise<{ notification_warning: boolean }> =>
  requestWithAuth(auth, "/api/oauth/email/bind", {
    method: "POST",
    json: { flow_token: flowToken, new_code: newCode, old_code: oldCode },
  });

export type AccountVerificationMethod = "2fa" | "password" | "wechat" | "oauth";

export const pickAccountVerificationMethod = (
  auth: StoredAuth,
  requirements: VerificationRequirements,
): AccountVerificationMethod | null => {
  const methods = new Set(
    requirements.methods.filter((item) => item.available).map((item) => item.method),
  );
  if (methods.has("oauth") && auth.user?.wechat_openid) return "oauth";
  if (methods.has("2fa")) return "2fa";
  if (methods.has("wechat")) return "wechat";
  if (methods.has("password")) return "password";
  return null;
};

export const fetchAccountVerificationMethod = async (
  auth: StoredAuth,
  scope: string,
): Promise<AccountVerificationMethod | null> => {
  const requirements = await fetchVerificationRequirements(auth, scope);
  return pickAccountVerificationMethod(auth, requirements);
};

export const verifyAccountOperation = async (
  auth: StoredAuth,
  scope: string,
  context: unknown,
  password: string,
  code: string,
  wechatCode = "",
): Promise<string> => {
  const requirements = await fetchVerificationRequirements(auth, scope);
  const method = pickAccountVerificationMethod(auth, requirements);
  if (method === "oauth") {
    const bearer = auth.sessionId ? await authBearer(auth) : auth.token;
    return (await authorizeWeChat<{ proof_token: string }>(auth.server, { bearer, scope, context }))
      .proof_token;
  }
  if (!method) {
    throw new ApiError(translate("accountVerificationUnavailable"));
  }
  const input =
    method === "2fa"
      ? { method: "2fa", code }
      : method === "wechat"
        ? { method: "wechat", code: wechatCode }
        : { method: "password", ...(await encryptPassword(auth.server, password)) };
  const proof = await requestWithAuth<{ proof_token: string }>(auth, "/api/verify", {
    method: "POST",
    json: { scope, context, ...input },
  });
  return proof.proof_token;
};

export const bindWeChat = async (auth: StoredAuth, proof: string): Promise<void> => {
  const bearer = auth.sessionId ? await authBearer(auth) : auth.token;
  await authorizeWeChat(auth.server, { bearer, proof });
};

export const unbindLocalIdentity = (
  auth: StoredAuth,
  provider: "wechat",
  proof: string,
): Promise<unknown> =>
  requestWithAuth<unknown>(auth, `/api/auth/bindings/${provider}`, {
    method: "DELETE",
    headers: { "X-Security-Proof": proof },
  });

export const smsLogin = async (
  server: string,
  phone: string,
  code: string,
  terms: boolean,
): Promise<LoginStep> =>
  afterLogin(
    server,
    await request<LoginResponse>(server, "/api/auth/sms-login", {
      method: "POST",
      credentials: "same-origin",
      json: { phone, sms_code: code, scene: "login", agreed_terms: terms },
    }),
    "password",
  );
