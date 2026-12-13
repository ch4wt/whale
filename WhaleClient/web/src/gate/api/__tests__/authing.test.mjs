import { expect, test } from 'bun:test'
import { authorizeAuthing } from '../authing.ts'

test('Authing only accepts the matching callback from the same-origin popup', async () => {
  const saved = { window: globalThis.window, location: globalThis.location, fetch: globalThis.fetch }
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
  try {
    globalThis.window = browser
    globalThis.location = new URL(origin)
    globalThis.fetch = async (url, options) => {
      requests.push({ url, headers: options.headers, body: JSON.parse(options.body) })
      return Response.json({
        success: true,
        data:
          requests.length === 1
            ? { flow_token: 'state', browser_secret: 'browser-only', authorization_url: 'https://id.example/' }
            : { access_token: 'session' },
      })
    }
    expect(await authorizeAuthing(origin)).toEqual({ access_token: 'session' })
    expect(popup.closed).toBe(true)
    expect(requests).toHaveLength(2)
    expect(requests[1].url).toBe(origin + '/api/auth/authing/callback?client=chat')
    expect(requests[1].body).toEqual({ state: 'state', code: 'accepted' })
    expect(requests[1].headers.get('X-Authing-Flow')).toBe('browser-only')
  } finally {
    Object.assign(globalThis, saved)
  }
})
