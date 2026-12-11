import { useMemo, useState } from 'react'
import { Button } from '../../components/base/Button.js'
import { Markdown } from '../../components/markdown/Markdown.js'
import { useTranslate } from '../../i18n/index.js'
import { buildExportFilename, triggerBlobDownload } from './filename.js'
import { createStandaloneHtmlBlob } from './htmlExport.js'
import { createMarkdownBlob } from './markdown.js'
import { parseShareHash, snapshotToExportBundle } from './shareLink.js'
import styles from './ConvShare.module.css'

const formatTime = (timestamp: number): string => {
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 公开只读分享预览页（无需登录即可打开 #share-data=... 链接查看）：
 * 完整还原对话内容、代码块、表格、公式与思考过程，并支持一键另存为离线 HTML 或 Markdown。
 */
export const SharePreviewPage = ({ hash }: { hash: string }) => {
  const t = useTranslate()
  const [dark, setDark] = useState(
    () => typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
  )
  const snapshot = useMemo(() => parseShareHash(hash), [hash])
  const bundle = useMemo(
    () => (snapshot ? snapshotToExportBundle(snapshot) : null),
    [snapshot]
  )

  const toggleTheme = () => {
    const next = !dark
    setDark(next)
    if (next) {
      document.body.setAttribute('data-ds-dark-theme', 'true')
    } else {
      document.body.removeAttribute('data-ds-dark-theme')
    }
  }

  if (!snapshot || !bundle) {
    return (
      <div className={styles.previewShell}>
        <div className={styles.previewError}>
          <h2>{t('sharePreviewInvalidTitle')}</h2>
          <p>{t('sharePreviewInvalidDesc')}</p>
          <Button
            onClick={() => {
              location.hash = '#chat'
            }}
          >
            {t('sharePreviewBackToChat')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.previewShell}>
      <header className={styles.previewTopBar}>
        <div className={styles.previewBrand}>
          <span>{bundle.brandName}</span>
          <span className={styles.previewBadge}>{t('sharePreviewReadonlyBadge')}</span>
        </div>
        <div className={styles.previewTopActions}>
          <Button size="s" variant="outlined" onClick={toggleTheme}>
            {dark
              ? t('avatarMenuSettingsDialogThemeSelectLightOption')
              : t('avatarMenuSettingsDialogThemeSelectDarkOption')}
          </Button>
          <Button
            size="s"
            variant="outlined"
            onClick={() => {
              triggerBlobDownload(
                createMarkdownBlob(bundle),
                buildExportFilename(bundle.title, 'md')
              )
            }}
          >
            {t('shareSaveMarkdown')}
          </Button>
          <Button
            size="s"
            variant="outlined"
            onClick={() => {
              triggerBlobDownload(
                createStandaloneHtmlBlob(bundle, dark ? 'dark' : 'light'),
                buildExportFilename(bundle.title, 'html')
              )
            }}
          >
            {t('shareDownloadStandaloneHtml')}
          </Button>
          <Button
            size="s"
            onClick={() => {
              location.hash = '#chat'
            }}
          >
            {t('sharePreviewBackToChat')}
          </Button>
        </div>
      </header>

      <article className={styles.previewMain}>
        <div className={styles.previewHeader}>
          <h1 className={styles.previewTitle}>{bundle.title}</h1>
          <div className={styles.previewMeta}>
            {t('sharePreviewMeta', {
              time: formatTime(bundle.exportedAt),
              count: bundle.turns.length,
            })}
          </div>
        </div>

        <div className={styles.previewTurns}>
          {bundle.turns.map((turn) => (
            <section key={turn.id} className={styles.previewTurn}>
              {turn.user ? (
                <div className={styles.previewUserWrap}>
                  {turn.user.attachments.length > 0 ? (
                    <div className={styles.previewAttList}>
                      {turn.user.attachments.map((att) =>
                        att.isImage && att.dataUrl ? (
                          <img
                            key={att.id}
                            src={att.dataUrl}
                            alt={att.name}
                            className={styles.previewAttImg}
                          />
                        ) : (
                          <span key={att.id} className={styles.previewAttFile}>
                            📎 {att.name}
                          </span>
                        )
                      )}
                    </div>
                  ) : null}
                  {turn.user.text ? (
                    <div className={styles.previewUserBubble}>{turn.user.text}</div>
                  ) : null}
                </div>
              ) : null}

              {turn.assistant ? (
                <div>
                  {turn.assistant.thinkingText ? (
                    <details className={styles.previewThinking}>
                      <summary>
                        {turn.assistant.thinkingDurationSeconds !== null
                          ? t('messageThinkDuration', {
                              count: turn.assistant.thinkingDurationSeconds,
                            })
                          : t('thinkingSwitch')}
                      </summary>
                      <div className={styles.previewThinkingBody}>
                        {turn.assistant.thinkingText}
                      </div>
                    </details>
                  ) : null}

                  {turn.assistant.answerMarkdown ? (
                    <Markdown
                      content={turn.assistant.answerMarkdown}
                      loading={false}
                      cacheKey={turn.id}
                      disableLink={false}
                      sources={turn.assistant.sources.map((src) => ({
                        ...src,
                        publishedAt: null,
                        snippet: null,
                        siteIcon: null,
                      }))}
                    />
                  ) : null}

                  {turn.assistant.sources.length > 0 ? (
                    <div className={styles.previewSources}>
                      <div>{t('searchResult')}</div>
                      <ol>
                        {turn.assistant.sources.map((src) => (
                          <li key={src.index}>
                            <a href={src.url} target="_blank" rel="noreferrer">
                              {src.title || src.url}
                            </a>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          ))}
        </div>

        <footer className={styles.previewFooter}>
          <span>{bundle.brandName}</span>
          <span>{t('contentCaveat')}</span>
        </footer>
      </article>
    </div>
  )
}
