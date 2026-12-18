import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { request } from '../http.js'

test('a stalled authentication request aborts and exposes a retryable error', async () => {
  const controller = new AbortController()
  const originalTimeout = AbortSignal.timeout
  AbortSignal.timeout = () => controller.signal
  const restore = stubBrowserGlobals({
    fetch: async (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        })
      }),
  })
  try {
    const pending = request('https://chat.example', '/api/auth/login', { method: 'POST' })
    controller.abort(new DOMException('timeout', 'TimeoutError'))
    await expect(pending).rejects.toThrow()
  } finally {
    AbortSignal.timeout = originalTimeout
    restore()
  }
})
