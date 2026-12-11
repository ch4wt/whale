import Prism from 'prismjs'
import type {
  BlockContent,
  DefinitionContent,
  List as ListNode,
  PhrasingContent,
  Table as TableNode,
} from 'mdast'
import { toMdAst } from '../../services/markdown/parse.js'
import { getHighlightLang, isHighlightLoaded } from '../../services/markdown/highlight.js'
import type { ExportBundle, ExportSource, ExportTurnData } from './types.js'

export const escapeHtml = (input: string): string =>
  input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

const sanitizeHref = (rawUrl: string): string | null => {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('data:image/')) return trimmed
  try {
    const parsed = new URL(trimmed, 'https://example.com')
    if (['http:', 'https:', 'mailto:'].includes(parsed.protocol)) {
      return /^https?:|^mailto:/i.test(trimmed) ? trimmed : parsed.toString()
    }
    return null
  } catch {
    return null
  }
}

const formatTimestamp = (ts: number): string => {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const formatFileSize = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const highlightCodeHtml = (code: string, infostring: string): string => {
  const lang = getHighlightLang(infostring)
  if (lang && isHighlightLoaded(lang) && Prism.languages[lang]) {
    return Prism.highlight(code, Prism.languages[lang], lang)
  }
  return escapeHtml(code)
}

const renderPhrasingHtml = (
  nodes: readonly PhrasingContent[],
  imageMap: ExportBundle['imageMap']
): string =>
  nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
          return escapeHtml(node.value).replace(/\r?\n/g, '<br/>')
        case 'break':
          return '<br/>'
        case 'strong':
          return `<strong>${renderPhrasingHtml(node.children, imageMap)}</strong>`
        case 'emphasis':
          return `<em>${renderPhrasingHtml(node.children, imageMap)}</em>`
        case 'inlineCode':
          return `<code class="cs-inline-code">${escapeHtml(node.value)}</code>`
        case 'inlineMath':
          return `<code class="cs-math-inline">${escapeHtml(node.value)}</code>`
        case 'link': {
          const href = sanitizeHref(node.url)
          const inner = renderPhrasingHtml(node.children, imageMap)
          return href
            ? `<a class="cs-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${inner}</a>`
            : inner
        }
        case 'image': {
          const resolved = imageMap.get(node.url)
          const src = resolved?.dataUrl ?? sanitizeHref(node.url)
          if (src) {
            return `<img class="cs-md-img" src="${escapeHtml(src)}" alt="${escapeHtml(node.alt || '')}"/>`
          }
          return escapeHtml(node.alt || node.url)
        }
        case 'citation': {
          const href = sanitizeHref(node.source.url)
          return href
            ? `<a class="cs-cite" href="${escapeHtml(href)}" target="_blank" rel="noreferrer" title="${escapeHtml(node.source.title)}">${node.source.index}</a>`
            : `<span class="cs-cite">${node.source.index}</span>`
        }
        case 'html':
          return /^<br\s*\/?>$/i.test(node.value) ? '<br/>' : escapeHtml(node.value)
        default:
          return ''
      }
    })
    .join('')

const renderTableHtml = (
  node: TableNode,
  imageMap: ExportBundle['imageMap']
): string => {
  const headerRow = node.children[0]
  const colCount = Math.max(1, ...node.children.map((row) => row.children.length))
  const thead = headerRow
    ? `<thead><tr>${Array.from({ length: colCount })
        .map((_, idx) => {
          const cell = headerRow.children[idx]
          return `<th>${cell ? renderPhrasingHtml(cell.children, imageMap) : ''}</th>`
        })
        .join('')}</tr></thead>`
    : ''
  const tbodyRows = node.children
    .slice(1)
    .map(
      (row) =>
        `<tr>${Array.from({ length: colCount })
          .map((_, idx) => {
            const cell = row.children[idx]
            return `<td>${cell ? renderPhrasingHtml(cell.children, imageMap) : ''}</td>`
          })
          .join('')}</tr>`
    )
    .join('')
  return `<div class="cs-table-wrap"><table class="cs-table">${thead}<tbody>${tbodyRows}</tbody></table></div>`
}

const renderListHtml = (
  node: ListNode,
  imageMap: ExportBundle['imageMap']
): string => {
  const tag = node.ordered ? 'ol' : 'ul'
  const startAttr = node.ordered && node.start && node.start !== 1 ? ` start="${node.start}"` : ''
  const items = node.children
    .map((item) => {
      const isTask = typeof item.checked === 'boolean'
      const checkbox = isTask
        ? `<span class="cs-task-box">${item.checked ? '☑' : '☐'}</span>`
        : ''
      const content = renderBlocksHtml(item.children, imageMap)
      return `<li class="${isTask ? 'cs-task-item' : ''}">${checkbox}${content}</li>`
    })
    .join('')
  return `<${tag}${startAttr} class="cs-list">${items}</${tag}>`
}

