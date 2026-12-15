import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AUTH_STORAGE_KEY } from '../../api/auth.js'
import { Usage } from '../Usage.js'
import { Recharge } from '../Recharge.js'
import { AppDialog } from '../AppDialog.js'

test('usage and billing render the selected page without opening a payment dialog', () => {
  const restore = stubBrowserGlobals({
    location: new URL('https://chat.example/#usage'),
    localStorage: {
      getItem: (key) => key === AUTH_STORAGE_KEY ? JSON.stringify({ scopes: ['wallet:read'] }) : null,
    },
  })
  try {
    const usage = renderToStaticMarkup(createElement(Usage, { billingView: false }))
    expect(usage).toContain('用量信息</h1>')
    const billing = renderToStaticMarkup(createElement(Usage, { billingView: true }))
    expect(billing).toContain('赠送账单')
    expect(billing).not.toContain('用量信息</h1>')
  } finally {
    restore()
  }
})

test('recharge does not block upfront when StoredAuth omits local scopes', () => {
  const html = renderToStaticMarkup(
    createElement(Recharge, {
      auth: { server: 'https://chat.example', token: 'pat-without-local-scopes', expiresAt: 9999999999 },
      unit: { quotaPerUnit: 500000, rate: 1 },
      onClose() {},
      onPaid() {},
    })
  )
  expect(html).toContain('正在读取支付方式')
  expect(html).not.toContain('授权本设备发起支付')
  expect(html).not.toContain('重新登录')
})

test('download dialog renders QR codes for both mobile platforms', () => {
  const restore = stubBrowserGlobals({ location: new URL('https://chat.example/') })
  try {
    const html = renderToStaticMarkup(createElement(AppDialog, { onClose() {} }))
    expect(html.match(/<svg\b/g)).toHaveLength(2)
  } finally {
    restore()
  }
})
