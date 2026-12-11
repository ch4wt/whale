import { strToU8, zipSync } from 'fflate'
import type {
  BlockContent,
  DefinitionContent,
  List as ListNode,
  PhrasingContent,
  Table as TableNode,
} from 'mdast'
import { toMdAst } from '../../services/markdown/parse.js'
import { dataUrlToBytes } from './media.js'
import type { ExportBundle, ExportSource, ExportTurnData } from './types.js'

type TextStyle = {
  bold?: boolean
  italic?: boolean
  code?: boolean
  color?: string
  sizeHalfPt?: number
  font?: string
  underline?: boolean
  superscript?: boolean
}

type MediaEntry = {
  rId: string
  filename: string
  ext: string
  mimeType: string
  bytes: Uint8Array
}

type DocxBuildContext = {
  nextRelNum: number
  nextDocPrId: number
  hyperlinks: { rId: string; url: string }[]
  media: MediaEntry[]
  imageMap: ExportBundle['imageMap']
}

const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const CONTENT_WIDTH_TWIPS = 9026
const MAX_IMAGE_WIDTH_EMU = 5_300_000 // ~5.8 inches

/** 过滤 XML 1.0 非法控制字符并转义特殊实体 */
const escapeXml = (input: string): string => {
  let sanitized = ''
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    const isValid =
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code !== 0xfffe && code !== 0xffff)
    if (isValid) {
      sanitized += input[i]
    }
  }
  return sanitized
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const sanitizeHref = (rawUrl: string): string | null => {
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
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

const buildRunProps = (style: TextStyle): string => {
  const parts: string[] = []
  if (style.code) {
    parts.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>')
    parts.push('<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>')
  } else if (style.font) {
    const escaped = escapeXml(style.font)
    parts.push(
      `<w:rFonts w:ascii="${escaped}" w:hAnsi="${escaped}" w:eastAsia="${escaped}"/>`
    )
  }
  if (style.bold) parts.push('<w:b/><w:bCs/>')
  if (style.italic) parts.push('<w:i/><w:iCs/>')
  if (style.underline) parts.push('<w:u w:val="single"/>')
  if (style.color) parts.push(`<w:color w:val="${style.color}"/>`)
  if (style.sizeHalfPt) {
    parts.push(`<w:sz w:val="${style.sizeHalfPt}"/><w:szCs w:val="${style.sizeHalfPt}"/>`)
  }
  if (style.superscript) parts.push('<w:vertAlign w:val="superscript"/>')
  return parts.length > 0 ? `<w:rPr>${parts.join('')}</w:rPr>` : ''
}

const buildTextRun = (text: string, style: TextStyle = {}): string => {
  const rPr = buildRunProps(style)
  const lines = text.split(/\r?\n/)
  if (lines.length === 1) {
    return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(lines[0])}</w:t></w:r>`
  }
  return lines
    .map((line, index) => {
      const br = index > 0 ? '<w:br/>' : ''
      return `<w:r>${rPr}${br}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`
    })
    .join('')
}

const registerHyperlink = (ctx: DocxBuildContext, url: string): string => {
  const existing = ctx.hyperlinks.find((item) => item.url === url)
  if (existing) {
    return existing.rId
  }
  const rId = `rId${ctx.nextRelNum++}`
  ctx.hyperlinks.push({ rId, url })
  return rId
}

const mimeToExtension = (mimeType: string): string | null => {
  const normalized = mimeType.toLowerCase().split(';')[0].trim()
  if (normalized === 'image/png') return 'png'
  if (normalized === 'image/jpeg' || normalized === 'image/jpg') return 'jpeg'
  if (normalized === 'image/gif') return 'gif'
  if (normalized === 'image/webp') return 'webp'
  return null
}

const registerImageDrawing = (
  ctx: DocxBuildContext,
  dataUrl: string,
  widthPx: number,
  heightPx: number,
  altText: string
): string | null => {
  const decoded = dataUrlToBytes(dataUrl)
  if (!decoded) return null
  const ext = mimeToExtension(decoded.mimeType)
  if (!ext) return null

  const rId = `rId${ctx.nextRelNum++}`
  const docPrId = ctx.nextDocPrId++
  const filename = `image${docPrId}.${ext}`
  ctx.media.push({
    rId,
    filename,
    ext,
    mimeType: decoded.mimeType,
    bytes: decoded.bytes,
  })

  const safeW = Math.max(1, widthPx || 400)
  const safeH = Math.max(1, heightPx || 280)
  // 1 CSS px ≈ 9525 EMU
  let cx = Math.round(safeW * 9525)
  let cy = Math.round(safeH * 9525)
  if (cx > MAX_IMAGE_WIDTH_EMU) {
    const ratio = MAX_IMAGE_WIDTH_EMU / cx
    cx = MAX_IMAGE_WIDTH_EMU
    cy = Math.max(9525, Math.round(cy * ratio))
  }

  const nameAttr = escapeXml(altText || filename)
  return (
    `<w:r><w:drawing>` +
    `<wp:inline distT="0" distB="0" distL="0" distR="0">` +
    `<wp:extent cx="${cx}" cy="${cy}"/>` +
    `<wp:docPr id="${docPrId}" name="${nameAttr}"/>` +
    `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:nvPicPr><pic:cNvPr id="${docPrId}" name="${nameAttr}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
    `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  )
}

const renderPhrasingNodes = (
  nodes: readonly PhrasingContent[],
  ctx: DocxBuildContext,
  inherited: TextStyle = {}
): string => {
  let out = ''
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        out += buildTextRun(node.value, inherited)
        break
      case 'break':
        out += '<w:r><w:br/></w:r>'
        break
      case 'strong':
        out += renderPhrasingNodes(node.children, ctx, { ...inherited, bold: true })
        break
      case 'emphasis':
        out += renderPhrasingNodes(node.children, ctx, { ...inherited, italic: true })
        break
      case 'inlineCode':
        out += buildTextRun(node.value, {
          ...inherited,
          code: true,
          sizeHalfPt: inherited.sizeHalfPt ?? 19,
        })
        break
      case 'inlineMath':
        out += buildTextRun(node.value, {
          ...inherited,
          code: true,
          italic: true,
          color: '1D4ED8',
        })
        break
      case 'link': {
        const safeUrl = sanitizeHref(node.url)
        if (safeUrl) {
          const rId = registerHyperlink(ctx, safeUrl)
          const inner = renderPhrasingNodes(node.children, ctx, {
            ...inherited,
            color: '3B66F5',
            underline: true,
          })
          out += `<w:hyperlink r:id="${rId}" w:history="1">${inner}</w:hyperlink>`
        } else {
          out += renderPhrasingNodes(node.children, ctx, inherited)
        }
        break
      }
      case 'image': {
        const resolved = ctx.imageMap.get(node.url)
        const drawing = resolved
          ? registerImageDrawing(
              ctx,
              resolved.dataUrl,
              resolved.width,
              resolved.height,
              node.alt || 'image'
            )
          : null
        if (drawing) {
          out += drawing
        } else {
          const safeUrl = sanitizeHref(node.url)
          const label = node.alt ? `[图片: ${node.alt}]` : `[图片: ${node.url}]`
          if (safeUrl) {
            const rId = registerHyperlink(ctx, safeUrl)
            out += `<w:hyperlink r:id="${rId}" w:history="1">${buildTextRun(label, { ...inherited, color: '3B66F5', underline: true })}</w:hyperlink>`
          } else {
            out += buildTextRun(label, { ...inherited, color: '6B7280' })
          }
        }
        break
      }
      case 'citation': {
        const safeUrl = sanitizeHref(node.source.url)
        const label = `[${node.source.index}]`
        if (safeUrl) {
          const rId = registerHyperlink(ctx, safeUrl)
          out += `<w:hyperlink r:id="${rId}" w:history="1">${buildTextRun(label, { color: '3B66F5', sizeHalfPt: 16, superscript: true })}</w:hyperlink>`
        } else {
          out += buildTextRun(label, { color: '6B7280', sizeHalfPt: 16, superscript: true })
        }
        break
      }
      case 'html': {
        if (/^<br\s*\/?>$/i.test(node.value)) {
          out += '<w:r><w:br/></w:r>'
        } else {
          out += buildTextRun(node.value, inherited)
        }
        break
      }
      default:
        break
    }
  }
  return out
}

const buildParagraph = (runsXml: string, pPrInner = ''): string => {
  const pPr = pPrInner ? `<w:pPr>${pPrInner}</w:pPr>` : ''
  return `<w:p>${pPr}${runsXml}</w:p>`
}

const renderCodeBlockTable = (code: string, lang: string): string => {
  const label = (lang || 'text').trim() || 'text'
  const lines = code.replace(/\r\n/g, '\n').split('\n')
  const codeParagraphs = lines
    .map((line) =>
      buildParagraph(
        buildTextRun(line === '' ? ' ' : line, {
          font: 'Consolas',
          sizeHalfPt: 18,
          color: '1F2937',
        }),
        '<w:spacing w:before="0" w:after="20" w:line="260" w:lineRule="auto"/>'
      )
    )
    .join('')

  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:insideV w:val="none"/>` +
    `</w:tblBorders>` +
    `</w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="${CONTENT_WIDTH_TWIPS}"/></w:tblGrid>` +
    `<w:tr><w:tc>` +
    `<w:tcPr>` +
    `<w:tcW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="EDF0F5"/>` +
    `<w:tcMar><w:top w:w="70" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:left w:w="160" w:type="dxa"/><w:right w:w="160" w:type="dxa"/></w:tcMar>` +
    `</w:tcPr>` +
    buildParagraph(
      buildTextRun(label, { bold: true, font: 'Consolas', sizeHalfPt: 17, color: '4B5563' }),
      '<w:spacing w:before="0" w:after="0"/>'
    ) +
    `</w:tc></w:tr>` +
    `<w:tr><w:tc>` +
    `<w:tcPr>` +
    `<w:tcW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/>` +
    `<w:tcMar><w:top w:w="120" w:type="dxa"/><w:bottom w:w="120" w:type="dxa"/><w:left w:w="160" w:type="dxa"/><w:right w:w="160" w:type="dxa"/></w:tcMar>` +
    `</w:tcPr>` +
    codeParagraphs +
    `</w:tc></w:tr>` +
    `</w:tbl>` +
    `<w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>`
  )
}