const renderBlocksHtml = (
  nodes: readonly (BlockContent | DefinitionContent)[],
  imageMap: ExportBundle['imageMap']
): string =>
  nodes
    .map((node) => {
      switch (node.type) {
        case 'heading': {
          const level = Math.max(1, Math.min(6, node.depth))
          return `<h${level} class="cs-h${level}">${renderPhrasingHtml(node.children, imageMap)}</h${level}>`
        }
        case 'paragraph':
          return `<p class="cs-p">${renderPhrasingHtml(node.children, imageMap)}</p>`
        case 'code': {
          const lang = (node.lang || 'text').trim() || 'text'
          return (
            `<div class="cs-code-block">` +
            `<div class="cs-code-header"><span>${escapeHtml(lang)}</span></div>` +
            `<pre class="cs-code-pre"><code>${highlightCodeHtml(node.value, lang)}</code></pre>` +
            `</div>`
          )
        }
        case 'math':
          return `<div class="cs-math-block"><code>${escapeHtml(node.value)}</code></div>`
        case 'blockquote':
          return `<blockquote class="cs-quote">${renderBlocksHtml(node.children, imageMap)}</blockquote>`
        case 'table':
          return renderTableHtml(node, imageMap)
        case 'list':
          return renderListHtml(node, imageMap)
        case 'thematicBreak':
          return '<hr class="cs-hr"/>'
        case 'html':
          return node.value.trim() ? `<p class="cs-p">${escapeHtml(node.value)}</p>` : ''
        default:
          return ''
      }
    })
    .join('')

export const renderMarkdownToExportHtml = (
  markdown: string,
  sources: readonly ExportSource[],
  imageMap: ExportBundle['imageMap']
): string => {
  if (!markdown.trim()) return ''
  const mdSources = sources.map((source) => ({
    ...source,
    publishedAt: null,
    snippet: null,
    siteIcon: null,
  }))
  const ast = toMdAst(markdown, { sources: mdSources, disableLink: false })
  return renderBlocksHtml(
    ast.children as (BlockContent | DefinitionContent)[],
    imageMap
  )
}

