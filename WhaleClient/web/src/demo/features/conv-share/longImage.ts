import {
  EXPORT_CARD_CSS,
  renderExportFooterHtml,
  renderExportHeaderHtml,
  renderTurnCardHtml,
} from './htmlExport.js'
import { encodePngFromRgbaStrips, type RgbaStrip } from './pngEncoder.js'
import type { ExportBundle } from './types.js'

export type VerticalSlice = {
  top: number
  height: number
}

const EXPORT_CSS_WIDTH = 760
/**
 * 单片最大 CSS 高度：2x DPR 下约 5600px 高（1520 × 5600 ≈ 8.5M 像素），
 * 远低于 Chrome/Firefox 16,384px 单 Canvas 高度上限及 Safari 16.7M 像素面积上限。
 */
export const MAX_SLICE_CSS_HEIGHT = 2800

/**
 * 将任意总高度切分为不重叠、无缝拼接的垂直分片区间。
 * 保证每片高度 <= maxSliceHeight，避免单 Canvas 超限截断。
 */
export const computeVerticalSlices = (
  totalHeight: number,
  maxSliceHeight = MAX_SLICE_CSS_HEIGHT
): VerticalSlice[] => {
  const safeTotal = Math.max(1, Math.ceil(totalHeight))
  const safeMax = Math.max(1, Math.floor(maxSliceHeight))
  const slices: VerticalSlice[] = []
  for (let top = 0; top < safeTotal; top += safeMax) {
    slices.push({
      top,
      height: Math.min(safeMax, safeTotal - top),
    })
  }
  return slices
}

const assertNotAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) {
    throw new DOMException('Export aborted', 'AbortError')
  }
}

const yieldFrame = (): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })

const waitForImagesLoaded = async (container: HTMLElement): Promise<void> => {
  const images = Array.from(container.querySelectorAll('img'))
  await Promise.all(
    images.map(async (img) => {
      if (!img.complete) {
        await new Promise<void>((resolve) => {
          img.addEventListener('load', () => resolve(), { once: true })
          img.addEventListener('error', () => resolve(), { once: true })
        })
      }
      if (typeof img.decode === 'function') {
        await img.decode().catch(() => undefined)
      }
    })
  )
}

const loadSvgToImage = (svgMarkup: string, signal?: AbortSignal): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    assertNotAborted(signal)
    const img = new Image()
    const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`
    const onAbort = () => {
      img.src = ''
      reject(new DOMException('Export aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    img.onload = () => {
      signal?.removeEventListener('abort', onAbort)
      resolve(img)
    }
    img.onerror = () => {
      signal?.removeEventListener('abort', onAbort)
      reject(new Error('Failed to rasterize SVG foreignObject chunk'))
    }
    img.src = encoded
  })

const rasterizeDomChunk = async ({
  serializedXhtml,
  width,
  slice,
  scale,
  bgColor,
  signal,
}: {
  serializedXhtml: string
  width: number
  slice: VerticalSlice
  scale: number
  bgColor: string
  signal?: AbortSignal
}): Promise<RgbaStrip> => {
  assertNotAborted(signal)
  const svgMarkup =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${slice.height}" viewBox="0 0 ${width} ${slice.height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${slice.height}">` +
    `<div xmlns="http://www.w3.org/1999/xhtml" style="width:${width}px;height:${slice.height}px;overflow:hidden;background:${bgColor};">` +
    `<style>${EXPORT_CARD_CSS}</style>` +
    `<div style="margin-top:-${slice.top}px;width:${width}px;">${serializedXhtml}</div>` +
    `</div>` +
    `</foreignObject>` +
    `</svg>`

  const img = await loadSvgToImage(svgMarkup, signal)
  assertNotAborted(signal)

  const physicalWidth = Math.round(width * scale)
  const physicalHeight = Math.round(slice.height * scale)
  const canvas = document.createElement('canvas')
  canvas.width = physicalWidth
  canvas.height = physicalHeight
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable')
  }
  ctx.fillStyle = bgColor
  ctx.fillRect(0, 0, physicalWidth, physicalHeight)
  ctx.scale(scale, scale)
  ctx.drawImage(img, 0, 0, width, slice.height)

  const imageData = ctx.getImageData(0, 0, physicalWidth, physicalHeight)
  // 主动释放画布缓冲，控制超长对话导出时的内存峰值
  canvas.width = 0
  canvas.height = 0
  return {
    height: physicalHeight,
    data: new Uint8Array(imageData.data.buffer),
  }
}

