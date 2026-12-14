import { useEffect, useMemo, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { useTranslate } from '../../i18n/index.js'
import styles from './PdfPreview.module.css'
import { usePreviewResize } from './usePreviewResize.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString()

const zoomOf = (value: number) => Math.max(10, Math.min(300, value))

/** 与官网一致的页渲染并发上限：低核/移动端 2，其余 4。 */
const pageConcurrency =
  typeof navigator !== 'undefined' &&
  (navigator.hardwareConcurrency || 0) >= 6 &&
  !/Mobi|Android|iPhone|iPad/u.test(navigator.userAgent)
    ? 4
    : 2

let activePages = 0
const pageWaiters: Array<() => void> = []

const acquirePageSlot = (): Promise<() => void> =>
  new Promise((resolve) => {
    const grant = () => {
      activePages += 1
      let released = false
      resolve(() => {
        if (released) return
        released = true
        activePages -= 1
        pageWaiters.shift()?.()
      })
    }
    if (activePages < pageConcurrency) grant()
    else pageWaiters.push(grant)
  })

const ZoomInIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path
      d="M7.65 6.35h2.5v1.3h-2.5v2.5h-1.3v-2.5h-2.5v-1.3h2.5v-2.5h1.3v2.5Z"
      fill="currentColor"
    />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M7 .35A6.65 6.65 0 1 0 7 13.65 6.65 6.65 0 0 0 7 .35Zm0 1.3a5.35 5.35 0 1 1 0 10.7A5.35 5.35 0 0 1 7 1.65Z"
      fill="currentColor"
    />
    <path d="m12.77 11.84 2.47 2.48-.92.92-2.47-2.48.92-.92Z" fill="currentColor" />
  </svg>
)

const ZoomOutIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path d="M10.17 7.67h-6.3v-1.3h6.3v1.3Z" fill="currentColor" />
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M7.02.37a6.65 6.65 0 1 0 0 13.3 6.65 6.65 0 0 0 0-13.3Zm0 1.3a5.35 5.35 0 1 1 0 10.7 5.35 5.35 0 0 1 0-10.7Z"
      fill="currentColor"
    />
    <path d="m12.74 11.88 2.48 2.48-.92.92-2.47-2.48.91-.92Z" fill="currentColor" />
  </svg>
)

const CloseIcon = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden>
    <path d="m14.19 13.13-1.06 1.06L1.81 2.87 2.87 1.81l11.32 11.32Z" fill="currentColor" />
    <path d="M13.13 1.81 14.19 2.87 2.87 14.19 1.81 13.13 13.13 1.81Z" fill="currentColor" />
  </svg>
)

