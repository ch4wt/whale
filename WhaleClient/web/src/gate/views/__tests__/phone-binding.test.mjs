import { afterAll, afterEach, expect, test } from 'bun:test'
import { installDOM } from '../../__tests__/dom.mjs'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
const restoreDOM = installDOM()
const { createElement } = await import('react')
const { render, cleanup, fireEvent, waitFor } = await import('@testing-library/react')
const { PhoneBinding } = await import('../PhoneBinding.js')
const { setLocale } = await import('../../../demo/services/settings.js')
afterEach(cleanup)
afterAll(restoreDOM)

test('forced phone enrollment sends the image proof and verifies the current factor before binding', async () => {
  setLocale('en-US')
  const calls = []
  const restore = stubBrowserGlobals({
    fetch: async (url, options) => {
      const path = new URL(url).pathname
      calls.push({ path, options })
      let data
      switch (path) {
        case '/api/auth/captcha':
          data = { captcha_id: 'image', image: 'data:image/png;base64,AA==' }
          break
        case '/api/auth/sms-code':
          data = null
          break
        case '/api/verify/methods':
          data = { methods: [{ method: 'password', available: true }] }
          break
        case '/api/user/login/encryption-key':
          data = { enabled: false }
          break
        case '/api/verify':
          data = { proof_token: 'one-use-proof' }
          break
        case '/api/auth/bind-phone':
          data = { phone: '+8613800138000' }
          break
        default:
          throw new Error('Unexpected endpoint ' + path)
      }
      return Response.json({ success: true, data })
    },
  })
  try {
    const view = render(
      createElement(PhoneBinding, {
        auth: { server: 'https://chat.example', token: 'active-session', user: { has_password: true } },
      })
    )
    fireEvent.change(view.getByRole('textbox', { name: 'Phone number' }), { target: { value: '13800138000' } })
    fireEvent.change(view.getByLabelText('Current password for sensitive actions'), {
      target: { value: 'current-password' },
    })
    fireEvent.click(view.getByRole('button', { name: 'Refresh image' }))
    fireEvent.change(await view.findByLabelText('Image verification'), { target: { value: 'ABCD' } })
    fireEvent.click(view.getByRole('button', { name: 'Send code' }))
    await waitFor(() => expect(calls.some((item) => item.path === '/api/auth/sms-code')).toBe(true))
    const sent = calls.find((item) => item.path === '/api/auth/sms-code')
    expect(JSON.parse(sent.options.body)).toEqual({
      phone: '13800138000',
      scene: 'bind',
      captcha_id: 'image',
      captcha_code: 'ABCD',
    })
    fireEvent.change(view.getByLabelText('SMS code'), { target: { value: '123456' } })
    fireEvent.submit(view.getByRole('dialog'))
    await waitFor(() => expect(view.getByRole('status').textContent).toContain('Please sign in again.'))
    const bound = calls.find((item) => item.path === '/api/auth/bind-phone')
    expect(bound.options.headers.get('X-Security-Proof')).toBe('one-use-proof')
    expect(view.getByRole('button', { name: 'Verify phone number' }).disabled).toBe(true)
  } finally {
    restore()
  }
})
