import clsx from 'clsx'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { brand } from '../../app/brand.js'
import { ANDROID_APK_CONFIG, getAndroidApkUrl } from '../../config/appDownload.js'
import { copyText } from '../../utils/clipboard.js'
import { detectDeviceEnv, isIOSSafari, type InstallGuideTab } from '../../utils/deviceEnv.js'
import { IconCloseOutline16, IconDownloadOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import { closeInstallGuide, setInstallGuideTab, useInstallGuide } from './installGuideState.js'
import styles from './InstallGuideSheet.module.css'

const TABS: Array<{ id: InstallGuideTab; label: string }> = [
  { id: 'ios', label: 'iPhone / iPad' },
  { id: 'android', label: 'Android' },
  { id: 'wechat_qq', label: '微信 / QQ' },
]

const ShareOutlineIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M8 2.25V10.25M8 2.25L5.25 5M8 2.25L10.75 5"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M3.25 8.75V12.25C3.25 13.0784 3.92157 13.75 4.75 13.75H11.25C12.0784 13.75 12.75 13.0784 12.75 12.25V8.75"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
  </svg>
)

const AddHomeIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <rect x="2.25" y="2.25" width="11.5" height="11.5" rx="2.5" stroke="currentColor" strokeWidth="1.4" />
    <path d="M8 5.25V10.75M5.25 8H10.75" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
)

const CheckHomeIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.4" />
    <path
      d="M5.5 8.2L7.2 9.9L10.6 6.5"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

const InfoCircleIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.4" />
    <path d="M8 7.25V11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    <circle cx="8" cy="5.1" r="0.8" fill="currentColor" />
  </svg>
)

const CopyIcon = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
    <path
      d="M10.5 3.5C10.5 2.94772 10.0523 2.5 9.5 2.5H3.5C2.94772 2.5 2.5 2.94772 2.5 3.5V9.5C2.5 10.0523 2.94772 10.5 3.5 10.5"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
    />
  </svg>
)

