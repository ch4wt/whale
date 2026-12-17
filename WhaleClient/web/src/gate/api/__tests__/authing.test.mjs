import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { authingLogin, submitStepUpCode } from '../auth.ts'
import { authorizeAuthing } from '../authing.ts'

test('Authing only accepts the matching callback from the same-origin popup', async () => {
  const origin = 'https://chat.example.com'
  const browser = new EventTarget()
  const popup = {
    closed: false,
    close() {
      this.closed = true
    },
    location: {
      replace() {
        for (const [sender, source, state, code] of [
          ['https://other.example', popup, 'state', 'wrong-origin'],
          [origin, {}, 'state', 'wrong-window'],
          [origin, popup, 'bad', 'wrong-state'],
          [origin, popup, 'state', 'accepted'],
        ]) {
          browser.dispatchEvent(
            Object.assign(new Event('message'), {
              origin: sender,
              source,
              data: { type: 'whale-authing', state, code },
            })
          )
        }
      },
    },
  }
  browser.open = () => popup
  const requests = []
  const restore = stubBrowserGlobals({
    window: browser,
    location: new URL(origin),
    fetch: async (url, options) => {
      requests.push({ url, headers: options.headers, body: JSON.parse(options.body) })
      return Response.json({
        success: true,
        data:
          requests.length === 1
            ? { flow_token: 'state', browser_secret: 'browser-only', authorization_url: 'https://id.example/' }
            : { access_token: 'session' },
      })
    },
  })
  try {
    expect(await authorizeAuthing(origin)).toEqual({ access_token: 'session' })
    expect(popup.closed).toBe(true)
    expect(requests).toHaveLength(2)
    expect(requests[1].url).toBe(origin + '/api/auth/authing/callback?client=chat')
    expect(requests[1].body).toEqual({ state: 'state', code: 'accepted' })
    expect(requests[1].headers.get('X-Authing-Flow')).toBe('browser-only')
  } finally {
    restore()
  }
})

test('Authing login still authorizes a device PAT with a proof bound to scopes and expiry', async () => {
  const origin = 'https://chat.example.com'
  const browser = new EventTarget()
  let state = ''
  browser.open = () => {
    const popup = {
      closed: false,
      close() { this.closed = true },
      location: {
        replace() {
          browser.dispatchEvent(Object.assign(new Event('message'), {
            origin,
            source: popup,
            data: { type: 'whale-authing', state, code: 'authing-code' },
          }))
        },
      },
    }
    return popup
  }
  const requests = []
  const storage = new Map()
  const restore = stubBrowserGlobals({
    window: browser,
    location: new URL(origin),
    localStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    fetch: async (url, options) => {
      const path = url.slice(origin.length)
      requests.push({ path, headers: options.headers, body: options.body && JSON.parse(options.body) })
      let data
      switch (path) {
        case '/api/auth/authing/start?client=chat':
          state = JSON.parse(options.body).intent + '-state'
          data = { flow_token: state, browser_secret: 'browser-only', authorization_url: 'https://id.example/' }
          break
        case '/api/auth/authing/callback?client=chat':
          data = { access_token: 'authing-session', user: { id: 7 } }
          break
        case '/api/verify/methods?scope=access_token.generate':
          data = { methods: [{ method: 'oauth', available: true }], oauth_providers: [{ slug: 'authing' }] }
          break
        case '/api/auth/authing/verify?client=chat':
          data = { proof_token: 'authing-proof' }
          break
        case '/api/user/access_tokens':
          data = { token: 'device-pat', item: { scopes: ['profile:read'] } }
          break
        case '/api/user/auth/logout':
          data = {}
          break
        default:
          throw new Error('Unexpected request ' + path)
      }
      return Response.json({ success: true, data })
    },
  })
  try {
    const step = await authingLogin(origin)
    expect(step).toMatchObject({ kind: 'stepUpCode', method: 'authing' })
    const auth = await submitStepUpCode(step.pending, step.method, '')
    expect(auth).toMatchObject({ token: 'device-pat', scopes: ['profile:read'], user: { id: 7 } })
    expect(requests.map(({ path }) => path)).toEqual([
      '/api/auth/authing/start?client=chat',
      '/api/auth/authing/callback?client=chat',
      '/api/verify/methods?scope=access_token.generate',
      '/api/auth/authing/start?client=chat',
      '/api/auth/authing/verify?client=chat',
      '/api/user/access_tokens',
      '/api/user/auth/logout',
    ])
    const [, , , start, verify, create] = requests
    expect(start.body).toEqual({
      intent: 'verify',
      scope: 'access_token.generate',
      context: { scopes: create.body.scopes, expires_at: create.body.expires_at },
    })
    expect(verify.body).toEqual({ state: 'verify-state', code: 'authing-code' })
    expect(verify.headers.get('X-Authing-Flow')).toBe('browser-only')
    expect(verify.headers.get('Authorization')).toBe('Bearer authing-session')
    expect(create.headers.get('X-Security-Proof')).toBe('authing-proof')
  } finally {
    restore()
  }
})