const wrapCanvasLines = (
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] => {
  const lines: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      lines.push('')
      continue
    }
    let current = ''
    for (const ch of rawLine) {
      const candidate = current + ch
      if (ctx.measureText(candidate).width > maxWidth && current) {
        lines.push(current)
        current = ch
      } else {
        current = candidate
      }
    }
    if (current) {
      lines.push(current)
    }
  }
  return lines
}

/**
 * 兜底纯 Canvas 2D 分片渲染器：在极少数不支持 SVG foreignObject 光栅化的 WebView 下启用。
 */
const fallbackCanvasLongImage = async (
  bundle: ExportBundle,
  theme: 'light' | 'dark',
  onProgress?: (percent: number) => void,
  signal?: AbortSignal
): Promise<Blob> => {
  const width = EXPORT_CSS_WIDTH
  const scale = 2
  const paddingX = 36
  const contentWidth = width - paddingX * 2
  const bg = theme === 'dark' ? '#151517' : '#FFFFFF'
  const textPrimary = theme === 'dark' ? '#F3F4F6' : '#111827'
  const textMuted = theme === 'dark' ? '#9CA3AF' : '#6B7280'
  const brandColor = theme === 'dark' ? '#5686FE' : '#3B66F5'

  const measureCanvas = document.createElement('canvas')
  const mctx = measureCanvas.getContext('2d')
  if (!mctx) {
    throw new Error('Canvas 2D context unavailable')
  }

  type DrawLine = { text: string; font: string; color: string; y: number }
  const drawLines: DrawLine[] = []
  let cursorY = 40

  mctx.font = 'bold 22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
  for (const line of wrapCanvasLines(mctx, bundle.title || '新对话', contentWidth)) {
    drawLines.push({ text: line, font: mctx.font, color: textPrimary, y: cursorY })
    cursorY += 32
  }
  cursorY += 16

  for (const turn of bundle.turns) {
    if (turn.user?.text) {
      mctx.font = 'bold 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
      drawLines.push({ text: '用户', font: mctx.font, color: brandColor, y: cursorY })
      cursorY += 24
      mctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
      for (const line of wrapCanvasLines(mctx, turn.user.text, contentWidth)) {
        drawLines.push({ text: line, font: mctx.font, color: textPrimary, y: cursorY })
        cursorY += 24
      }
      cursorY += 16
    }
    if (turn.assistant?.answerText) {
      mctx.font = 'bold 14px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
      drawLines.push({
        text: bundle.brandName || 'AI',
        font: mctx.font,
        color: textMuted,
        y: cursorY,
      })
      cursorY += 24
      mctx.font = '15px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
      for (const line of wrapCanvasLines(mctx, turn.assistant.answerText, contentWidth)) {
        drawLines.push({ text: line, font: mctx.font, color: textPrimary, y: cursorY })
        cursorY += 24
      }
      cursorY += 22
    }
  }

  const totalHeight = Math.max(200, cursorY + 40)
  const slices = computeVerticalSlices(totalHeight, MAX_SLICE_CSS_HEIGHT)
  const strips: RgbaStrip[] = []
  const physicalWidth = width * scale

  for (let i = 0; i < slices.length; i++) {
    assertNotAborted(signal)
    const slice = slices[i]
    const physicalHeight = slice.height * scale
    const canvas = document.createElement('canvas')
    canvas.width = physicalWidth
    canvas.height = physicalHeight
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) throw new Error('Canvas 2D context unavailable')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, physicalWidth, physicalHeight)
    ctx.scale(scale, scale)
    ctx.textBaseline = 'top'

    for (const line of drawLines) {
      if (line.y + 36 < slice.top || line.y > slice.top + slice.height) {
        continue
      }
      ctx.font = line.font
      ctx.fillStyle = line.color
      ctx.fillText(line.text, paddingX, line.y - slice.top)
    }

    const imageData = ctx.getImageData(0, 0, physicalWidth, physicalHeight)
    strips.push({
      height: physicalHeight,
      data: new Uint8Array(imageData.data.buffer),
    })
    canvas.width = 0
    canvas.height = 0
    onProgress?.(Math.round(((i + 1) / slices.length) * 90))
    await yieldFrame()
  }

  const pngBytes = encodePngFromRgbaStrips(physicalWidth, strips)
  onProgress?.(100)
  const copy = new Uint8Array(pngBytes.byteLength)
  copy.set(pngBytes)
  return new Blob([copy], { type: 'image/png' })
}

