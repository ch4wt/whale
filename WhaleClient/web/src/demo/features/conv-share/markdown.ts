import type { ExportBundle, ExportSource, ExportTurnData } from './types.js'

const formatExportTimestamp = (timestamp: number): string => {
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const formatFileSize = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const resolveCitationsToMarkdown = (
  markdown: string,
  sources: readonly ExportSource[]
): string => {
  if (!markdown || sources.length === 0) {
    return markdown.replace(/\[citation:\d+\]/g, '')
  }
  const byIndex = new Map(sources.map((source) => [source.index, source]))
  return markdown.replace(/\[citation:(\d+)\]/g, (_match, rawIndex: string) => {
    const source = byIndex.get(Number(rawIndex))
    if (!source) return ''
    return `[[${source.index}]](${source.url})`
  })
}

const quoteMultiline = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n')

const serializeTurn = (
  turn: ExportTurnData,
  turnNumber: number,
  totalTurns: number,
  brandName: string
): string => {
  const sections: string[] = []
  if (totalTurns > 1) {
    sections.push(`## 对话 ${turnNumber}`)
  }

  if (turn.user) {
    const userLines: string[] = ['### 用户']
    if (turn.user.attachments.length > 0) {
      const attachmentLines = turn.user.attachments.map(
        (file) => `- ${file.isImage ? '🖼️' : '📎'} \`${file.name}\` (${formatFileSize(file.size)})`
      )
      userLines.push(attachmentLines.join('\n'))
    }
    if (turn.user.text.trim()) {
      userLines.push(turn.user.text.trim())
    }
    sections.push(userLines.join('\n\n'))
  }

  if (turn.assistant) {
    const assistantLines: string[] = [`### ${brandName || 'AI'}`]

    if (turn.assistant.thinkingText.trim()) {
      const durationLabel =
        turn.assistant.thinkingDurationSeconds !== null
          ? `深度思考过程（用时 ${turn.assistant.thinkingDurationSeconds} 秒）`
          : '深度思考过程'
      assistantLines.push(
        `<details>\n<summary>${durationLabel}</summary>\n\n${quoteMultiline(turn.assistant.thinkingText.trim())}\n\n</details>`
      )
    }

    const answerMd = resolveCitationsToMarkdown(
      turn.assistant.answerMarkdown,
      turn.assistant.sources
    ).trim()
    if (answerMd) {
      assistantLines.push(answerMd)
    }

    if (turn.assistant.sources.length > 0) {
      const refs = turn.assistant.sources.map(
        (source) => `${source.index}. [${source.title || source.url}](${source.url})`
      )
      assistantLines.push(`**参考来源**\n\n${refs.join('\n')}`)
    }

    sections.push(assistantLines.join('\n\n'))
  }

  return sections.join('\n\n')
}

/**
 * 将选中的对话组序列化为规范的 Markdown 文档：
 * - 完整保留标题、列表、围栏代码块语言标识、表格、引用及加粗斜体
 * - AI 思考过程使用 <details> 折叠块优雅包裹
 * - 引用角标 [citation:N] 转为可点击编号链接并附参考来源列表
 */
export const exportTurnsToMarkdown = (bundle: ExportBundle): string => {
  const title = bundle.title.trim() || '新对话'
  const header = [
    `# ${title}`,
    '',
    `> 导出时间：${formatExportTimestamp(bundle.exportedAt)} · 共 ${bundle.turns.length} 组对话 · 来源：${bundle.brandName || 'Whale Chat'}`,
  ].join('\n')

  const body = bundle.turns
    .map((turn, index) => serializeTurn(turn, index + 1, bundle.turns.length, bundle.brandName))
    .join('\n\n---\n\n')

  return `${header}\n\n---\n\n${body}\n`
}

export const createMarkdownBlob = (bundle: ExportBundle): Blob =>
  new Blob([exportTurnsToMarkdown(bundle)], { type: 'text/markdown;charset=utf-8' })
