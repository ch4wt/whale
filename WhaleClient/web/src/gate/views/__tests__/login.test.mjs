import { afterAll, afterEach, expect, test } from 'bun:test'
import { installDOM } from '../../__tests__/dom.mjs'
import { stubBrowserGlobals } from '../../__tests__/browser-globals.mjs'
const restoreDOM = installDOM()
const { createElement } = await import('react')
const { render, cleanup, fireEvent, waitFor, act } = await import('@testing-library/react')
const { Login } = await import('../Login.js')
const { setLocale } = await import('../../../demo/services/settings.js')
afterEach(cleanup)
afterAll(restoreDOM)
const capabilities = {
  email_register_enabled: true,
  captcha_enabled: true,
  wechat_mode: 'coming_soon',
  sms_enabled: false,
}

test.each(['login', 'register'])('%s rejection restores the submit button and displays an error', async (mode) => {
  setLocale('en-US')
  let rejectRequest
  const restore = stubBrowserGlobals({
    fetch: async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/auth/capabilities') return Response.json({ success: true, data: capabilities })
      if (path === '/api/auth/captcha')
        return Response.json({
          success: true,
          data: { captcha_id: 'image', image: 'data:image/png;base64,AA==' },
        })
      if (path === '/api/user/login/encryption-key') return Response.json({ success: true, data: { enabled: false } })
      if (path === '/api/auth/' + mode)
        return new Promise((_resolve, reject) => {
          rejectRequest = reject
        })
      throw new Error('Unexpected endpoint ' + path)
    },
  })
  try {
    const view = render(
      createElement(Login, {
        onDone: () => {
          throw new Error('must not complete')
        },
      })
    )
    await view.findByPlaceholderText('Enter email or username')
    if (mode === 'register') {
      fireEvent.click(view.getByRole('button', { name: 'Register' }))
      fireEvent.change(view.getByPlaceholderText('Email for account recovery'), {
        target: { value: 'hello@example.com' },
      })
      fireEvent.change(view.getByPlaceholderText('Enter 6 digits'), {
        target: { value: '123456' },
      })
      fireEvent.change(view.getByPlaceholderText('8–128 characters'), {
        target: { value: 'Whales12345' },
      })
      fireEvent.click(view.getByRole('checkbox'))
    } else {
      fireEvent.change(view.getByPlaceholderText('Enter email or username'), {
        target: { value: 'hello@example.com' },
      })
      fireEvent.change(view.getByPlaceholderText('Enter password'), {
        target: { value: 'Whales12345' },
      })
    }
    fireEvent.submit(view.container.querySelector('form'))
    await waitFor(() => expect(typeof rejectRequest).toBe('function'))
    expect(view.getByRole('button', { name: 'Please wait…' }).disabled).toBe(true)
    await act(async () => {
      rejectRequest(new Error('network unavailable'))
    })
    await waitFor(() => expect(view.queryByRole('button', { name: 'Please wait…' })).toBeNull())
    expect(view.container.textContent).toContain('network unavailable')
    expect(view.container.querySelector('button[type="submit"]').disabled).toBe(false)
  } finally {
    restore()
  }
})

test('unconfigured WeChat shows a friendly message and SMS stays hidden', async () => {
  setLocale('en-US')
  const restore = stubBrowserGlobals({
    fetch: async () => Response.json({ success: true, data: capabilities }),
  })
  try {
    const view = render(createElement(Login, { onDone: () => {} }))
    fireEvent.click(await view.findByRole('button', { name: 'Sign in with WeChat' }))
    expect(view.container.textContent).toContain('WeChat is coming soon. Please use email for now.')
    expect(view.queryByRole('button', { name: 'Sign in with SMS' })).toBeNull()
    const submit = view.container.querySelector('button[type="submit"]')
    const wechat = view.getByRole('button', { name: 'Sign in with WeChat' })
    expect(submit.compareDocumentPosition(wechat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  } finally {
    restore()
  }
})
