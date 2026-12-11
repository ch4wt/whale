const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*]/g
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

const stripControlChars = (input: string): string => {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i]
    } else {
      out += ' '
    }
  }
  return out
}

/**
 * 清洗会话标题作为导出文件名：
 * - 过滤各操作系统非法字符与控制字符
 * - 合并连续空白并去除首尾点号/空格
 * - 按 Unicode 码点截断长度，避免截断代理对或 emoji
 */
export const sanitizeExportBasename = (
  title: string,
  fallback = 'conversation',
  maxLength = 50
): string => {
  const cleaned = stripControlChars(title)
    .replace(ILLEGAL_FILENAME_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')

  const truncated = Array.from(cleaned)
    .slice(0, Math.max(1, maxLength))
    .join('')
    .replace(/[.\s]+$/g, '')

  if (!truncated || WINDOWS_RESERVED_NAME.test(truncated)) {
    return fallback
  }
  return truncated
}

export const buildExportFilename = (
  title: string,
  ext: 'docx' | 'md' | 'png' | 'html',
  fallback = 'conversation',
  maxLength = 50
): string => `${sanitizeExportBasename(title, fallback, maxLength)}.${ext}`

export const triggerBlobDownload = (blob: Blob, filename: string): void => {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noreferrer'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