export const EXPORT_CARD_CSS = `
.cs-doc {
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", Roboto, sans-serif;
  color: var(--cs-text);
  background: var(--cs-bg);
  line-height: 1.7;
  font-size: 15px;
  -webkit-font-smoothing: antialiased;
}
.cs-doc, .cs-doc * { box-sizing: border-box; }
.cs-doc[data-theme="light"] {
  --cs-bg: #FFFFFF;
  --cs-surface: #F8FAFC;
  --cs-text: #111827;
  --cs-text-secondary: #4B5563;
  --cs-text-muted: #6B7280;
  --cs-border: #E5E7EB;
  --cs-user-bg: #EEF4FF;
  --cs-user-border: #DBEAFE;
  --cs-brand: #3B66F5;
  --cs-code-bg: #F6F8FA;
  --cs-code-header: #EDF0F5;
  --cs-inline-code-bg: #F1F5F9;
  --cs-table-head: #F3F4F6;
  --cs-think-bg: #F9FAFB;
  --cs-think-border: #CBD5E1;
}
.cs-doc[data-theme="dark"] {
  --cs-bg: #151517;
  --cs-surface: #1E1F22;
  --cs-text: #F3F4F6;
  --cs-text-secondary: #D1D5DB;
  --cs-text-muted: #9CA3AF;
  --cs-border: #2E3035;
  --cs-user-bg: #252A38;
  --cs-user-border: #33415C;
  --cs-brand: #5686FE;
  --cs-code-bg: #1B1C1E;
  --cs-code-header: #26282C;
  --cs-inline-code-bg: #2A2C30;
  --cs-table-head: #222428;
  --cs-think-bg: #1B1C1E;
  --cs-think-border: #4B5563;
}
.cs-header {
  padding: 28px 32px 20px;
  border-bottom: 1px solid var(--cs-border);
}
.cs-brand-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.cs-brand-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  object-fit: cover;
  border: 1px solid var(--cs-border);
}
.cs-brand-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--cs-brand);
}
.cs-title {
  margin: 0 0 8px;
  font-size: 22px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--cs-text);
  word-break: break-word;
}
.cs-meta {
  font-size: 12px;
  color: var(--cs-text-muted);
}
.cs-turns {
  padding: 24px 32px 16px;
}
.cs-turn {
  padding-bottom: 24px;
  margin-bottom: 24px;
  border-bottom: 1px solid var(--cs-border);
}
.cs-turn:last-child {
  border-bottom: none;
  margin-bottom: 0;
  padding-bottom: 8px;
}
.cs-user-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin-bottom: 18px;
}
.cs-user-attachments {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-bottom: 8px;
  max-width: 88%;
}
.cs-att-img {
  max-width: 240px;
  max-height: 240px;
  border-radius: 12px;
  border: 1px solid var(--cs-border);
  object-fit: cover;
  display: block;
}
.cs-att-file {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 10px;
  border: 1px solid var(--cs-border);
  background: var(--cs-surface);
  font-size: 13px;
  color: var(--cs-text-secondary);
}
.cs-user-bubble {
  max-width: 88%;
  padding: 12px 18px;
  border-radius: 18px 18px 4px 18px;
  background: var(--cs-user-bg);
  border: 1px solid var(--cs-user-border);
  color: var(--cs-text);
  font-size: 15px;
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}
.cs-assistant-wrap {
  width: 100%;
}
.cs-assistant-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}
.cs-assistant-avatar {
  width: 22px;
  height: 22px;
  border-radius: 50%;
  object-fit: cover;
}
.cs-thinking {
  margin: 0 0 14px;
  padding: 10px 14px;
  border-left: 3px solid var(--cs-think-border);
  border-radius: 0 10px 10px 0;
  background: var(--cs-think-bg);
  color: var(--cs-text-muted);
  font-size: 13px;
  line-height: 1.6;
}
.cs-thinking summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--cs-text-secondary);
  margin-bottom: 6px;
  list-style: none;
}
.cs-thinking-title {
  font-weight: 600;
  color: var(--cs-text-secondary);
  margin-bottom: 6px;
}
.cs-thinking-body {
  white-space: pre-wrap;
  word-break: break-word;
}
.cs-h1 { font-size: 21px; font-weight: 700; margin: 20px 0 10px; line-height: 1.35; }
.cs-h2 { font-size: 19px; font-weight: 700; margin: 18px 0 8px; line-height: 1.4; }
.cs-h3 { font-size: 17px; font-weight: 600; margin: 16px 0 8px; line-height: 1.45; }
.cs-h4, .cs-h5, .cs-h6 { font-size: 15px; font-weight: 600; margin: 14px 0 6px; }
.cs-p { margin: 0 0 12px; word-break: break-word; }
.cs-p:last-child { margin-bottom: 0; }
.cs-list { margin: 8px 0 12px; padding-left: 22px; }
.cs-list li { margin: 4px 0; }
.cs-task-item { list-style: none; margin-left: -18px; }
.cs-task-box { margin-right: 6px; color: var(--cs-brand); }
.cs-quote {
  margin: 12px 0;
  padding: 8px 14px;
  border-left: 3px solid var(--cs-brand);
  background: var(--cs-surface);
  color: var(--cs-text-secondary);
  border-radius: 0 8px 8px 0;
}
.cs-hr { border: none; height: 1px; background: var(--cs-border); margin: 18px 0; }
.cs-link { color: var(--cs-brand); text-decoration: none; word-break: break-all; }
.cs-link:hover { text-decoration: underline; }
.cs-inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.88em;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--cs-inline-code-bg);
}
.cs-code-block {
  margin: 14px 0;
  border-radius: 10px;
  border: 1px solid var(--cs-border);
  background: var(--cs-code-bg);
  overflow: hidden;
}
.cs-code-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 7px 14px;
  background: var(--cs-code-header);
  border-bottom: 1px solid var(--cs-border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  font-weight: 600;
  color: var(--cs-text-secondary);
}
.cs-code-pre {
  margin: 0;
  padding: 14px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 13px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-x: auto;
  color: var(--cs-text);
}
.cs-math-inline {
  font-family: "Times New Roman", Georgia, serif;
  font-style: italic;
  padding: 0 4px;
  color: var(--cs-brand);
}
.cs-math-block {
  margin: 12px 0;
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--cs-surface);
  border: 1px solid var(--cs-border);
  text-align: center;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  white-space: pre-wrap;
}
.cs-table-wrap {
  margin: 14px 0;
  overflow-x: auto;
  border-radius: 8px;
  border: 1px solid var(--cs-border);
}
.cs-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
}
.cs-table th, .cs-table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--cs-border);
  border-right: 1px solid var(--cs-border);
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
.cs-table th:last-child, .cs-table td:last-child { border-right: none; }
.cs-table tr:last-child td { border-bottom: none; }
.cs-table th {
  background: var(--cs-table-head);
  font-weight: 600;
  color: var(--cs-text);
}
.cs-md-img {
  max-width: 100%;
  border-radius: 10px;
  margin: 8px 0;
  display: block;
}
.cs-cite {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  margin: 0 2px;
  border-radius: 4px;
  background: var(--cs-inline-code-bg);
  color: var(--cs-brand);
  font-size: 11px;
  font-weight: 600;
  text-decoration: none;
  vertical-align: super;
}
.cs-sources {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px dashed var(--cs-border);
  font-size: 12px;
  color: var(--cs-text-muted);
}
.cs-sources-title {
  font-weight: 600;
  margin-bottom: 6px;
  color: var(--cs-text-secondary);
}
.cs-sources ol {
  margin: 0;
  padding-left: 18px;
}
.cs-sources li { margin: 3px 0; }
.cs-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 16px 32px 24px;
  border-top: 1px solid var(--cs-border);
  font-size: 12px;
  color: var(--cs-text-muted);
}
.token.comment, .token.prolog, .token.doctype, .token.cdata { color: #6B7280; }
.token.keyword, .token.operator, .token.important { color: #7C3AED; }
.token.string, .token.char, .token.attr-value { color: #059669; }
.token.function, .token.class-name { color: #2563EB; }
.token.number, .token.boolean, .token.constant { color: #D97706; }
.token.punctuation { color: #64748B; }
`