const renderMarkdownTable = (node: TableNode, ctx: DocxBuildContext): string => {
  const colCount = Math.max(
    1,
    ...node.children.map((row) => row.children.length)
  )
  const colWidth = Math.floor(CONTENT_WIDTH_TWIPS / colCount)
  const gridCols = Array.from({ length: colCount })
    .map(() => `<w:gridCol w:w="${colWidth}"/>`)
    .join('')

  const rowsXml = node.children
    .map((row, rowIndex) => {
      const isHeader = rowIndex === 0
      const cellsXml = Array.from({ length: colCount })
        .map((_, colIndex) => {
          const cell = row.children[colIndex]
          const runs = cell
            ? renderPhrasingNodes(cell.children, ctx, {
                bold: isHeader,
                sizeHalfPt: 19,
                color: isHeader ? '111827' : '1F2937',
              })
            : ''
          const fill = isHeader ? 'F3F4F6' : rowIndex % 2 === 0 ? 'FAFAFA' : 'FFFFFF'
          return (
            `<w:tc><w:tcPr>` +
            `<w:tcW w:w="${colWidth}" w:type="dxa"/>` +
            `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` +
            `<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>` +
            `</w:tcPr>` +
            buildParagraph(runs, '<w:spacing w:before="0" w:after="0" w:line="280" w:lineRule="auto"/>') +
            `</w:tc>`
          )
        })
        .join('')
      const trPr = isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : ''
      return `<w:tr>${trPr}${cellsXml}</w:tr>`
    })
    .join('')

  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>` +
    `<w:left w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>` +
    `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>` +
    `</w:tblBorders>` +
    `</w:tblPr>` +
    `<w:tblGrid>${gridCols}</w:tblGrid>` +
    rowsXml +
    `</w:tbl>` +
    `<w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>`
  )
}

const renderList = (node: ListNode, ctx: DocxBuildContext, level: number): string => {
  const numId = node.ordered ? '2' : '1'
  const clampedLevel = Math.min(level, 3)
  let out = ''

  for (const item of node.children) {
    const isTask = typeof item.checked === 'boolean'
    const taskPrefix = isTask ? (item.checked ? '☑ ' : '☐ ') : ''
    let firstParagraphRendered = false

    for (const child of item.children) {
      if (child.type === 'paragraph') {
        const prefixRun =
          !firstParagraphRendered && taskPrefix
            ? buildTextRun(taskPrefix, { color: '3B66F5' })
            : ''
        const runs = prefixRun + renderPhrasingNodes(child.children, ctx, { sizeHalfPt: 21 })
        const numPr = !firstParagraphRendered && !isTask
          ? `<w:numPr><w:ilvl w:val="${clampedLevel}"/><w:numId w:val="${numId}"/></w:numPr>`
          : `<w:ind w:left="${(clampedLevel + 1) * 360}"/>`
        out += buildParagraph(
          runs,
          `${numPr}<w:spacing w:before="40" w:after="60" w:line="310" w:lineRule="auto"/>`
        )
        firstParagraphRendered = true
      } else if (child.type === 'list') {
        out += renderList(child, ctx, level + 1)
      } else {
        out += renderBlockNodes([child], ctx, { quote: false, listLevel: level + 1 })
      }
    }
  }
  return out
}

const renderBlockNodes = (
  nodes: readonly (BlockContent | DefinitionContent)[],
  ctx: DocxBuildContext,
  opts: { quote: boolean; listLevel: number }
): string => {
  let out = ''
  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        const depth = Math.max(1, Math.min(6, node.depth))
        const headingSizes: Record<number, number> = {
          1: 32,
          2: 28,
          3: 24,
          4: 22,
          5: 21,
          6: 20,
        }
        const runs = renderPhrasingNodes(node.children, ctx, {
          bold: true,
          sizeHalfPt: headingSizes[depth],
          color: '111827',
        })
        out += buildParagraph(
          runs,
          `<w:pStyle w:val="Heading${depth}"/><w:spacing w:before="200" w:after="100"/>`
        )
        break
      }
      case 'paragraph': {
        const runs = renderPhrasingNodes(node.children, ctx, {
          sizeHalfPt: 21,
          color: opts.quote ? '4B5563' : '1F2937',
        })
        const quoteProps = opts.quote
          ? '<w:pBdr><w:left w:val="single" w:sz="18" w:space="12" w:color="3B66F5"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/><w:ind w:left="240"/>'
          : ''
        out += buildParagraph(
          runs,
          `${quoteProps}<w:spacing w:before="40" w:after="120" w:line="320" w:lineRule="auto"/>`
        )
        break
      }
      case 'code':
        out += renderCodeBlockTable(node.value, node.lang || 'text')
        break
      case 'math':
        out += renderCodeBlockTable(node.value, 'math')
        break
      case 'table':
        out += renderMarkdownTable(node, ctx)
        break
      case 'list':
        out += renderList(node, ctx, opts.listLevel)
        break
      case 'blockquote':
        out += renderBlockNodes(node.children, ctx, {
          quote: true,
          listLevel: opts.listLevel,
        })
        break
      case 'thematicBreak':
        out += buildParagraph(
          '',
          '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="E5E7EB"/></w:pBdr><w:spacing w:before="140" w:after="140"/>'
        )
        break
      case 'html':
        if (node.value.trim()) {
          out += buildParagraph(
            buildTextRun(node.value, { sizeHalfPt: 20, color: '4B5563' }),
            '<w:spacing w:before="40" w:after="80"/>'
          )
        }
        break
      default:
        break
    }
  }
  return out
}

const renderUserBox = (turn: ExportTurnData, ctx: DocxBuildContext): string => {
  if (!turn.user) return ''
  const innerParagraphs: string[] = []
  innerParagraphs.push(
    buildParagraph(
      buildTextRun('用户', { bold: true, sizeHalfPt: 18, color: '3B66F5' }),
      '<w:spacing w:before="0" w:after="60"/>'
    )
  )

  for (const att of turn.user.attachments) {
    if (att.isImage && att.dataUrl) {
      const drawing = registerImageDrawing(
        ctx,
        att.dataUrl,
        att.width ?? 360,
        att.height ?? 240,
        att.name
      )
      if (drawing) {
        innerParagraphs.push(
          buildParagraph(drawing, '<w:spacing w:before="40" w:after="60"/>')
        )
        continue
      }
    }
    innerParagraphs.push(
      buildParagraph(
        buildTextRun(`📎 ${att.name} (${formatFileSize(att.size)})`, {
          sizeHalfPt: 18,
          color: '4B5563',
        }),
        '<w:spacing w:before="20" w:after="40"/>'
      )
    )
  }

  if (turn.user.text.trim()) {
    innerParagraphs.push(
      buildParagraph(
        buildTextRun(turn.user.text.trim(), { sizeHalfPt: 21, color: '111827' }),
        '<w:spacing w:before="20" w:after="0" w:line="320" w:lineRule="auto"/>'
      )
    )
  }

  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="single" w:sz="4" w:space="0" w:color="DCE8FF"/>` +
    `<w:left w:val="single" w:sz="18" w:space="0" w:color="3B66F5"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="0" w:color="DCE8FF"/>` +
    `<w:right w:val="single" w:sz="4" w:space="0" w:color="DCE8FF"/>` +
    `</w:tblBorders>` +
    `</w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="${CONTENT_WIDTH_TWIPS}"/></w:tblGrid>` +
    `<w:tr><w:tc>` +
    `<w:tcPr>` +
    `<w:tcW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="F3F7FF"/>` +
    `<w:tcMar><w:top w:w="130" w:type="dxa"/><w:bottom w:w="130" w:type="dxa"/><w:left w:w="180" w:type="dxa"/><w:right w:w="180" w:type="dxa"/></w:tcMar>` +
    `</w:tcPr>` +
    innerParagraphs.join('') +
    `</w:tc></w:tr></w:tbl>` +
    `<w:p><w:pPr><w:spacing w:before="0" w:after="120"/></w:pPr></w:p>`
  )
}

