import { translate } from '../../demo/i18n/index.js'
import { request } from './http.js'

export const authorizeWeChat = async <T>(
  server: string,
  options?: { bearer?: string; proof?: string; scope?: string; context?: unknown }
): Promise<T> => {
  if (server !== location.origin || location.protocol !== 'https:') throw new Error(translate('whaleSoon'))
  const popup = window.open('', '_blank', 'popup,width=520,height=720')
  if (!popup) throw new Error(translate('wechatPopup'))
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 600000)
  const closed = setInterval(() => {
    if (popup.closed) controller.abort()
  }, 500)
  const signal = controller.signal
  try {
    const params = new URLSearchParams()
    if (options?.scope) {
      params.set('intent', 'verify')
      params.set('scope', options.scope)
      params.set('context', JSON.stringify(options.context ?? {}))
    }
    const flow = await request<{
      available: boolean
      flow_token: string
      authorization_url: string
    }>(server, '/api/auth/wechat/url?' + params.toString(), {
      signal,
      credentials: 'same-origin',
      bearer: options?.bearer,
      headers: options?.proof ? { 'X-Security-Proof': options.proof } : undefined,
    })
    if (!flow.available) throw new Error(translate('whaleSoon'))
    const code = await new Promise<string>((resolve, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(new Error(translate('wechatCancelled'))), {
        once: true,
      })
      window.addEventListener(
        'message',
        (event) => {
          if (
            event.origin !== location.origin ||
            event.source !== popup ||
            event.data?.type !== 'whale-wechat' ||
            event.data.state !== flow.flow_token
          )
            return
          if (typeof event.data.code !== 'string') reject(new Error(translate('wechatCancelled')))
          else resolve(event.data.code)
        },
        { signal }
      )
      popup.location.replace(flow.authorization_url)
    })
    return await request<T>(
      server,
      '/api/auth/wechat/callback?' + new URLSearchParams({ code, state: flow.flow_token }),
      {
        signal,
        credentials: 'same-origin',
        bearer: options?.bearer,
      }
    )
  } finally {
    clearInterval(closed)
    clearTimeout(timeout)
    controller.abort()
    popup.close()
  }
}
