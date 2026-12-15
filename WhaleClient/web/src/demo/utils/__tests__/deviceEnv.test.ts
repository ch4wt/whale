import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import {
  detectDeviceEnv,
  dismissInstallBanner,
  getDefaultGuideTab,
  isAndroidAppWebView,
  isInstallBannerDismissed,
  isIOSSafari,
  shouldShowInstallBanner,
} from '../deviceEnv.js'

const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
const IOS_CHROME_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36'
const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36'
const WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50'
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'

describe('deviceEnv', () => {
  const originalWindow = (globalThis as { window?: unknown }).window
  const originalAndroidTheme = (globalThis as { AndroidTheme?: unknown }).AndroidTheme

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      ;(globalThis as { window?: unknown }).window = originalWindow
    }
    if (originalAndroidTheme === undefined) {
      delete (globalThis as { AndroidTheme?: unknown }).AndroidTheme
    } else {
      ;(globalThis as { AndroidTheme?: unknown }).AndroidTheme = originalAndroidTheme
    }
  })

  it('detects device environments accurately', () => {
    assert.equal(detectDeviceEnv(WECHAT_UA), 'wechat_qq')
    assert.equal(detectDeviceEnv(IOS_SAFARI_UA), 'ios')
    assert.equal(detectDeviceEnv(DESKTOP_UA, 5), 'ios')
    assert.equal(detectDeviceEnv(ANDROID_CHROME_UA), 'android')
    assert.equal(detectDeviceEnv(DESKTOP_UA, 0), 'desktop')
  })

  it('distinguishes iOS Safari from non-Safari iOS browsers', () => {
    assert.equal(isIOSSafari(IOS_SAFARI_UA), true)
    assert.equal(isIOSSafari(IOS_CHROME_UA), false)
    assert.equal(isIOSSafari(WECHAT_UA), false)
  })

  it('detects Android App WebView via JSBridge or UA', () => {
    assert.equal(isAndroidAppWebView(ANDROID_CHROME_UA), false)
    assert.equal(isAndroidAppWebView(ANDROID_WEBVIEW_UA), true)
    assert.equal(isAndroidAppWebView('WhaleClient/0.1.2 Android'), true)

    ;(globalThis as { AndroidTheme?: unknown }).AndroidTheme = {}
    assert.equal(isAndroidAppWebView(ANDROID_CHROME_UA), true)
  })

  it('maps default guide tab from device environment', () => {
    assert.equal(getDefaultGuideTab('ios'), 'ios')
    assert.equal(getDefaultGuideTab('android'), 'android')
    assert.equal(getDefaultGuideTab('wechat_qq'), 'wechat_qq')
  })

  it('enforces banner visibility rules across standalone, desktop, webview, and dismiss', () => {
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: false,
        env: 'ios',
        standalone: false,
        androidWebView: false,
        dismissed: false,
      }),
      false
    )
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: true,
        env: 'desktop',
        standalone: false,
        androidWebView: false,
        dismissed: false,
      }),
      false
    )
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: true,
        env: 'ios',
        standalone: true,
        androidWebView: false,
        dismissed: false,
      }),
      false
    )
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: true,
        env: 'android',
        standalone: false,
        androidWebView: true,
        dismissed: false,
      }),
      false
    )
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: true,
        env: 'ios',
        standalone: false,
        androidWebView: false,
        dismissed: true,
      }),
      false
    )
    assert.equal(
      shouldShowInstallBanner({
        isMobileViewport: true,
        env: 'ios',
        standalone: false,
        androidWebView: false,
        dismissed: false,
      }),
      true
    )
  })

  it('persists manual banner dismissal for 7 days', () => {
    const store = new Map<string, string>()
    ;(globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, val: string) => {
          store.set(key, val)
        },
      },
    }

    const now = 1_700_000_000_000
    assert.equal(isInstallBannerDismissed(now), false)
    dismissInstallBanner(7, now)
    assert.equal(isInstallBannerDismissed(now + 1000), true)
    assert.equal(isInstallBannerDismissed(now + 8 * 24 * 60 * 60 * 1000), false)
  })
})