const renderThinkingBox = (thinkingText: string, seconds: number | null): string => {
  const label =
    seconds !== null ? `深度思考过程（用时 ${seconds} 秒）` : '深度思考过程'
  const paragraphs = [
    buildParagraph(
      buildTextRun(label, { bold: true, sizeHalfPt: 18, color: '6B7280' }),
      '<w:spacing w:before="0" w:after="60"/>'
    ),
    ...thinkingText
      .split(/\r?\n\r?\n/)
      .filter((chunk) => chunk.trim().length > 0)
      .map((chunk) =>
        buildParagraph(
          buildTextRun(chunk.trim(), { sizeHalfPt: 19, color: '6B7280' }),
          '<w:spacing w:before="20" w:after="60" w:line="290" w:lineRule="auto"/>'
        )
      ),
  ]

  return (
    `<w:tbl>` +
    `<w:tblPr>` +
    `<w:tblW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:tblBorders>` +
    `<w:top w:val="none"/><w:bottom w:val="none"/><w:right w:val="none"/>` +
    `<w:left w:val="single" w:sz="16" w:space="0" w:color="CBD5E1"/>` +
    `</w:tblBorders>` +
    `</w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="${CONTENT_WIDTH_TWIPS}"/></w:tblGrid>` +
    `<w:tr><w:tc>` +
    `<w:tcPr>` +
    `<w:tcW w:w="${CONTENT_WIDTH_TWIPS}" w:type="dxa"/>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="F9FAFB"/>` +
    `<w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="160" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tcMar>` +
    `</w:tcPr>` +
    paragraphs.join('') +
    `</w:tc></w:tr></w:tbl>` +
    `<w:p><w:pPr><w:spacing w:before="0" w:after="100"/></w:pPr></w:p>`
  )
}

