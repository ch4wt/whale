import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getPreviewLanguage } from '../../services/attachments.js'
import type { PreviewKind } from '../../services/previewState.js'
import { CodeBlock } from '../markdown/CodeBlock.js'
import { Markdown } from '../markdown/Markdown.js'
import styles from './PdfPreview.module.css'
import { usePreviewResize } from './usePreviewResize.js'

const MAX_PREVIEW_CHARS = 65536

const CloseIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path d="m14.19 13.13-1.06 1.06L1.81 2.87 2.87 1.81l11.32 11.32Z" fill="currentColor" />
    <path d="M13.13 1.81 14.19 2.87 2.87 14.19 1.81 13.13 13.13 1.81Z" fill="currentColor" />
  </svg>
)

export const TextPreview = ({
  url,
  name,
  kind = 'text',
  language,
  onClose,
}: {
  url: string
  name: string
  kind?: Exclude<PreviewKind, 'pdf'>
  language?: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const { panelRef, handleProps, style } = usePreviewResize()
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [markdownMode, setMarkdownMode] = useState<'rendered' | 'source'>('rendered')

  const resolvedLanguage = language ?? getPreviewLanguage(name)
  const isMarkdown = resolvedLanguage === 'markdown'
  const isCode = kind === 'code' || Boolean(resolvedLanguage)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    const load = async () => {
      try {
        const response = await fetch(url)
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const value = await response.text()
        if (!cancelled) setText(value)
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [url])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const truncated = text.length > MAX_PREVIEW_CHARS
  const displayText = truncated ? text.slice(0, MAX_PREVIEW_CHARS) : text

  return (
    <section className={styles.panel} ref={panelRef} style={style} role="dialog" aria-label={name}>
      <div className={styles.resizeHandle} {...handleProps} />
      <header className={styles.header}>
        <div className={styles.heading} role="heading" title={name}>
          {name}
        </div>
        {isMarkdown && !loading && !failed ? (
          <div className={styles.modeSwitch}>
            <button
              type="button"
              className={styles.modeButton}
              aria-pressed={markdownMode === 'rendered'}
              onClick={() => setMarkdownMode('rendered')}
            >
              {t('previewModeRendered')}
            </button>
            <button
              type="button"
              className={styles.modeButton}
              aria-pressed={markdownMode === 'source'}
              onClick={() => setMarkdownMode('source')}
            >
              {t('previewModeSource')}
            </button>
          </div>
        ) : null}
        <button type="button" className={styles.close} aria-label={t('previewClose')} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <div className={styles.textScroll}>
        {failed ? (
          <div className={styles.failed}>{t('previewOpenFailed')}</div>
        ) : loading ? (
          <div className={styles.loading}>{t('previewLoadingFile')}</div>
        ) : (
          <>
            {isMarkdown && markdownMode === 'rendered' ? (
              <div className={styles.markdownContainer}>
                <Markdown
                  content={displayText}
                  loading={false}
                  cacheKey={`preview:${name}`}
                  disableLink={false}
                />
              </div>
            ) : isCode ? (
              <div className={styles.codeContainer}>
                <CodeBlock code={displayText} infostring={resolvedLanguage ?? 'text'} />
              </div>
            ) : (
              <pre className={styles.textBody}>{displayText}</pre>
            )}
            {truncated ? <div className={styles.textNote}>{t('previewTruncated')}</div> : null}
          </>
        )}
      </div>
    </section>
  )
}
