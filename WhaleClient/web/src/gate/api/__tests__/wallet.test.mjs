import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { ApiError } from '../http.js'
import { createEpayOrder, fetchGiftRecords, fetchTopupInfo, isReauthError } from '../wallet.js'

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

test('fetchTopupInfo translates 401 expired token errors and marks them as reauth-required', async () => {
  const restore = stubBrowserGlobals({
    fetch: async () =>
      Response.json(
        {
          success: false,
          message: 'Unauthorized, the access token has expired',
          message_key: 'Unauthorized, the access token has expired',
        },
        { status: 401 }
      ),
  })
  try {
    let caught = null
    try {
      await fetchTopupInfo({ server: 'https://chat.example', token: 'expired-pat', expiresAt: 0 })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(ApiError)
    expect(caught.status).toBe(401)
    expect(caught.message).toBe('登录已过期，请重新登录')
    expect(isReauthError(caught)).toBe(true)
  } finally {
    restore()
  }
})

test('createEpayOrder classifies 403 scope denials as reauth-required and 400 as regular errors', async () => {
  let nextStatus = 403
  const restore = stubBrowserGlobals({
    fetch: async () =>
      Response.json(
        nextStatus === 403
          ? { success: false, message: 'The access token lacks the required permission: wallet:write' }
          : { message: 'error', data: '充值数量无效' },
        { status: nextStatus }
      ),
  })
  try {
    let err403 = null
    try {
      await createEpayOrder({ server: 'https://chat.example', token: 'readonly-pat', expiresAt: 0 }, 10, 'alipay')
    } catch (err) {
      err403 = err
    }
    expect(isReauthError(err403)).toBe(true)

    nextStatus = 400
    let err400 = null
    try {
      await createEpayOrder({ server: 'https://chat.example', token: 'valid-pat', expiresAt: 0 }, 0, 'alipay')
    } catch (err) {
      err400 = err
    }
    expect(isReauthError(err400)).toBe(false)
  } finally {
    restore()
  }
})
