// Run after building web with Playwright, Chrome and WebKit installed. All requests are intercepted.
const { chromium, webkit, devices } = require('playwright')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
;(async () => {
  for (const engine of ['desktop', 'iphone']) {
    const browser =
      engine === 'desktop' ? await chromium.launch({ channel: 'chrome', headless: true }) : await webkit.launch()
    try {
      const page = await browser.newPage({
        ...(engine === 'desktop' ? { viewport: { width: 1366, height: 900 } } : devices['iPhone 13']),
        locale: 'zh-CN',
      })
      page.setDefaultTimeout(5000)
      const calls = {},
        errors = []
      page.on('pageerror', (err) => errors.push(err.message))
      const root = path.resolve(__dirname, '../web/dist')

      const profile = {
        id: 100123,
        username: 'whale_abcdefgh',
        email: 'user@example.com',
        compliance: { requires_phone_binding: false, phone_verified: true },
        quota: 500000,
      }
      await page.route('**/*', async (route) => {
        const req = route.request(),
          url = new URL(req.url()),
          p = url.pathname
        if (url.origin !== 'https://test.invalid') return route.abort()
        if (!p.startsWith('/api/')) {
          const file = path.join(root, p === '/' ? 'index.html' : p)
          if (!fs.existsSync(file)) return route.abort()
          return route.fulfill({ path: file })
        }
        calls[p] = (calls[p] || 0) + 1
        let data = {}
        if (p === '/api/auth/capabilities')
          data = { email_register_enabled: true, captcha_enabled: true, wechat_mode: 'coming_soon' }
        if (p === '/api/auth/captcha')
          data = {
            captcha_id: 'challenge',
            image:
              'data:image/svg+xml;base64,' +
              Buffer.from(
                '<svg xmlns="http://www.w3.org/2000/svg" width="108" height="42"><rect width="108" height="42" fill="#ecf3ff"/><text x="18" y="30" font-size="23" fill="#16407c">W8 R2</text></svg>'
              ).toString('base64'),
          }
        if (p === '/api/auth/login') {
          return route.fulfill({ json: { success: false, code: 'CAPTCHA_REQUIRED', message: '验证码' } })
        }
        if (p === '/api/auth/bind-phone' || p === '/api/user/self') data = profile
        if (p === '/api/user/username') {
          assert.equal(req.method(), 'PATCH')
          profile.username = req.postDataJSON().username
          data = { ...profile, username_next_change_at: new Date(Date.now() + 86400000).toISOString() }
        }
        if (p === '/api/auth/register') {
          const body = req.postDataJSON()
          assert.equal(body.invite_code, 'buddy')
          assert.equal(body.agreed_terms, true)
          data = {
            access_token: 'dummy',
            access_expires_at: Math.floor(Date.now() / 1000) + 300,
            session: { sid: 'one' },
            user: { id: 100123, username: 'whale_abcdefgh', compliance: { requires_phone_binding: true } },
          }
        }
        return route.fulfill({ json: { success: true, data } })
      })
      const button = (text) => page.getByRole('button', { name: text, exact: true })
      // A stale gateway may return a JSON 404 or the SPA shell in place of capabilities.
      const failures = [
        { status: 404, json: { error: { message: 'Invalid URL (GET /api/auth/capabilities)' } } },
        { status: 200, contentType: 'text/html', body: '<html>proxy detail</html>' },
        { status: 200, json: { success: true, data: {} } },
      ]
      await page.route('**/api/auth/capabilities', (route) => route.fulfill(failures.shift()), {
        times: failures.length,
      })
      await page.goto('https://test.invalid/?aff=buddy#usage')
      for (const remaining of [2, 1, 0]) {
        const alert = page.getByRole('alert')
        await alert.waitFor()
        assert.match(await alert.innerText(), /登录服务/)
        assert.doesNotMatch(await alert.innerText(), /HTTP|Invalid URL|proxy detail/)
        assert.equal(await page.locator('input').count(), 0)
        assert.equal(failures.length, remaining)
        assert.deepEqual(calls, {})
        await button('重试').click()
      }
      await button('注册').waitFor()
      assert.equal(await page.getByRole('alert').count(), 0)
      assert.ok(await page.locator('button.primary').isEnabled())
      await button('微信登录').click()
      await page.getByText(/即将开放/).waitFor()
      await page.getByPlaceholder('请输入邮箱或用户名').fill('whale')
      await page.getByPlaceholder('请输入密码').fill('pw')
      await button('显示密码').click()
      assert.equal(await page.locator('#auth-password').getAttribute('type'), 'text')
      await page.locator('button.primary').click()
      await page.locator('.captcha-img img').waitFor()
      await button('忘记密码？').click()
      await button('重置密码').waitFor()
      await button('注册')
        .count()
        .then((n) => assert.equal(n, 0))
      await page.getByText(/返回登录/).click()
      await button('注册').click()
      await page.locator('.captcha-img img').waitFor()
      assert.equal(calls['/api/auth/captcha'], 1)
      const layout = await page
        .locator('.whale-auth')
        .evaluate((el) => [
          el.clientWidth,
          el.scrollWidth,
          el.clientHeight,
          el.scrollHeight,
          el.firstElementChild.getBoundingClientRect().top,
        ])
      assert.equal(layout[0], layout[1])
      assert.ok(layout[4] >= 0)
      await button('注册并登录').click()
      assert.ok(!calls['/api/auth/register'])
      await page.getByPlaceholder('请输入常用邮箱，用于找回密码').fill('user@example.com')
      await page.locator('#image-answer').fill('W8R2')
      await button('发送验证码').click()
      await page.getByText(/验证码已发送/).waitFor()
      await page.locator('#mail-code').fill('123456')
      if (engine === 'iphone') {
        await page.setViewportSize({ width: 390, height: 455 })
        await page.locator('#auth-password').click()
        await page.locator('#auth-password').scrollIntoViewIfNeeded()
        const box = await page.locator('#auth-password').boundingBox()
        assert.ok(box && box.y >= 0 && box.y + box.height <= 455)
        await page.setViewportSize({ width: 390, height: 844 })
      }
      await page.locator('#auth-password').fill('GoodTest123')
      await page.getByRole('checkbox').check()
      await page.locator('button.primary').evaluate((el) => {
        el.click()
        el.click()
      })
      await page.getByRole('dialog').waitFor()
      assert.equal(calls['/api/auth/register'], 1)
      assert.equal(calls['/api/auth/login'], 1)
      assert.equal(calls['/api/auth/email-code'], 1)
      assert.equal(calls['/api/auth/capabilities'], 1)
      assert.equal(calls['/api/auth/captcha'], 1)
      assert.ok(!(await page.locator('body').innerText()).includes('100123'))
      await page.keyboard.press('Escape')
      await page.locator('input[type=tel]').fill('13800138000')
      await button('发送验证码').click()
      await page.getByText(/验证码已发送/).waitFor()
      await page.locator('#sms').fill('123456')
      await button('验证并绑定手机号').click()
      await button('修改用户名').click()
      await page.getByText('user@example.com').waitFor()
      assert.ok(!(await page.locator('body').innerText()).includes('100123'))
      await page.getByPlaceholder('输入新用户名').fill('test_renamed')
      await page.locator('.acc-dialog').getByRole('button', { name: '修改用户名' }).click()
      await page.getByText(/下次可修改时间/).waitFor()
      await page.locator('.acc-dialog').getByText('test_renamed').waitFor()
      assert.equal(calls['/api/user/self'], 1)
      assert.equal(calls['/api/user/username'], 1)
      assert.equal(calls['/api/auth/bind-phone'], 1)
      assert.equal(calls['/api/auth/sms-code'], 1)
      for (const [path, count] of Object.entries(calls)) assert.equal(count, 1, path)
      assert.deepEqual(errors, [])
      console.log('PASS', engine, layout, calls)
    } finally {
      await browser.close()
    }
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
