import { loadFile } from '../../services/chat/db.js'
import type { ExportTurnData, ResolvedMediaEntry } from './types.js'

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g
const HTML_IMG_SRC_RE = /<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024

export const blobToDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('Failed to read blob as Data URL'))
      }
    }
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'))
    reader.readAsDataURL(blob)
  })

export const dataUrlToBytes = (dataUrl: string): { mimeType: string; bytes: Uint8Array } | null => {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl)
  if (!match) {
    return null
  }
  const mimeType = match[1] || 'application/octet-stream'
  const isBase64 = Boolean(match[2])
  const payload = match[3] || ''
  try {
    if (isBase64) {
      const binary = atob(payload)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
      }
      return { mimeType, bytes }
    }
    const decoded = decodeURIComponent(payload)
    return { mimeType, bytes: new TextEncoder().encode(decoded) }
  } catch {
    return null
  }
}

export const probeImageDimensions = (
  dataUrl: string
): Promise<{ width: number; height: number } | null> => {
  if (typeof Image === 'undefined') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      resolve({
        width: img.naturalWidth || img.width || 320,
        height: img.naturalHeight || img.height || 240,
      })
    }
    img.onerror = () => resolve(null)
    img.src = dataUrl
  })
}

const isSameOriginOrRelative = (url: string): boolean => {
  if (typeof location === 'undefined') {
    return false
  }
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(url)) {
    return true
  }
  try {
    return new URL(url).origin === location.origin
  } catch {
    return false
  }
}

const canvasFallbackToDataUrl = (url: string): Promise<string | null> => {
  if (typeof Image === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width
        const height = img.naturalHeight || img.height
        if (!width || !height) {
          resolve(null)
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.drawImage(img, 0, 0)
        resolve(canvas.toDataURL('image/png'))
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = url
  })
}

/**
 * 将外部或相对路径图片转为内联 Data URL，避免导出长图/单文件 HTML 时出现跨域或鉴权裂图。
 * 若远程站点拒绝 CORS，优雅降级返回 null，不中断整体导出。
 */
export const fetchImageAsDataUrl = async (
  url: string,
  signal?: AbortSignal
): Promise<string | null> => {
  const trimmed = url.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.startsWith('data:image/')) {
    return trimmed
  }
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  try {
    const response = await fetch(trimmed, {
      mode: isSameOriginOrRelative(trimmed) ? 'same-origin' : 'cors',
      credentials: isSameOriginOrRelative(trimmed) ? 'same-origin' : 'omit',
      signal,
    })
    if (response.ok) {
      const blob = await response.blob()
      if (blob.size > 0 && blob.size <= MAX_INLINE_IMAGE_BYTES) {
        const mime = blob.type || ''
        if (!mime || mime.startsWith('image/')) {
          return await blobToDataUrl(blob)
        }
      }
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
  }

  return canvasFallbackToDataUrl(trimmed)
}

/** 提取 Markdown 正文中的图片地址（含标准语法与内联 img 标签） */
export const extractMarkdownImageUrls = (markdown: string): string[] => {
  const urls = new Set<string>()
  MARKDOWN_IMAGE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MARKDOWN_IMAGE_RE.exec(markdown)) !== null) {
    if (match[1]) {
      urls.add(match[1])
    }
  }
  HTML_IMG_SRC_RE.lastIndex = 0
  while ((match = HTML_IMG_SRC_RE.exec(markdown)) !== null) {
    if (match[1]) {
      urls.add(match[1])
    }
  }
  return Array.from(urls)
}

/**
 * 批量解析并内联选中对话组中的所有图片资源：
 * 1. 用户消息中的内存缓存图片附件（loadFile）
 * 2. AI 回复 Markdown 中引用的外部图片 URL
 */
export const resolveTurnsMedia = async (
  turns: readonly ExportTurnData[],
  signal?: AbortSignal
): Promise<{
  turns: ExportTurnData[]
  imageMap: Map<string, ResolvedMediaEntry>
}> => {
  const imageMap = new Map<string, ResolvedMediaEntry>()
  const externalUrls = new Set<string>()

  const resolvedTurns: ExportTurnData[] = []

  for (const turn of turns) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    let nextUser = turn.user
    if (turn.user && turn.user.attachments.length > 0) {
      const resolvedAttachments = await Promise.all(
        turn.user.attachments.map(async (attachment) => {
          if (!attachment.isImage || attachment.dataUrl) {
            return attachment
          }
          const blob = await loadFile(attachment.id).catch(() => undefined)
          if (!blob) {
            return attachment
          }
          try {
            const dataUrl = await blobToDataUrl(blob)
            const dims = await probeImageDimensions(dataUrl)
            return {
              ...attachment,
              dataUrl,
              width: dims?.width,
              height: dims?.height,
            }
          } catch {
            return attachment
          }
        })
      )
      nextUser = { ...turn.user, attachments: resolvedAttachments }
    }

    if (turn.assistant?.answerMarkdown) {
      for (const url of extractMarkdownImageUrls(turn.assistant.answerMarkdown)) {
        externalUrls.add(url)
      }
    }

    resolvedTurns.push({
      ...turn,
      ...(nextUser ? { user: nextUser } : {}),
    })
  }

  for (const url of externalUrls) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const dataUrl = await fetchImageAsDataUrl(url, signal)
    if (dataUrl) {
      const dims = await probeImageDimensions(dataUrl)
      imageMap.set(url, {
        dataUrl,
        width: dims?.width ?? 480,
        height: dims?.height ?? 320,
      })
    }
  }

  return { turns: resolvedTurns, imageMap }
}
