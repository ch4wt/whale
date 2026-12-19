import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { App as DemoApp } from './demo/app/App.js'
import { isShareHashRoute, SharePreviewPage } from './demo/features/conv-share/index.js'
import { setupTheme } from './demo/app/theme.js'
import { ensureKatex } from './demo/services/markdown/katex.js'
import { setApiKey } from './demo/services/settings.js'
import { resetChatStore, sendMessage, useChatStore } from './demo/services/chat/store.js'
import { setDraftText } from './demo/services/chat/drafts.js'
import './demo/app/theme.css'
import './demo/app/global.css'

setupTheme()
ensureKatex()
import { ensureApiKey } from './gate/api/chat.js'
import { AUTH_EXPIRED_EVENT, ApiError, PHONE_REQUIRED } from './gate/api/http.js'
import {
  AUTH_STORAGE_KEY,
  DEMO_API_KEY_STORAGE,
  fetchSelf,
  hasSavedBrowserSession,
  loadAuth,
  restoreBrowserAuth,
  saveAvatar,
  updateAuthUser,
  type StoredAuth,
} from './gate/api/auth.js'
import { SIGN_OUT_EVENT, accountStorageScope, hasStableUserId, rememberUser, signOut } from './gate/session.js'
import { Landing } from './gate/views/Landing.js'
import { Usage } from './gate/views/Usage.js'
import { PhoneBinding } from './gate/views/PhoneBinding.js'
import { Login } from './gate/views/Login.js'
import { getLegalServer, LegalDocumentPage } from './demo/features/legal/LegalDocument.js'
import './gate/styles/app.css'

/** demo 的界面从 localStorage 读 Key；登录拿到 API Key 后写进去再渲染 */
const KEY_STORAGE = DEMO_API_KEY_STORAGE

/** 首页输入的句子带进会话并自动发送 */
const AutoSend = () => {
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const text = params.get('q')
    if (!text) return
    history.replaceState(null, '', `${location.pathname}#chat`)
    let fired = false
    const trySend = () => {
      if (fired || !useChatStore.getState().ready) return
      fired = true
      setDraftText(null, text)
      window.setTimeout(() => sendMessage(null), 0)
      unsubscribe()
    }
    const unsubscribe = useChatStore.subscribe(trySend)
    trySend()
    return () => unsubscribe()
  }, [])
  return null
}