export const renderTurnCardHtml = (
  turn: ExportTurnData,
  bundle: ExportBundle,
  options: { collapsibleThinking: boolean }
): string => {
  const parts: string[] = []

  if (turn.user) {
    const attachmentsHtml =
      turn.user.attachments.length > 0
        ? `<div class="cs-user-attachments">${turn.user.attachments
            .map((att) =>
              att.isImage && att.dataUrl
                ? `<img class="cs-att-img" src="${escapeHtml(att.dataUrl)}" alt="${escapeHtml(att.name)}"/>`
                : `<span class="cs-att-file">📎 ${escapeHtml(att.name)} (${escapeHtml(formatFileSize(att.size))})</span>`
            )
            .join('')}</div>`
        : ''
    const bubbleHtml = turn.user.text.trim()
      ? `<div class="cs-user-bubble">${escapeHtml(turn.user.text.trim())}</div>`
      : ''
    parts.push(`<div class="cs-user-wrap">${attachmentsHtml}${bubbleHtml}</div>`)
  }

  if (turn.assistant) {
    const avatarHtml = bundle.brandAvatarDataUrl
      ? `<img class="cs-assistant-avatar" src="${escapeHtml(bundle.brandAvatarDataUrl)}" alt=""/>`
      : ''
    const headHtml = `<div class="cs-assistant-head">${avatarHtml}<span>${escapeHtml(bundle.brandName || 'AI')}</span></div>`

    let thinkingHtml = ''
    if (turn.assistant.thinkingText.trim()) {
      const label =
        turn.assistant.thinkingDurationSeconds !== null
          ? `深度思考过程（用时 ${turn.assistant.thinkingDurationSeconds} 秒）`
          : '深度思考过程'
      if (options.collapsibleThinking) {
        thinkingHtml =
          `<details class="cs-thinking" open>` +
          `<summary>${escapeHtml(label)}</summary>` +
          `<div class="cs-thinking-body">${escapeHtml(turn.assistant.thinkingText.trim())}</div>` +
          `</details>`
      } else {
        thinkingHtml =
          `<div class="cs-thinking">` +
          `<div class="cs-thinking-title">${escapeHtml(label)}</div>` +
          `<div class="cs-thinking-body">${escapeHtml(turn.assistant.thinkingText.trim())}</div>` +
          `</div>`
      }
    }

    const answerHtml = renderMarkdownToExportHtml(
      turn.assistant.answerMarkdown,
      turn.assistant.sources,
      bundle.imageMap
    )

    const sourcesHtml =
      turn.assistant.sources.length > 0
        ? `<div class="cs-sources"><div class="cs-sources-title">参考来源</div><ol>${turn.assistant.sources
            .map((source) => {
              const href = sanitizeHref(source.url)
              return href
                ? `<li><a class="cs-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(source.title || source.url)}</a></li>`
                : `<li>${escapeHtml(source.title || source.url)}</li>`
            })
            .join('')}</ol></div>`
        : ''

    parts.push(
      `<div class="cs-assistant-wrap">${headHtml}${thinkingHtml}<div class="cs-markdown">${answerHtml}</div>${sourcesHtml}</div>`
    )
  }

  return `<section class="cs-turn">${parts.join('')}</section>`
}

export const renderExportHeaderHtml = (bundle: ExportBundle): string => {
  const title = bundle.title.trim() || '新对话'
  const avatarHtml = bundle.brandAvatarDataUrl
    ? `<img class="cs-brand-avatar" src="${escapeHtml(bundle.brandAvatarDataUrl)}" alt=""/>`
    : ''
  return (
    `<header class="cs-header">` +
    `<div class="cs-brand-row">${avatarHtml}<span class="cs-brand-name">${escapeHtml(bundle.brandName || 'Whale Chat')}</span></div>` +
    `<h1 class="cs-title">${escapeHtml(title)}</h1>` +
    `<div class="cs-meta">导出时间：${escapeHtml(formatTimestamp(bundle.exportedAt))} · 共 ${bundle.turns.length} 组对话</div>` +
    `</header>`
  )
}

export const renderExportFooterHtml = (bundle: ExportBundle): string =>
  `<footer class="cs-footer">` +
  `<span>由 ${escapeHtml(bundle.brandName || 'Whale Chat')} 对话分享导出</span>` +
  `<span>内容由 AI 生成，请仔细甄别</span>` +
  `</footer>`

/**
 * 生成完全自包含的单文件 HTML（CSS 与图片均全内联，双击离线即可阅读，可直接发送微信/飞书）。
 */
export const exportTurnsToStandaloneHtml = (
  bundle: ExportBundle,
  theme: 'light' | 'dark' = 'light'
): string => {
  const title = bundle.title.trim() || '新对话'
  const turnsHtml = bundle.turns
    .map((turn) => renderTurnCardHtml(turn, bundle, { collapsibleThinking: true }))
    .join('')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${escapeHtml(title)} - ${escapeHtml(bundle.brandName || 'Whale Chat')}</title>
<style>
html, body { margin: 0; padding: 0; background: #F3F4F6; min-height: 100%; }
body[data-page-theme="dark"] { background: #0D0E10; }
.cs-page { max-width: 840px; margin: 24px auto; padding: 0 16px 40px; }
.cs-card { border-radius: 16px; overflow: hidden; box-shadow: 0 8px 30px rgba(0,0,0,0.08); }
.cs-toolbar { display: flex; justify-content: flex-end; margin-bottom: 12px; }
.cs-theme-btn {
  border: 1px solid #D1D5DB; background: #FFFFFF; color: #374151;
  border-radius: 9999px; padding: 6px 14px; font-size: 13px; cursor: pointer;
}
body[data-page-theme="dark"] .cs-theme-btn {
  border-color: #374151; background: #1F2937; color: #E5E7EB;
}
@media (max-width: 640px) {
  .cs-page { margin: 0; padding: 0; }
  .cs-card { border-radius: 0; box-shadow: none; }
  .cs-header, .cs-turns, .cs-footer { padding-left: 18px; padding-right: 18px; }
}
${EXPORT_CARD_CSS}
</style>
</head>
<body data-page-theme="${theme}">
<div class="cs-page">
  <div class="cs-toolbar">
    <button type="button" class="cs-theme-btn" id="cs-theme-toggle">切换深色 / 浅色</button>
  </div>
  <article class="cs-card cs-doc" id="cs-doc" data-theme="${theme}">
    ${renderExportHeaderHtml(bundle)}
    <main class="cs-turns">${turnsHtml}</main>
    ${renderExportFooterHtml(bundle)}
  </article>
</div>
<script>
(function(){
  var btn = document.getElementById('cs-theme-toggle');
  var doc = document.getElementById('cs-doc');
  if (!btn || !doc) return;
  btn.addEventListener('click', function(){
    var next = doc.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    doc.setAttribute('data-theme', next);
    document.body.setAttribute('data-page-theme', next);
  });
})();
</script>
</body>
</html>`
}

export const createStandaloneHtmlBlob = (
  bundle: ExportBundle,
  theme: 'light' | 'dark' = 'light'
): Blob =>
  new Blob([exportTurnsToStandaloneHtml(bundle, theme)], {
    type: 'text/html;charset=utf-8',
  })
