export type DeviceEnv = 'wechat_qq' | 'ios' | 'android' | 'desktop'

export type InstallGuideTab = 'ios' | 'android' | 'wechat_qq'

const BANNER_DISMISSED_UNTIL_KEY = 'whale:install-banner:dismissed-until'

const getUserAgent = (ua?: string): string => {
  if (ua !== undefined) return ua
  return typeof navigator !== 'undefined' ? navigator.userAgent : ''
}

/**
 * 检测是否处于 PWA 独立全屏模式（iOS Safari 添加到主屏幕 / Android WebAPK 等）。
 * 命中后必须完全隐藏引导 Banner，且不保留顶部占位高度。
 */
export const isStandaloneMode = (): boolean => {
  if (typeof window === 'undefined') return false

  const nav = window.navigator as Navigator & { standalone?: boolean }
  if (nav.standalone === true) {
    return true
  }

  if (typeof window.matchMedia !== 'function') {
    return false
  }

  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches
  )
}

/**
 * 检测是否运行在安卓客户端内嵌 WebView 中。
 * 优先识别 MainActivity 注入的 AndroidTheme 桥接对象，以及自定义/标准 WebView UA。
 */
export const isAndroidAppWebView = (ua?: string): boolean => {
  const globalObj = globalThis as { AndroidTheme?: unknown; __WHALE_APP__?: unknown }
  if (globalObj.AndroidTheme !== undefined || globalObj.__WHALE_APP__ !== undefined) {
    return true
  }

  const userAgent = getUserAgent(ua)
  if (!userAgent) return false

  if (/WhaleClient|WhaleApp/i.test(userAgent)) {
    return true
  }

  return /\bAndroid\b/i.test(userAgent) && /; wv\)/i.test(userAgent)
}

/**
 * 识别当前访问环境：微信/QQ内置浏览器、iOS、Android 或桌面端。
 */
export const detectDeviceEnv = (ua?: string, maxTouchPoints?: number): DeviceEnv => {
  const userAgent = getUserAgent(ua)
  if (!userAgent) return 'desktop'

  if (/MicroMessenger|QQ\/|MQQBrowser|WeCom|wxwork/i.test(userAgent)) {
    return 'wechat_qq'
  }

  const touchPoints =
    maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0)
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1)) {
    return 'ios'
  }

  if (/Android/i.test(userAgent)) {
    return 'android'
  }

  return 'desktop'
}

/**
 * 判断 iOS 设备是否正在使用系统自带 Safari 浏览器。
 */
export const isIOSSafari = (ua?: string, maxTouchPoints?: number): boolean => {
  const userAgent = getUserAgent(ua)
  if (detectDeviceEnv(userAgent, maxTouchPoints) !== 'ios') {
    return false
  }

  if (!/Safari/i.test(userAgent)) {
    return false
  }

  return !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|Quark|UCBrowser|baiduboxapp|MicroMessenger|QQ\//i.test(
    userAgent
  )
}

/**
 * 根据当前设备环境映射教程抽屉的默认 Tab。
 */
export const getDefaultGuideTab = (env: DeviceEnv): InstallGuideTab => {
  if (env === 'android') return 'android'
  if (env === 'wechat_qq') return 'wechat_qq'
  return 'ios'
}

/**
 * 读取 Banner 是否处于手动关闭静默期内。
 */
export const isInstallBannerDismissed = (now = Date.now()): boolean => {
  try {
    const raw = window.localStorage.getItem(BANNER_DISMISSED_UNTIL_KEY)
    if (!raw) return false
    const until = Number(raw)
    return Number.isFinite(until) && until > now
  } catch {
    return false
  }
}

/**
 * 手动关闭 Banner 后写入静默期（默认 7 天内不再自动弹出）。
 */
export const dismissInstallBanner = (days = 7, now = Date.now()): void => {
  try {
    const until = now + days * 24 * 60 * 60 * 1000
    window.localStorage.setItem(BANNER_DISMISSED_UNTIL_KEY, String(until))
  } catch {
    // 隐私模式或存储受限时忽略写入失败
  }
}

/**
 * 判断是否应展示顶部安装/下载引导 Banner。
 * 仅在移动端普通浏览器、非独立全屏模式、非 App WebView 且未在静默期内时返回 true。
 */
export const shouldShowInstallBanner = (options: {
  isMobileViewport: boolean
  env?: DeviceEnv
  standalone?: boolean
  androidWebView?: boolean
  dismissed?: boolean
}): boolean => {
  if (!options.isMobileViewport) return false
  const env = options.env ?? detectDeviceEnv()
  if (env === 'desktop') return false
  if (options.standalone ?? isStandaloneMode()) return false
  if (options.androidWebView ?? isAndroidAppWebView()) return false
  if (options.dismissed ?? isInstallBannerDismissed()) return false
  return true
}
