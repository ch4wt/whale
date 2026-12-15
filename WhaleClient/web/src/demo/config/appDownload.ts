import { brand } from '../app/brand.js'

/**
 * 安卓客户端下载与安装引导统一配置。
 * 后续如需替换正式 CDN 下载地址、版本号或安装包大小，只需修改此处常量即可。
 */
export const ANDROID_APK_CONFIG = {
  /** 应用展示名称，默认复用当前站点品牌配置 */
  appName: brand.name,
  /** 安卓客户端当前安装包版本号（对应 WhaleClient/android-shell/build.sh） */
  version: 'v1.0.1',
  /** 安装包体积展示文案 */
  sizeText: '约 2.0 MB',
  /**
   * APK 下载路径（相对路径会基于当前站点 origin 拼接，也可直接替换为完整的 https:// CDN 地址）
   */
  downloadPath: '/download/whalegirl.apk',
  /** 用户手动关闭顶部引导 Banner 后的静默天数 */
  bannerDismissDays: 7,
} as const

/** 解析完整的 Android APK 下载链接 */
export const getAndroidApkUrl = (): string => {
  const path = ANDROID_APK_CONFIG.downloadPath.trim()
  if (/^https?:\/\//i.test(path)) {
    return path
  }
  const origin = typeof window !== 'undefined' ? window.location.origin : ''
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `${origin}${normalized}`
}