const Root = () => {
  // 只有 #chat 才进会话；其他一律先看首页
  const [route, setRoute] = useState(() => location.hash)
  useEffect(() => {
    document.title = isShareHashRoute(route)
      ? '分享对话 - Whale Chat'
      : route === '#chat'
        ? 'Whale Chat'
        : route === '#billing'
          ? '账单'
          : route === '#usage'
            ? '用量与余额'
            : 'Whale Girl'
  }, [route])

  useEffect(() => {
    const onChange = () => setRoute(location.hash)
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  // #demo 只看界面，用假 Key，不发请求
  const demo = route === '#demo'
  const [auth, setAuth] = useState<StoredAuth | null>(() =>
    demo ? { server: location.origin, token: 'demo', expiresAt: 0 } : loadAuth()
  )
  const [key, setKey] = useState<string | null>(() => {
    const initial = demo ? 'sk-demo-preview' : auth ? localStorage.getItem(KEY_STORAGE) : null
    if (initial) setApiKey(initial)
    return initial
  })
  const [error, setError] = useState('')
  const [prepAttempt, setPrepAttempt] = useState(0)
  const [restoring, setRestoring] = useState(() => !demo && !auth && hasSavedBrowserSession())

  const [blocked, setBlocked] = useState(false)
  const mustBind = !demo && !!auth && (blocked || auth.user?.compliance?.requires_phone_binding === true)
  useEffect(() => {
    const requirePhone = () => setBlocked(true)
    window.addEventListener(PHONE_REQUIRED, requirePhone)
    return () => window.removeEventListener(PHONE_REQUIRED, requirePhone)
  }, [])
  const needsUserIdentity = Boolean(!demo && auth && !auth.keyOnly && !hasStableUserId(auth))
  const chatScope = demo ? 'demo' : accountStorageScope(auth)

  // 同标签页退出登录、登录凭证 401 失效，以及其他标签页切换/退出账号时，立即清理内存态与缓存
  useEffect(() => {
    const onSignOut = () => {
      resetChatStore()
      setApiKey(null)
    }
    const onAuthExpired = () => {
      resetChatStore()
      setApiKey(null)
      setKey(null)
      setError('')
      setBlocked(false)
      setAuth(null)
      setRestoring(false)
    }
    const onStorage = (event: StorageEvent) => {
      if (demo || (event.key !== AUTH_STORAGE_KEY && event.key !== null)) return
      const nextAuth = loadAuth()
      const restore = !nextAuth && hasSavedBrowserSession()
      setRestoring(restore)
      if (restore) setPrepAttempt((value) => value + 1)
      if (accountStorageScope(nextAuth) !== chatScope) {
        resetChatStore()
        setApiKey(null)
        setKey(null)
        setError('')
        setBlocked(false)
        setAuth(nextAuth)
        return
      }
      if (nextAuth?.token !== auth?.token || nextAuth?.sessionId !== auth?.sessionId) {
        resetChatStore()
        setApiKey(null)
        setKey(null)
        setError('')
        setBlocked(false)
        setAuth(nextAuth)
      }
    }
    window.addEventListener(SIGN_OUT_EVENT, onSignOut)
    window.addEventListener(AUTH_EXPIRED_EVENT, onAuthExpired)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(SIGN_OUT_EVENT, onSignOut)
      window.removeEventListener(AUTH_EXPIRED_EVENT, onAuthExpired)
      window.removeEventListener('storage', onStorage)
    }
  }, [auth?.token, auth?.sessionId, chatScope, demo])

  useEffect(() => {
    if (!restoring || demo) return
    let alive = true
    setError('')
    restoreBrowserAuth()
      .then((restored) => {
        if (!alive) return
        if (!restored) {
          setApiKey(null)
          setKey(null)
        }
        setAuth(restored)
        setRestoring(false)
      })
      .catch((err: Error) => {
        if (alive) setError(err.message)
      })
    return () => {
      alive = false
    }
  }, [demo, prepAttempt, restoring])

  useEffect(() => {
    if (mustBind || route !== '#chat' || !auth || (key && !needsUserIdentity)) return
    let alive = true
    setError('')
    ;(async () => {
      let resolvedAuth = auth
      if (!auth.keyOnly && (!hasStableUserId(auth) || !key)) {
        try {
          const self = await fetchSelf(auth)
          if (!alive) return
          if (self) {
            resolvedAuth = updateAuthUser(self) ?? { ...auth, user: { ...auth.user, ...self } }
            if (self.compliance?.requires_phone_binding) {
              setAuth(resolvedAuth)
              return
            }
            if (self.username) rememberUser(self.username)
            saveAvatar(self.avatar ?? '')
          }
        } catch (err) {
          if (!alive) return
          if (err instanceof ApiError && err.status === 401) {
            return
          }
          if (needsUserIdentity) {
            setError((err as Error).message)
            return
          }
        }
      }
      if (!alive) return
      if (needsUserIdentity && !hasStableUserId(resolvedAuth)) {
        setError('获取用户信息失败，请重新登录')
        return
      }
      const apiKey = key ?? (await ensureApiKey(resolvedAuth))
      if (!alive) return
      localStorage.setItem(KEY_STORAGE, apiKey)
      setApiKey(apiKey)
      if (resolvedAuth !== auth) {
        setAuth(resolvedAuth)
      }
      setKey(apiKey)
    })().catch((e) => alive && setError((e as Error).message))
    return () => {
      alive = false
    }
  }, [auth, key, needsUserIdentity, prepAttempt, route, mustBind])

  const handleLoginDone = (value: StoredAuth) => {
    resetChatStore()
    localStorage.removeItem(KEY_STORAGE)
    setApiKey(null)
    setKey(null)
    setError('')
    if (value.user?.username) {
      rememberUser(value.user.username)
    }
    setBlocked(false)
    setAuth(value)
  }

  if (mustBind && auth) return <PhoneBinding auth={auth} />

  if (isShareHashRoute(route)) {
    return <SharePreviewPage hash={route} />
  }

  if (route === '#chat' && auth && key && !needsUserIdentity) {
    return (
      <>
        <AutoSend />
        <DemoApp key={chatScope} />
      </>
    )
  }

  if ((route === '#chat' && auth) || (restoring && (route === '#chat' || route === '#usage' || route === '#billing'))) {
    return (
      <div className='login'>
        <div className='login-card'>
          <div className='brand'>
            <img className='brand-logo' src='brand-avatar.png' alt='' />
            <div className='brand-name'>小虎鲸</div>
          </div>
          {error ? (
            <>
              <div className='error'>{error}</div>
              <button type='button' className='primary' onClick={() => setPrepAttempt((value) => value + 1)}>
                重试
              </button>
              <button type='button' className='link-button' onClick={signOut}>
                重新登录
              </button>
            </>
          ) : (
            <div className='notice'>正在准备…</div>
          )}
        </div>
      </div>
    )
  }

  // 登录后停在用量或账单页，由该页加载资料。
  if (route === '#usage' || route === '#billing') {
    return auth ? (
      <Usage key={`${chatScope}:${auth.sessionId ?? auth.token}`} auth={auth} billingView={route === '#billing'} />
    ) : (
      <Login onDone={handleLoginDone} />
    )
  }

  // 首页：只要不在 #chat，就先看首页
  if (route !== '#chat') {
    return <Landing />
  }

  return <Login onDone={handleLoginDone} />
}

// Legal pages are public and do not restore or prepare an authenticated chat session.
const legalMatch = /^#legal\/(user-agreement|privacy-policy)(?:\?(.*))?$/.exec(location.hash)
const legalKind = legalMatch?.[1]
let legalPage = <Root />
if (legalKind === 'user-agreement' || legalKind === 'privacy-policy') {
  const server = new URLSearchParams(legalMatch?.[2]).get('server')
  const legalServer = server && /^https?:\/\//i.test(server) ? server : getLegalServer()
  legalPage = <LegalDocumentPage kind={legalKind} server={legalServer} />
}
createRoot(document.getElementById('root') as HTMLElement).render(legalPage)
