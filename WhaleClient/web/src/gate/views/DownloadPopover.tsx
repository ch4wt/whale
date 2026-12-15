import type { CSSProperties } from 'react'
import { useMemo, useState } from 'react'
import { ANDROID_APK_CONFIG, getAndroidApkUrl } from '../../demo/config/appDownload.js'
import { copyText as copyToClipboard } from '../../demo/utils/clipboard.js'
import qrcode from '../../vendor/qrcode-generator.js'
import styles from './DownloadPopover.module.css'

const makeQr = (data: string) => {
  const qr = qrcode(0, 'M')
  qr.addData(data)
  qr.make()
  return qr.createSvgTag({ cellSize: 3, margin: 2 })
}

export const DownloadPopover = ({ style }: { style?: CSSProperties }) => {
  const apkUrl = getAndroidApkUrl()
  const pageUrl = `${location.origin}/#chat`
  const svgApk = useMemo(() => makeQr(apkUrl), [apkUrl])
  const svgPage = useMemo(() => makeQr(pageUrl), [pageUrl])
  const [copied, setCopied] = useState('')

  const handleCopy = async (text: string, key: string) => {
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopied(key)
      window.setTimeout(() => setCopied(''), 1500)
    } else {
      setCopied('')
    }
  }

  return (
    <div className={styles.card} style={style}>
      <div className={styles.block}>
        <div className={styles.headRow}>
          <div className={styles.head}>Android 客户端</div>
          <span className={styles.badge}>{ANDROID_APK_CONFIG.version}</span>
        </div>
        <div className={styles.qrWrap} dangerouslySetInnerHTML={{ __html: svgApk }} />
        <a className={styles.downloadBtn} href={apkUrl} download>
          下载 APK（{ANDROID_APK_CONFIG.sizeText}）
        </a>
        <div className={styles.copyRow}>
          <span className={styles.linkText} title={apkUrl}>
            <span className={styles.linkValue}>{apkUrl}</span>
          </span>
          <button type="button" className={styles.copyBtn} onClick={() => void handleCopy(apkUrl, 'apk')}>
            {copied === 'apk' ? '已复制' : '复制'}
          </button>
        </div>
      </div>

      <div className={styles.block}>
        <div className={styles.headRow}>
          <div className={styles.head}>iPhone 主屏幕</div>
          <span className={styles.badge}>Safari</span>
        </div>
        <div className={styles.qrWrap} dangerouslySetInnerHTML={{ __html: svgPage }} />
        <ol className={styles.steps}>
          <li>Safari 打开本页</li>
          <li>分享 → 添加到主屏幕</li>
          <li>点「添加」即可全屏使用</li>
        </ol>
        <div className={styles.copyRow}>
          <span className={styles.linkText} title={pageUrl}>
            <span className={styles.linkValue}>{pageUrl}</span>
          </span>
          <button type="button" className={styles.copyBtn} onClick={() => void handleCopy(pageUrl, 'page')}>
            {copied === 'page' ? '已复制' : '复制'}
          </button>
        </div>
      </div>
    </div>
  )
}