const renderSourcesList = (
  sources: readonly ExportSource[],
  ctx: DocxBuildContext
): string => {
  if (sources.length === 0) return ''
  const parts: string[] = [
    buildParagraph(
      buildTextRun('参考来源', { bold: true, sizeHalfPt: 18, color: '4B5563' }),
      '<w:spacing w:before="100" w:after="60"/>'
    ),
  ]
  for (const source of sources) {
    const safeUrl = sanitizeHref(source.url)
    const prefix = buildTextRun(`${source.index}. `, { sizeHalfPt: 18, color: '6B7280' })
    const linkXml = safeUrl
      ? `<w:hyperlink r:id="${registerHyperlink(ctx, safeUrl)}" w:history="1">${buildTextRun(
          source.title || source.url,
          { sizeHalfPt: 18, color: '3B66F5', underline: true }
        )}</w:hyperlink>`
      : buildTextRun(source.title || source.url, { sizeHalfPt: 18, color: '4B5563' })
    parts.push(
      buildParagraph(prefix + linkXml, '<w:spacing w:before="20" w:after="40"/>')
    )
  }
  return parts.join('')
}

const buildStylesXml = (): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC" w:cs="Calibri"/>
        <w:sz w:val="21"/><w:szCs w:val="21"/>
        <w:color w:val="1F2937"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr><w:spacing w:after="100" w:line="300" w:lineRule="auto"/></w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="3"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading5">
    <w:name w:val="heading 5"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="4"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading6">
    <w:name w:val="heading 6"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:outlineLvl w:val="5"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr>
  </w:style>
