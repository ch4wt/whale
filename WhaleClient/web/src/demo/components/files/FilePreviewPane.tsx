import { Suspense, lazy } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { closePreview, usePreviewFile } from '../../services/previewState.js'
import styles from './PdfPreview.module.css'
import { TextPreview } from './TextPreview.js'

const LazyPdfPreview = lazy(() =>
  import('./PdfPreview.js').then((mod) => ({ default: mod.PdfPreview }))
)

/** 预览作为聊天布局的右侧兄弟节点，打开时压缩聊天区，而不是盖住它。 */
export const FilePreviewPane = () => {
  const t = useTranslate()
  const file = usePreviewFile()
  if (!file) return null
  if (file.kind === 'pdf') {
    return (
      <Suspense
        fallback={
          <section className={styles.panel} role="dialog" aria-label={file.name}>
            <div className={styles.loading}>{t('previewLoadingPdf')}</div>
          </section>
        }
      >
        <LazyPdfPreview url={file.url} name={file.name} onClose={closePreview} />
      </Suspense>
    )
  }
  return (
    <TextPreview
      url={file.url}
      name={file.name}
      kind={file.kind}
      language={file.language}
      onClose={closePreview}
    />
  )
}