const PdfPage = ({
  pdf,
  pageNumber,
  width,
  zoom,
  active,
  placeholderHeight,
}: {
  pdf: PDFDocumentProxy
  pageNumber: number
  width: number
  zoom: number
  active: boolean
  placeholderHeight: number
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState(placeholderHeight)

  useEffect(() => {
    if (!active || width <= 0) return undefined
    let cancelled = false
    let task: { cancel: () => void; promise: Promise<void> } | undefined
    let releaseSlot: (() => void) | undefined
    void acquirePageSlot().then((release) => {
      if (cancelled) {
        release()
        return
      }
      releaseSlot = release
      void pdf
        .getPage(pageNumber)
        .then((page) => {
          if (cancelled) return
          const base = page.getViewport({ scale: 1 })
          const scale = (width / base.width) * (zoom / 100)
          const viewport = page.getViewport({ scale })
          setHeight(viewport.height)
          const canvas = canvasRef.current
          const context = canvas?.getContext('2d')
          if (!canvas || !context) {
            releaseSlot?.()
            return
          }
          const ratio = window.devicePixelRatio || 1
          canvas.width = Math.floor(viewport.width * ratio)
          canvas.height = Math.floor(viewport.height * ratio)
          canvas.style.width = `${viewport.width}px`
          canvas.style.height = `${viewport.height}px`
          task = page.render({
            canvas,
            canvasContext: context,
            viewport,
            transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          })
          void task.promise
            .then(async () => {
              if (cancelled) return
              const container = textRef.current
              if (!container) return
              container.replaceChildren()
              container.style.width = `${viewport.width}px`
              container.style.height = `${viewport.height}px`
              container.style.setProperty('--scale-factor', String(scale))
              try {
                const textLayer = new pdfjsLib.TextLayer({
                  textContentSource: page.streamTextContent(),
                  container,
                  viewport,
                })
                await textLayer.render()
              } catch {
                // 文本层失败不影响画布阅读。
              }
            })
            .catch(() => undefined)
            .finally(() => releaseSlot?.())
        })
        .catch(() => releaseSlot?.())
    })
    return () => {
      cancelled = true
      task?.cancel()
      releaseSlot?.()
    }
  }, [pdf, pageNumber, width, zoom, active])

  return (
    <div
      className={styles.page}
      data-page-number={pageNumber}
      style={{ height: active ? height : placeholderHeight }}
    >
      {active ? (
        <>
          <canvas ref={canvasRef} />
          <div ref={textRef} className={styles.textLayer} />
        </>
      ) : null}
    </div>
  )
}

export const PdfPreview = ({
  url,
  name,
  onClose,
}: {
  url: string
  name: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const { panelRef, handleProps, style } = usePreviewResize()
  const scrollRef = useRef<HTMLDivElement>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [numPages, setNumPages] = useState(0)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(100)
  const [contentWidth, setContentWidth] = useState(0)
  const [pageInput, setPageInput] = useState('1')
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [pageSizes, setPageSizes] = useState<Array<{ width: number; height: number }>>([])
  const [visibleRange, setVisibleRange] = useState({ start: 1, end: 4 })
  const jumping = useRef(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    setPdf(null)
    setNumPages(0)
    setPage(1)
    const task = pdfjsLib.getDocument({ url })
    task.promise
      .then((document) => {
        if (cancelled) {
          void document.cleanup()
          return
        }
        setPdf(document)
        setNumPages(document.numPages)
        setLoading(false)
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false)
          setFailed(true)
        }
      })
    return () => {
      cancelled = true
      void task.destroy()
    }
  }, [url])

  useEffect(() => {
    if (!pdf || numPages === 0) {
      setPageSizes([])
      return undefined
    }
    let cancelled = false
    void Promise.all(
      Array.from({ length: numPages }, async (_, index) => {
        const pdfPage = await pdf.getPage(index + 1)
        const viewport = pdfPage.getViewport({ scale: 1 })
        return { width: viewport.width, height: viewport.height }
      })
    ).then((sizes) => {
      if (!cancelled) setPageSizes(sizes)
    })
    return () => {
      cancelled = true
    }
  }, [pdf, numPages])

  const pageHeights = useMemo(() => {
    if (contentWidth <= 0 || pageSizes.length === 0) return []
    return pageSizes.map((size) => size.height * (contentWidth / size.width) * (zoom / 100))
  }, [pageSizes, contentWidth, zoom])

  useEffect(() => {
    const node = scrollRef.current
    if (!node || pageHeights.length === 0) return undefined
    const update = () => {
      const top = node.scrollTop
      const bottom = top + node.clientHeight
      const overscan = 900
      let offset = 12
      let start = 0
      let end = 0
      for (let index = 0; index < pageHeights.length; index += 1) {
        const pageTop = offset
        const pageBottom = pageTop + pageHeights[index]
        if (start === 0 && pageBottom >= top - overscan) start = index + 1
        if (pageTop > bottom + overscan) break
        end = index + 1
        offset = pageBottom + 12
      }
      if (start === 0) start = pageHeights.length
      if (end < start) end = start
      setVisibleRange((previous) =>
        previous.start === start && previous.end === end ? previous : { start, end }
      )
    }
    update()
    node.addEventListener('scroll', update)
    return () => node.removeEventListener('scroll', update)
  }, [pageHeights])

  useEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const update = () => setContentWidth(Math.max(0, node.clientWidth - 20))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setPageInput(String(page))
  }, [page])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const onScroll = () => {
    const node = scrollRef.current
    if (!node || jumping.current) return
    const pages = [...node.querySelectorAll<HTMLElement>('[data-page-number]')]
    if (pages.length === 0) return
    const top = node.scrollTop
    const bottom = top + node.clientHeight
    let best = 1
    let bestVisible = -1
    for (const element of pages) {
      const start = element.offsetTop
      const end = start + element.clientHeight
      const visible = Math.max(0, Math.min(end, bottom) - Math.max(start, top))
      if (visible > bestVisible) {
        bestVisible = visible
        best = Number(element.dataset.pageNumber)
      }
    }
    setPage(best)
  }

  const jumpTo = (next: number) => {
    const target = Math.max(1, Math.min(numPages || 1, next))
    setPage(target)
    const node = scrollRef.current
    const element = node?.querySelector<HTMLElement>(`[data-page-number="${target}"]`)
    if (element) {
      jumping.current = true
      element.scrollIntoView({ block: 'start' })
      window.setTimeout(() => {
        jumping.current = false
      }, 80)
    }
  }

  return (
    <section className={styles.panel} ref={panelRef} style={style} role="dialog" aria-label={name}>
      <div className={styles.resizeHandle} {...handleProps} />
      <header className={styles.header}>
        <div className={styles.heading} role="heading" title={name}>
          {name}
        </div>
        {numPages > 0 ? (
          <div className={styles.toolbar}>
            <input
              className={styles.pageInput}
              value={pageInput}
              aria-label={t('previewPageNumber')}
              onChange={(event) => {
                const value = event.currentTarget.value.replaceAll(/\D/gu, '')
                setPageInput(value)
                if (value !== '') jumpTo(Number(value))
              }}
              onBlur={() => setPageInput(String(page))}
            />
            <span className={styles.pageTotal}>/ {numPages}</span>
            <span className={styles.divider} />
            <button
              type="button"
              className={styles.zoomButton}
              aria-label={t('previewZoomOut')}
              onClick={() => setZoom((value) => zoomOf(value - 20))}
            >
              <ZoomOutIcon />
            </button>
            <span className={styles.zoomValue}>{zoom}%</span>
            <button
              type="button"
              className={styles.zoomButton}
              aria-label={t('previewZoomIn')}
              onClick={() => setZoom((value) => zoomOf(value + 20))}
            >
              <ZoomInIcon />
            </button>
            <span className={styles.divider} />
          </div>
        ) : null}
        <button type="button" className={styles.close} aria-label={t('previewClose')} onClick={onClose}>
          <CloseIcon />
        </button>
      </header>
      <div ref={scrollRef} className={styles.scroll} onScroll={onScroll}>
        {failed ? (
          <div className={styles.failed}>{t('previewOpenFailed')}</div>
        ) : loading ? (
          <div className={styles.loading}>{t('previewLoadingPdf')}</div>
        ) : (
          <div className={styles.document}>
            {pdf && contentWidth > 0 && pageHeights.length === numPages
              ? Array.from({ length: numPages }, (_, index) => (
                  <PdfPage
                    key={index}
                    pdf={pdf}
                    pageNumber={index + 1}
                    width={contentWidth}
                    zoom={zoom}
                    active={index + 1 >= visibleRange.start && index + 1 <= visibleRange.end}
                    placeholderHeight={pageHeights[index]}
                  />
                ))
              : null}
          </div>
        )}
      </div>
    </section>
  )
}
