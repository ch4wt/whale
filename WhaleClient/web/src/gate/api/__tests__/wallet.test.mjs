import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { fetchGiftRecords } from '../wallet.js'

test('gift history reads the current user’s records from the wallet response', async () => {
  const gift = { id: 8, amount: 3, status: 'active', created_at: 100, expires_at: 0, note: 'gift' }
  const restore = stubBrowserGlobals({
    fetch: async (url, options) => {
      expect(url).toBe('https://chat.example/api/user/gift/self')
      expect(options.headers.get('Authorization')).toBe('Bearer wallet-reader')
      return Response.json({ success: true, data: { items: [gift] } })
    },
  })
  try {
    expect(await fetchGiftRecords({ server: 'https://chat.example', token: 'wallet-reader' })).toEqual([gift])
  } finally {
    restore()
  }
})