</w:styles>`

const buildNumberingXml = (): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="780" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="▪"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1140" w:hanging="240"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="3"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1500" w:hanging="240"/></w:pPr></w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="260"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="780" w:hanging="260"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%3."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1140" w:hanging="260"/></w:pPr></w:lvl>
    <w:lvl w:ilvl="3"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%4."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1500" w:hanging="260"/></w:pPr></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`

const buildDocumentRelsXml = (ctx: DocxBuildContext): string => {
  const rels: string[] = [
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
  ]
  for (const link of ctx.hyperlinks) {
    rels.push(
      `<Relationship Id="${link.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(link.url)}" TargetMode="External"/>`
    )
  }
  for (const entry of ctx.media) {
    rels.push(
      `<Relationship Id="${entry.rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${entry.filename}"/>`
    )
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`
}

const buildContentTypesXml = (): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Default Extension="gif" ContentType="image/gif"/>
  <Default Extension="webp" ContentType="image/webp"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
</Types>`

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

/**
 * 将选中对话组打包为标准 OOXML .docx 字节流（零额外第三方依赖，复用 fflate 与 mdast）。
 * 完整还原标题层级、带底色与边框的代码块、表格、列表、引用、加粗斜体、超链接及内联图片。
 */
export const exportTurnsToDocxBytes = (bundle: ExportBundle): Uint8Array => {
  const ctx: DocxBuildContext = {
    nextRelNum: 3,
    nextDocPrId: 1,
    hyperlinks: [],
    media: [],
    imageMap: bundle.imageMap,
  }

  const title = bundle.title.trim() || '新对话'
  const metaText = `导出时间：${formatTimestamp(bundle.exportedAt)} · 共 ${bundle.turns.length} 组对话 · 来源：${bundle.brandName || 'Whale Chat'}`

  const bodyParts: string[] = [
    buildParagraph(
      buildTextRun(title, { bold: true, sizeHalfPt: 36, color: '111827' }),
      '<w:pStyle w:val="Heading1"/><w:spacing w:before="0" w:after="80"/>'
    ),
    buildParagraph(
      buildTextRun(metaText, { sizeHalfPt: 18, color: '6B7280' }),
      '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="8" w:color="E5E7EB"/></w:pBdr><w:spacing w:before="0" w:after="240"/>'
    ),
  ]

  bundle.turns.forEach((turn, idx) => {
    if (idx > 0) {
      bodyParts.push(
        buildParagraph(
          '',
          '<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="E5E7EB"/></w:pBdr><w:spacing w:before="140" w:after="200"/>'
        )
      )
    }

    if (turn.user) {
      bodyParts.push(renderUserBox(turn, ctx))
    }

    if (turn.assistant) {
      bodyParts.push(
        buildParagraph(
          buildTextRun(bundle.brandName || 'AI', {
            bold: true,
            sizeHalfPt: 19,
            color: '374151',
          }),
          '<w:spacing w:before="40" w:after="80"/>'
        )
      )

      if (turn.assistant.thinkingText.trim()) {
        bodyParts.push(
          renderThinkingBox(
            turn.assistant.thinkingText.trim(),
            turn.assistant.thinkingDurationSeconds
          )
        )
      }

      if (turn.assistant.answerMarkdown.trim()) {
        const mdSources = turn.assistant.sources.map((source) => ({
          ...source,
          publishedAt: null,
          snippet: null,
          siteIcon: null,
        }))
        const ast = toMdAst(turn.assistant.answerMarkdown, {
          sources: mdSources,
          disableLink: false,
        })
        bodyParts.push(
          renderBlockNodes(
            ast.children as (BlockContent | DefinitionContent)[],
            ctx,
            { quote: false, listLevel: 0 }
          )
        )
      }

      if (turn.assistant.sources.length > 0) {
        bodyParts.push(renderSourcesList(turn.assistant.sources, ctx))
      }
    }
  })

  const documentXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">` +
    `<w:body>${bodyParts.join('')}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1440" w:bottom="1134" w:left="1440"/></w:sectPr>` +
    `</w:body></w:document>`

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(buildContentTypesXml()),
    '_rels/.rels': strToU8(ROOT_RELS_XML),
    'word/document.xml': strToU8(documentXml),
    'word/styles.xml': strToU8(buildStylesXml()),
    'word/numbering.xml': strToU8(buildNumberingXml()),
    'word/_rels/document.xml.rels': strToU8(buildDocumentRelsXml(ctx)),
  }

  for (const media of ctx.media) {
    files[`word/media/${media.filename}`] = media.bytes
  }

  return zipSync(files, { level: 6 })
}

export const createDocxBlob = (bundle: ExportBundle): Blob => {
  const bytes = exportTurnsToDocxBytes(bundle)
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return new Blob([copy], { type: DOCX_MIME })
}