/**
 * 离屏构建高清对话长图（PNG）：
 * - 独立排版卡片（含标题、导出时间、精美气泡与排版、代码块、表格、内联图片与底部水印）
 * - 自动按垂直分片光栅化（Chunked Rasterization），每片远低于浏览器 16,000px Canvas 上限
 * - 通过多段流式 PNG 编码拼接为完整高清长图，支持实时进度回调与 AbortSignal 取消
 */
export const exportTurnsToLongImageBlob = async (
  bundle: ExportBundle,
  options: {
    theme?: 'light' | 'dark'
    onProgress?: (percent: number) => void
    signal?: AbortSignal
  } = {}
): Promise<Blob> => {
  const { onProgress, signal } = options
  assertNotAborted(signal)

  const theme: 'light' | 'dark' =
    options.theme ??
    (typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
      ? 'dark'
      : 'light')
  const bgColor = theme === 'dark' ? '#151517' : '#FFFFFF'
  const scale = Math.min(2, Math.max(1.5, window.devicePixelRatio || 2))
  const width = EXPORT_CSS_WIDTH

  onProgress?.(5)

  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText =
    `position:fixed;left:-100000px;top:0;width:${width}px;pointer-events:none;opacity:0;z-index:-1;`

  const styleEl = document.createElement('style')
  styleEl.textContent = EXPORT_CARD_CSS
  host.appendChild(styleEl)

  const article = document.createElement('article')
  article.className = 'cs-doc'
  article.setAttribute('data-theme', theme)
  article.style.width = `${width}px`
  article.innerHTML =
    `${renderExportHeaderHtml(bundle)}` +
    `<main class="cs-turns">${bundle.turns
      .map((turn) => renderTurnCardHtml(turn, bundle, { collapsibleThinking: false }))
      .join('')}</main>` +
    `${renderExportFooterHtml(bundle)}`
  host.appendChild(article)

  document.body.appendChild(host)

  try {
    await waitForImagesLoaded(article)
    assertNotAborted(signal)

    const measuredHeight = Math.max(
      120,
      Math.ceil(article.getBoundingClientRect().height || article.scrollHeight)
    )
    const serializedXhtml = new XMLSerializer().serializeToString(article)
    const slices = computeVerticalSlices(measuredHeight, MAX_SLICE_CSS_HEIGHT)
    const strips: RgbaStrip[] = []

    onProgress?.(12)

    for (let i = 0; i < slices.length; i++) {
      assertNotAborted(signal)
      const strip = await rasterizeDomChunk({
        serializedXhtml,
        width,
        slice: slices[i],
        scale,
        bgColor,
        signal,
      })
      strips.push(strip)
      onProgress?.(12 + Math.round(((i + 1) / slices.length) * 78))
      await yieldFrame()
    }

    assertNotAborted(signal)
    const physicalWidth = Math.round(width * scale)
    const pngBytes = encodePngFromRgbaStrips(physicalWidth, strips)
    onProgress?.(100)
    const copy = new Uint8Array(pngBytes.byteLength)
    copy.set(pngBytes)
    return new Blob([copy], { type: 'image/png' })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
    return fallbackCanvasLongImage(bundle, theme, onProgress, signal)
  } finally {
    host.remove()
  }
}
