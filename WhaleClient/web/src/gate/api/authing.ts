import { translate } from '../../demo/i18n/index.js'
import { request } from './http.js'

type Authorization = { provider?: string; flow_token: string; browser_secret: string; authorization_url: string }

export const authorizeAuthing = async <T>(
  server: string,
  operation?: { bearer: string; scope: string; context: unknown },
  wechat = false
): Promise<T> => {
  if (server !== location.origin || location.protocol !== 'https:') throw new Error(translate('authingFailed'))
  const popup = window.open('', '_blank', 'popup,width=520,height=720')
  if (!popup) throw new Error(translate('authingPopup'))
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 600000)
  const closed = setInterval(() => {
    if (popup.closed) controller.abort()
  }, 500)
  const signal = controller.signal
  try {
    const flow = wechat
      ? await request<Authorization>(server, '/api/auth/wechat/url')
      : await request<Authorization>(server, '/api/auth/authing/start?client=chat', {
          method: 'POST',
          signal,
          bearer: operation?.bearer,
          json: operation
            ? { intent: 'verify', scope: operation.scope, context: operation.context }
            : { intent: 'login' },
        })
    const code = await new Promise<string>((resolve, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(new Error(translate('authingFailed'))), { once: true })
      window.addEventListener(
        'message',
        (event) => {
          if (
            event.origin !== location.origin ||
            event.source !== popup ||
            event.data?.type !== 'whale-authing' ||
            event.data.state !== flow.flow_token
          )
            return
          if (typeof event.data.code !== 'string') reject(new Error(translate('authingFailed')))
          else resolve(event.data.code)
        },
        { signal }
      )
      popup.location.replace(flow.authorization_url)
    })
    if (wechat && flow.provider === 'direct') {
      const query = new URLSearchParams({ code, state: flow.flow_token })
      return request<T>(server, '/api/auth/wechat/callback?' + query.toString(), {
        credentials: 'same-origin',
        headers: { 'X-Authing-Flow': flow.browser_secret },
      })
    }
    const action = operation ? 'verify' : 'callback'
    return request<T>(server, '/api/auth/authing/' + action + '?client=chat', {
      method: 'POST',
      credentials: 'same-origin',
      bearer: operation?.bearer,
      headers: { 'X-Authing-Flow': flow.browser_secret },
      json: { code, state: flow.flow_token },
    })
  } finally {
    clearInterval(closed)
    clearTimeout(timeout)
    controller.abort()
    popup.close()
  }
}