const ChevronDownIcon = ({ open }: { open: boolean }) => (
  <svg
    className={clsx(styles.chevron, open && styles.chevronOpen)}
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="M4.25 6.25L8 10L11.75 6.25"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

/**
 * 移动端原生风格 Bottom Sheet 教程抽屉。
 * 极简下划线 Tab + 轻卡片步骤行，支持点击遮罩、Esc 或关闭按钮收起。
 */
export const InstallGuideSheet = () => {
  const open = useInstallGuide((state) => state.open)
  const activeTab = useInstallGuide((state) => state.activeTab)
  const [copied, setCopied] = useState(false)
  const [androidWebOpen, setAndroidWebOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeInstallGuide()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  useEffect(() => {
    if (!open) {
      setCopied(false)
      setAndroidWebOpen(false)
    }
  }, [open])

  if (!open) {
    return null
  }

  const currentEnv = detectDeviceEnv()
  const isNonSafariIOS = currentEnv === 'ios' && !isIOSSafari()
  const apkUrl = getAndroidApkUrl()

  const handleCopyUrl = async () => {
    const ok = await copyText(window.location.href)
    if (ok) {
      setCopied(true)
      showToast('网址已复制')
      window.setTimeout(() => setCopied(false), 1800)
    } else {
      showToast('复制失败，请长按地址栏手动复制')
    }
  }

  return createPortal(
    <div
      className={styles.backdrop}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeInstallGuide()
        }
      }}
    >
      <div
        className={styles.sheet}
        role="dialog"
        aria-modal="true"
        aria-labelledby="install-guide-sheet-title"
      >
        <div className={styles.handleWrap} aria-hidden="true">
          <div className={styles.handle} />
        </div>

        <div className={styles.header}>
          <h2 id="install-guide-sheet-title" className={styles.title}>
            添加到桌面 / 获取客户端
          </h2>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭"
            onClick={closeInstallGuide}
          >
            <IconCloseOutline16 />
          </button>
        </div>

        <div className={styles.tabs} role="tablist" aria-label="设备安装方式">
          {TABS.map((tab) => {
            const selected = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={clsx(styles.tab, selected && styles.tabActive)}
                onClick={() => setInstallGuideTab(tab.id)}
              >
                {tab.label}
              </button>
            )
          })}
        </div>

        <div className={styles.body} role="tabpanel">
          {activeTab === 'ios' ? (
            <>
              <div className={clsx(styles.notice, isNonSafariIOS && styles.noticeWarn)}>
                <span className={styles.noticeIcon}>
                  <InfoCircleIcon />
                </span>
                <span>
                  {isNonSafariIOS
                    ? '当前不是系统 Safari 浏览器，无法直接添加到主屏幕。请先点击下方「复制当前网址」，再到 Safari 中打开。'
                    : '请使用系统自带 Safari 浏览器操作，完成后即可从桌面图标全屏启动，获得接近原生 App 的体验。'}
                </span>
              </div>

              <div className={styles.stepList}>
                <div className={styles.stepCard}>
                  <span className={styles.stepBadge}>
                    <ShareOutlineIcon />
                  </span>
                  <div className={styles.stepContent}>
                    <div className={styles.stepTitle}>1. 轻点底部「分享」图标</div>
                    <div className={styles.stepDesc}>
                      在 Safari 底部菜单栏找到分享按钮（若被折叠可先点右侧更多菜单）。
                    </div>
                  </div>
                </div>

                <div className={styles.stepCard}>
                  <span className={styles.stepBadge}>
                    <AddHomeIcon />
                  </span>
                  <div className={styles.stepContent}>
                    <div className={styles.stepTitle}>2. 选择「添加到主屏幕」</div>
                    <div className={styles.stepDesc}>
                      向上滑动弹出菜单列表，找到并轻点「添加到主屏幕」。
                    </div>
                  </div>
                </div>

                <div className={styles.stepCard}>
                  <span className={styles.stepBadge}>
                    <CheckHomeIcon />
                  </span>
                  <div className={styles.stepContent}>
                    <div className={styles.stepTitle}>3. 确认并完成添加</div>
                    <div className={styles.stepDesc}>
                      确认应用名称为「{brand.name}」后轻点右上角「添加」，即可从桌面图标全屏启动。
                    </div>
                  </div>
                </div>
              </div>

              <div className={styles.footerActions}>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => void handleCopyUrl()}
                >
                  <CopyIcon />
                  <span>{copied ? '已复制网址' : '复制当前网址'}</span>
                </button>
                <button type="button" className={styles.btnPrimary} onClick={closeInstallGuide}>
                  我知道了
                </button>
              </div>
            </>
          ) : null}

          {activeTab === 'android' ? (
            <>
              <div className={styles.androidCard}>
                <div className={styles.androidHeader}>
                  <span className={styles.androidTitle}>{ANDROID_APK_CONFIG.appName} Android 客户端</span>
                  <span className={styles.recommendTag}>推荐</span>
                </div>
                <div className={styles.androidMeta}>
                  版本 {ANDROID_APK_CONFIG.version} · {ANDROID_APK_CONFIG.sizeText} · 原生全屏与更稳定的长对话体验
                </div>
                <a className={styles.downloadBtn} href={apkUrl} download>
                  <IconDownloadOutline16 />
                  <span>下载 Android 客户端 (.apk)</span>
                </a>
                <div className={styles.androidFallback}>
                  如当前浏览器拦截安装包下载，可复制网址后在系统浏览器中打开下载。
                </div>
              </div>

              <div className={styles.secondarySection}>
                <button
                  type="button"
                  className={styles.secondaryToggle}
                  aria-expanded={androidWebOpen}
                  onClick={() => setAndroidWebOpen((v) => !v)}
                >
                  <span>不想安装 App？也可添加到手机桌面</span>
                  <ChevronDownIcon open={androidWebOpen} />
                </button>
                {androidWebOpen ? (
                  <ol className={styles.miniSteps}>
                    <li>在 Chrome、Edge 或系统浏览器中打开本页。</li>
                    <li>轻点浏览器右上角菜单图标（⋮ 或 ≡）。</li>
                    <li>选择「安装应用」或「添加到主屏幕」并确认，即可桌面直达。</li>
                  </ol>
                ) : null}
              </div>

              <div className={styles.footerActions}>
                <button
                  type="button"
                  className={styles.btnSecondary}
                  onClick={() => void handleCopyUrl()}
                >
                  <CopyIcon />
                  <span>{copied ? '已复制网址' : '复制当前网址'}</span>
                </button>
                <button type="button" className={styles.btnPrimary} onClick={closeInstallGuide}>
                  我知道了
                </button>
              </div>
            </>
          ) : null}

          {activeTab === 'wechat_qq' ? (
            <>
              <div className={styles.notice}>
                <span className={styles.noticeIcon}>
                  <InfoCircleIcon />
                </span>
                <span>
                  微信 / QQ 内置浏览器会限制客户端下载与添加到桌面功能，切换到系统浏览器即可完整使用。
                </span>
              </div>

              <div className={styles.stepList}>
                <div className={styles.stepCard}>
                  <span className={styles.stepBadge}>1</span>
                  <div className={styles.stepContent}>
                    <div className={styles.stepTitle}>轻点页面右上角「···」菜单</div>
                    <div className={styles.stepDesc}>展开内置浏览器的页面操作菜单。</div>
                  </div>
                </div>

                <div className={styles.stepCard}>
                  <span className={styles.stepBadge}>2</span>
                  <div className={styles.stepContent}>
                    <div className={styles.stepTitle}>选择「在默认浏览器中打开」</div>
                    <div className={styles.stepDesc}>
                      苹果手机请选择「在 Safari 中打开」，随后即可下载客户端或添加到主屏幕。
                    </div>
                  </div>
                </div>
              </div>

              <div className={styles.footerActions}>
                <button
                  type="button"
                  className={styles.btnPrimary}
                  onClick={() => void handleCopyUrl()}
                >
                  <CopyIcon />
                  <span>{copied ? '网址已复制' : '复制网址'}</span>
                </button>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  )
}
