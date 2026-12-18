import { afterAll, afterEach, expect, test } from 'bun:test'
import { installDOM } from '../../__tests__/dom.mjs'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
const restoreDOM = installDOM()
const { createElement } = await import('react')
const { render, cleanup, fireEvent } = await import('@testing-library/react')
const { AccountBindings } = await import('../AccountBindings.js')
const { setLocale } = await import('../../../demo/services/settings.js')
afterEach(cleanup)
afterAll(restoreDOM)
test('a pure WeChat user starts first email binding with no original-password request', async () => {
  setLocale('en-US')
  const requests = []
  const restore = stubBrowserGlobals({
    fetch: async (url, options) => {
      const path = new URL(url).pathname
      requests.push({ path, options })
      if (path === '/api/auth/capabilities') return Response.json({ success: true, data: { sms_enabled: false } })
      if (path === '/api/auth/captcha')
        return Response.json({
          success: true,
          data: { captcha_id: 'image', image: 'data:image/png;base64,AA==' },
        })
      if (path === '/api/auth/email-code')
        return Response.json({
          success: true,
          data: { flow_token: 'first-bind', old_email_required: false },
        })
      throw new Error('Unexpected endpoint ' + path)
    },
  })
  try {
    const view = render(
      createElement(AccountBindings, {
        auth: { server: 'https://chat.example', token: 'active-session' },
        profile: {
          wechat_openid: 'wechat-user',
          has_password: false,
          initial_wechat_email_binding: true,
        },
        onUpdate: () => {},
      })
    )
    expect(view.queryByLabelText('Current password for sensitive actions')).toBeNull()
    fireEvent.change(view.getByLabelText('Recovery email'), {
      target: { value: 'new@example.com' },
    })
    fireEvent.click(view.getByRole('button', { name: 'Refresh image' }))
    fireEvent.change(await view.findByLabelText('Image verification'), {
      target: { value: 'ABCD' },
    })
    fireEvent.click(view.getByRole('button', { name: 'Send code' }))
    await view.findByRole('button', { name: 'Confirm binding' })
    const send = requests.find((item) => item.path === '/api/auth/email-code')
    expect(JSON.parse(send.options.body)).toEqual({
      email: 'new@example.com',
      scene: 'bind',
      captcha_id: 'image',
      captcha_code: 'ABCD',
    })
    expect(send.options.headers.get('X-Security-Proof')).toBeNull()
    expect(requests.some((item) => item.path.startsWith('/api/verify'))).toBe(false)
    expect(view.queryByLabelText('Phone number')).toBeNull()
  } finally {
    restore()
  }
})
