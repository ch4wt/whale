import { expect, test } from 'bun:test'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AUTH_STORAGE_KEY } from '../../api/auth.js'
import { Usage } from '../Usage.js'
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

test('download dialog renders QR codes for both mobile platforms', () => {
  const restore = stubBrowserGlobals({ location: new URL('https://chat.example/') })
  try {
    const html = renderToStaticMarkup(createElement(AppDialog, { onClose() {} }))
    expect(html.match(/<svg\b/g)).toHaveLength(2)
  } finally {
    restore()
  }
})
