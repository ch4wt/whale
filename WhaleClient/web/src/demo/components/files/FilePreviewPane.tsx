import { Suspense, lazy, useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { fetchFileContent } from '../../services/api/client.js'
import { getFileViewType } from '../../services/attachments.js'
import { loadFile, saveFiles } from '../../services/chat/db.js'
import { closePreview, usePreviewFile, type PreviewFile } from '../../services/previewState.js'
import { useSettings } from '../../services/settings.js'
import styles from './PdfPreview.module.css'
import { TextPreview } from './TextPreview.js'
import { usePreviewResize } from './usePreviewResize.js'

const LazyPdfPreview = lazy(() =>
  import('./PdfPreview.js').then((mod) => ({ default: mod.PdfPreview }))
)

const CloseIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path d="m14.19 13.13-1.06 1.06L1.81 2.87 2.87 1.81l11.32 11.32Z" fill="currentColor" />
    <path d="M13.13 1.81 14.19 2.87 2.87 14.19 1.81 13.13 13.13 1.81Z" fill="currentColor" />
  </svg>
)

const PreviewStatusPane = ({
  name,
  error,
  loadingText,
}: {
  name: string
  error: boolean
  loadingText: string
}) => {
  const t = useTranslate()
  const { panelRef, handleProps, style } = usePreviewResize()

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closePreview()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  return (
    <section className={styles.panel} ref={panelRef} style={style} role="dialog" aria-label={name}>
      <div className={styles.resizeHandle} {...handleProps} />
      <header className={styles.header}>
        <div className={styles.heading} role="heading" title={name}>
          {name}
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.iconButton}
            title={t('previewClose')}
            aria-label={t('previewClose')}
            onClick={closePreview}
          >
            <CloseIcon />
          </button>
        </div>
      </header>
      <div className={styles.body}>
        {error ? (
          <div className={styles.error}>{t('previewOpenFailed')}</div>
        ) : (
          <div className={styles.loading}>{loadingText}</div>
        )}
      </div>
    </section>
  )
}

const useResolvedPreviewUrl = (file: PreviewFile | null) => {
  const key = file ? `${file.id}:${file.serverId ?? ''}:${file.url ?? ''}` : ''
  const [resolved, setResolved] = useState<{
    key: string
    url: string | null
    error: boolean
  } | null>(null)

  useEffect(() => {
    if (!file || (typeof file.url === 'string' && file.url)) return
    if (!file.serverId) {
      setResolved({ key, url: null, error: true })
      return
    }

    const serverId = file.serverId
    const controller = new AbortController()
    let objectUrl: string | null = null

    const loadRemote = async () => {
      try {
        const cached = await loadFile(file.id)
        const blob =
          cached ??
          (await fetchFileContent(
            useSettings.getState().apiKey ?? '',
            serverId,
            controller.signal
          ))
        if (!cached) {
          void saveFiles([{ id: file.id, blob }])
        }
        if (controller.signal.aborted) return
        const mimeType = getFileViewType(file.name) || blob.type || 'application/octet-stream'
        const typedBlob = blob.slice(0, blob.size, mimeType)
        objectUrl = URL.createObjectURL(typedBlob)
        setResolved({ key, url: objectUrl, error: false })
      } catch {
        if (!controller.signal.aborted) {
          setResolved({ key, url: null, error: true })
        }
      }
    }

    void loadRemote()
    return () => {
      controller.abort()
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [file, key])

  if (!file) return { url: null, error: false }
  if (typeof file.url === 'string' && file.url) return { url: file.url, error: false }
  if (resolved?.key === key) return { url: resolved.url, error: resolved.error }
  return { url: null, error: !file.serverId }
}

/** 预览作为聊天布局的右侧兄弟节点，打开时压缩聊天区，而不是盖住它。 */
export const FilePreviewPane = () => {
  const t = useTranslate()
  const file = usePreviewFile()
  const { url, error } = useResolvedPreviewUrl(file)

  if (!file) return null
  if (!url) {
    return (
      <PreviewStatusPane
        name={file.name}
        error={error}
        loadingText={t(file.kind === 'pdf' ? 'previewLoadingPdf' : 'previewLoadingFile')}
      />
    )
  }

  if (file.kind === 'pdf') {
    return (
      <Suspense
        fallback={
          <PreviewStatusPane
            name={file.name}
            error={false}
            loadingText={t('previewLoadingPdf')}
          />
        }
      >
        <LazyPdfPreview url={url} name={file.name} onClose={closePreview} />
      </Suspense>
    )
  }
  return (
    <TextPreview
      url={url}
      name={file.name}
      kind={file.kind}
      language={file.language}
      onClose={closePreview}
    />
  )
}
