import { useLayoutEffect } from 'react'
import { syncPageBackground } from '../../app/theme.js'
import type { DeviceEnv } from '../../utils/deviceEnv.js'
import { IconCloseOutline16 } from '../base/icons.js'
import styles from './InstallBanner.module.css'

type BannerCopy = {
  message: string
  actionLabel: string
}

const BANNER_COPY: Record<Exclude<DeviceEnv, 'desktop'>, BannerCopy> = {
  ios: {
    message: '添加到主屏幕，像原生 App 一样全屏使用',
    actionLabel: '查看步骤',
  },
  android: {
    message: '获取安卓客户端，对话更流畅稳定',
    actionLabel: '立即获取',
  },
  wechat_qq: {
    message: '在系统浏览器打开，支持安装与全屏体验',
    actionLabel: '打开方式',
  },
}

const DeviceGuideIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <rect x="4" y="1.75" width="8" height="12.5" rx="1.75" stroke="currentColor" strokeWidth="1.4" />
    <path d="M6.75 11.75H9.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
)

/**
 * 移动端普通浏览器顶部轻引导条。
 * 极简纯白 + 淡蓝紫风格，高度紧凑且独立于 MobileHeader，不遮挡菜单按钮。
 */
export const InstallBanner = (props: {
  env: Exclude<DeviceEnv, 'desktop'>
  onOpenGuide: () => void
  onDismiss: () => void
}) => {
  const copy = BANNER_COPY[props.env]

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-install-banner', 'true')
    syncPageBackground()
    return () => {
      document.documentElement.removeAttribute('data-install-banner')
      syncPageBackground()
    }
  }, [])

  return (
    <div className={styles.banner} role="region" aria-label="客户端安装引导">
      <div className={styles.left}>
        <span className={styles.icon}>
          <DeviceGuideIcon />
        </span>
        <span className={styles.text}>{copy.message}</span>
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.cta} onClick={props.onOpenGuide}>
          {copy.actionLabel}
        </button>
        <button
          type="button"
          className={styles.close}
          aria-label="关闭安装引导"
          onClick={props.onDismiss}
        >
          <IconCloseOutline16 />
        </button>
      </div>
    </div>
  )
}
