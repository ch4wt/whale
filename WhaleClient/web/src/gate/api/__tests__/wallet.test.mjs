import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { ApiError } from '../http.js'
import {
  PAY_WINDOW,
  createEpayOrder,
  fetchGiftRecords,
  fetchTopupInfo,
  isReauthError,
  startEpayCheckout,
  submitEpayForm,
} from '../wallet.js'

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

function makeMockDocument() {
  const submitted = []
  const appended = []
  return {
    submitted,
    appended,
    document: {
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          children: [],
          removed: false,
          action: '',
          method: '',
          target: '',
          type: '',
          name: '',
          value: '',
          appendChild(child) {
            this.children.push(child)
          },
          submit() {
            submitted.push({
              action: this.action,
              method: this.method,
              target: this.target,
              params: Object.fromEntries(this.children.map((c) => [c.name, c.value])),
            })
          },
          remove() {
            this.removed = true
          },
        }
        return el
      },
      body: {
        appendChild(el) {
          appended.push(el)
        },
      },
    },
  }
}

test('startEpayCheckout skips window.open in standalone PWA mode and submits via _self after order creation', async () => {
  const { document, submitted } = makeMockDocument()
  const events = []
  const win = {
    navigator: { standalone: true },
    open() {
      events.push('window.open')
      return {}
    },
  }
  const restore = stubBrowserGlobals({
    window: win,
    navigator: win.navigator,
    document,
    location: new URL('https://chat.example/#usage'),
    fetch: async (url) => {
      events.push(`fetch:${url}`)
      return Response.json({
        message: 'success',
        url: 'https://pay.example/submit.php',
        data: { out_trade_no: 'USR1NO123', money: '1.00' },
      })
    },
  })
  try {
    const order = await startEpayCheckout({ server: 'https://chat.example', token: 'pat-1', expiresAt: 0 }, 1, 'wxpay')
    expect(order.tradeNo).toBe('USR1NO123')
    expect(events).toEqual(['fetch:https://chat.example/api/user/pay'])
    expect(submitted).toEqual([
      {
        action: 'https://pay.example/submit.php',
        method: 'POST',
        target: '_self',
        params: { out_trade_no: 'USR1NO123', money: '1.00' },
      },
    ])
  } finally {
    restore()
  }
})

test('startEpayCheckout pre-opens popup in regular browser and closes it if order creation fails', async () => {
  const { document, submitted } = makeMockDocument()
  let popupClosed = false
  let popupHtml = ''
  const win = {
    navigator: { standalone: false },
    matchMedia: () => ({ matches: false }),
    open(url, target) {
      expect(url).toBe('')
      expect(target).toBe(PAY_WINDOW)
      return {
        document: {
          write(html) {
            popupHtml = html
          },
        },
        close() {
          popupClosed = true
        },
      }
    },
  }

  let shouldFail = false
  const restore = stubBrowserGlobals({
    window: win,
    navigator: win.navigator,
    document,
    location: new URL('https://chat.example/#usage'),
    fetch: async () => {
      if (shouldFail) {
        throw new TypeError('Load failed')
      }
      return Response.json({
        message: 'success',
        url: 'https://pay.example/submit.php',
        data: { out_trade_no: 'USR1NO456', money: '10.00' },
      })
    },
  })
  try {
    const order = await startEpayCheckout({ server: 'https://chat.example', token: 'pat-1', expiresAt: 0 }, 10, 'alipay')
    expect(order.tradeNo).toBe('USR1NO456')
    expect(popupHtml).toContain('正在前往支付')
    expect(popupClosed).toBe(false)
    expect(submitted[0].target).toBe(PAY_WINDOW)

    shouldFail = true
    await expect(
      startEpayCheckout({ server: 'https://chat.example', token: 'pat-1', expiresAt: 0 }, 10, 'alipay')
    ).rejects.toThrow('连不上服务器：Load failed')
    expect(popupClosed).toBe(true)
  } finally {
    restore()
  }
})

test('submitEpayForm rejects non-http(s) checkout URLs', () => {
  const { document, submitted } = makeMockDocument()
  const restore = stubBrowserGlobals({
    document,
    location: new URL('https://chat.example/#usage'),
  })
  try {
    expect(() =>
      submitEpayForm({ url: 'javascript:alert(1)', params: { out_trade_no: 'T1' }, tradeNo: 'T1' }, '_self')
    ).toThrow('支付地址协议无效')
    expect(submitted).toHaveLength(0)
  } finally {
    restore()
  }
})
