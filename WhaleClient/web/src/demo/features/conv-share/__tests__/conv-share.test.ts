import { beforeEach, describe, expect, test } from 'bun:test'
import { unzlibSync, unzipSync, strFromU8 } from 'fflate'
import type { AssistantMessage, Message, UserMessage } from '../../../services/chat/types.js'
import { exportTurnsToDocxBytes } from '../docx.js'
import { buildExportFilename, sanitizeExportBasename } from '../filename.js'
import { exportTurnsToStandaloneHtml } from '../htmlExport.js'
import { computeVerticalSlices, MAX_SLICE_CSS_HEIGHT } from '../longImage.js'
import { exportTurnsToMarkdown } from '../markdown.js'
import { extractMarkdownImageUrls } from '../media.js'
import { encodePngFromRgbaStrips } from '../pngEncoder.js'
import {
  createHashShareLink,
  MAX_SHARE_HASH_LENGTH,
  parseShareHash,
  SHARE_HASH_PREFIX,
  snapshotToExportBundle,
} from '../shareLink.js'
import {
  cancelShareExport,
  enterShareMode,
  exitShareMode,
  startShareExport,
  syncShareSession,
  toggleShareSelectAll,
  toggleShareTurn,
  updateShareExportProgress,
  useConvShareStore,
} from '../state.js'
import { extractTurnData, groupMessagesIntoTurns } from '../turns.js'
import type { ExportBundle } from '../types.js'

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const makeUserMessage = (id: string, content: string, files: UserMessage['files'] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1_700_000_000_000,
})

const makeAssistantMessage = (
  id: string,
  markdown: string,
  options: { thinking?: string; elapsedSeconds?: number; citationUrl?: string } = {}
): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 1_700_000_010_000,
  model: 'deepseek-v4-pro',
  thinking: Boolean(options.thinking),
  prefix: false,
  status: 'done',
  blocks: [
    ...(options.thinking
      ? [
          {
            type: 'thinking' as const,
            thinking: options.thinking,
            elapsedSeconds: options.elapsedSeconds ?? 4,
          },
        ]
      : []),
    {
      type: 'text' as const,
      text: markdown,
      ...(options.citationUrl
        ? {
            citations: [
              {
                type: 'web_search_result_location' as const,
                url: options.citationUrl,
                title: 'Reference Doc',
                cited_text: '方案说明',
                encrypted_index: '',
              },
            ],
          }
        : {}),
    },
  ],
})

const makeRichBundle = (): ExportBundle => {
  const user = makeUserMessage('u1', '请帮我写一段 **TypeScript** 示例代码和对比表格', [
    {
      id: 'f1',
      serverId: null,
      name: 'diagram.png',
      size: 128,
      isImage: true,
      mimeType: 'image/png',
    },
  ])
  const assistant = makeAssistantMessage(
    'a1',
    [
      '## 方案说明',
      '',
      '这里有 **加粗**、*斜体*、`inlineCode()` 和 [官网链接](https://example.com)。',
      '',
      '> 这是一段引用说明',
      '',
      '- 第一项',
      '- 第二项',
      '',
      '```typescript',
      'export function add(a: number, b: number): number {',
      '  return a + b',
      '}',
      '```',
      '',
      '| 格式 | 特点 |',
      '| --- | --- |',
      '| Word | 可编辑文档 |',
      '| PNG | 高清长图 |',
    ].join('\n'),
    {
      thinking: '先梳理代码结构和表格格式，再给出简明示例。',
      elapsedSeconds: 5,
      citationUrl: 'https://docs.example.com/guide',
    }
  )
  const turn = extractTurnData(groupMessagesIntoTurns([user, assistant])[0])
  if (turn.user) {
    turn.user.attachments[0].dataUrl = TINY_PNG_DATA_URL
    turn.user.attachments[0].width = 1
    turn.user.attachments[0].height = 1
  }
  return {
    title: 'TypeScript 导出测试: <demo>/v1?',
    exportedAt: 1_700_000_020_000,
    brandName: '小虎鲸',
    brandAvatarDataUrl: TINY_PNG_DATA_URL,
    turns: [turn],
    imageMap: new Map(),
  }
}

describe('conv-share turn grouping and selection state', () => {
  beforeEach(() => {
    exitShareMode()
  })

  test('groupMessagesIntoTurns pairs user+assistant turns and isolates orphan messages', () => {
    const messages: Message[] = [
      makeAssistantMessage('a0', 'orphan assistant'),
      makeUserMessage('u1', 'first question'),
      makeAssistantMessage('a1', 'first answer'),
      makeUserMessage('u2', 'unanswered question'),
      makeUserMessage('u3', 'second question'),
      makeAssistantMessage('a3', 'second answer'),
    ]

    const turns = groupMessagesIntoTurns(messages)
    expect(turns).toHaveLength(4)
    expect(turns[0].user).toBeUndefined()
    expect(turns[0].assistant?.id).toBe('a0')
    expect(turns[1].user?.id).toBe('u1')
    expect(turns[1].assistant?.id).toBe('a1')
    expect(turns[2].user?.id).toBe('u2')
    expect(turns[2].assistant).toBeUndefined()
    expect(turns[3].user?.id).toBe('u3')
    expect(turns[3].assistant?.id).toBe('a3')
  })

  test('enterShareMode defaults to all selected, supports single/all toggle, session switch cleanup, and abort', () => {
    const turnIds = ['t1', 't2', 't3']
    enterShareMode('session-a', turnIds)

    expect(useConvShareStore.getState().active).toBe(true)
    expect(useConvShareStore.getState().selectedTurnIds.size).toBe(3)

    // Toggle single turn off
    toggleShareTurn('t2')
    expect(useConvShareStore.getState().selectedTurnIds.has('t2')).toBe(false)
    expect(useConvShareStore.getState().selectedTurnIds.size).toBe(2)

    // Select all re-selects all
    toggleShareSelectAll(turnIds)
    expect(useConvShareStore.getState().selectedTurnIds.size).toBe(3)

    // Select all again deselects to 0
    toggleShareSelectAll(turnIds)
    expect(useConvShareStore.getState().selectedTurnIds.size).toBe(0)

    // Start and cancel export aborts signal cleanly
    const controller = startShareExport('image')
    expect(controller).not.toBeNull()
    updateShareExportProgress(42)
    expect(useConvShareStore.getState().progress).toBe(42)
    cancelShareExport()
    expect(controller?.signal.aborted).toBe(true)
    expect(useConvShareStore.getState().busyAction).toBeNull()

    // Branch change prunes removed turns; switching session exits share mode
    toggleShareSelectAll(turnIds)
    syncShareSession('session-a', ['t1', 't3'])
    expect(Array.from(useConvShareStore.getState().selectedTurnIds)).toEqual(['t1', 't3'])

    syncShareSession('session-b', ['t9'])
    expect(useConvShareStore.getState().active).toBe(false)
    expect(useConvShareStore.getState().selectedTurnIds.size).toBe(0)
  })
})

describe('conv-share filename sanitization', () => {
  test('filters illegal characters, trims length to 50 code points, and avoids reserved names', () => {
    expect(sanitizeExportBasename('  hello/world: <test>?*  ')).toBe('hello world test')
    expect(sanitizeExportBasename('CON', 'fallback')).toBe('fallback')
    expect(sanitizeExportBasename('...', 'fallback')).toBe('fallback')

    const longTitle = '这是一个非常长的会话标题用于测试文件名最大长度截断逻辑🚀'.repeat(3)
    const sanitized = sanitizeExportBasename(longTitle, 'chat', 50)
    expect(Array.from(sanitized).length).toBeLessThanOrEqual(50)
    expect(buildExportFilename('My: Report/2026', 'docx')).toBe('My Report 2026.docx')
  })
})

describe('conv-share Markdown, Word (.docx), and standalone HTML exporters', () => {
  test('exportTurnsToMarkdown preserves code fences, tables, blockquotes, citations, and <details> thinking', () => {
    const md = exportTurnsToMarkdown(makeRichBundle())

    expect(md).toContain('# TypeScript 导出测试: <demo>/v1?')
    expect(md).toContain('<details>\n<summary>深度思考过程（用时 5 秒）</summary>')
    expect(md).toContain('```typescript')
    expect(md).toContain('| 格式 | 特点 |')
    expect(md).toContain('> 这是一段引用说明')
    expect(md).toContain('[[1]](https://docs.example.com/guide)')
    expect(md).toContain('**参考来源**')
  })

  test('exportTurnsToDocxBytes produces a valid OOXML zip archive with headings, code box, table, links, and embedded image', () => {
    const bytes = exportTurnsToDocxBytes(makeRichBundle())
    const archive = unzipSync(bytes)

    expect(archive['[Content_Types].xml']).toBeDefined()
    expect(archive['_rels/.rels']).toBeDefined()
    expect(archive['word/document.xml']).toBeDefined()
    expect(archive['word/styles.xml']).toBeDefined()
    expect(archive['word/numbering.xml']).toBeDefined()
    expect(archive['word/_rels/document.xml.rels']).toBeDefined()
    expect(archive['word/media/image1.png']).toBeDefined()

    const docXml = strFromU8(archive['word/document.xml'])
    const relsXml = strFromU8(archive['word/_rels/document.xml.rels'])

    expect(docXml).toContain('<w:pStyle w:val="Heading2"/>')
    expect(docXml).toContain('typescript')
    expect(docXml).toContain('export function add(a: number, b: number): number {')
    expect(docXml).toContain('<w:tblHeader/>')
    expect(docXml).toContain('深度思考过程（用时 5 秒）')
    expect(docXml).toContain('<w:drawing>')
    expect(docXml).toContain('&lt;demo&gt;/v1?')
    expect(relsXml).toContain('https://example.com')
    expect(relsXml).toContain('media/image1.png')
  })

  test('exportTurnsToStandaloneHtml inlines styles/images and escapes raw HTML script tags', () => {
    const bundle = makeRichBundle()
    if (bundle.turns[0].user) {
      bundle.turns[0].user.text = 'Hello <script>alert(1)</script>'
    }
    const html = exportTurnsToStandaloneHtml(bundle, 'dark')

    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('data-theme="dark"')
    expect(html).toContain(TINY_PNG_DATA_URL)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('Hello <script>alert(1)</script>')
  })

  test('extractMarkdownImageUrls collects both markdown and html img URLs', () => {
    const urls = extractMarkdownImageUrls(
      'Text ![a](https://img.example.com/1.png) and <img src="https://img.example.com/2.jpg" />'
    )
    expect(urls).toEqual(['https://img.example.com/1.png', 'https://img.example.com/2.jpg'])
  })
})

describe('conv-share chunked long-image slicing and PNG encoder', () => {
  test('computeVerticalSlices splits >16,000px conversations into contiguous bounded slices', () => {
    const totalHeight = 22_500
    const slices = computeVerticalSlices(totalHeight, MAX_SLICE_CSS_HEIGHT)

    expect(slices.length).toBeGreaterThan(7)
    expect(slices.every((slice) => slice.height > 0 && slice.height <= MAX_SLICE_CSS_HEIGHT)).toBe(
      true
    )
    let cursor = 0
    for (const slice of slices) {
      expect(slice.top).toBe(cursor)
      cursor += slice.height
    }
    expect(cursor).toBe(totalHeight)
  })

  test('encodePngFromRgbaStrips stitches multiple strips into a spec-compliant PNG', () => {
    const width = 4
    const strip1 = new Uint8Array(width * 2 * 4).fill(255)
    const strip2 = new Uint8Array(width * 3 * 4).fill(128)
    const png = encodePngFromRgbaStrips(width, [
      { height: 2, data: strip1 },
      { height: 3, data: strip2 },
    ])

    // Verify 8-byte PNG signature
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10])

    // Verify IHDR dimensions (width = 4, stitched height = 5)
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
    expect(view.getUint32(16)).toBe(4)
    expect(view.getUint32(20)).toBe(5)

    // Verify IDAT payload inflates back to exact 5 scanlines × (1 filter + 16 RGBA bytes)
    const idatLength = view.getUint32(33)
    const idatData = png.subarray(41, 41 + idatLength)
    const inflated = unzlibSync(idatData)
    expect(inflated.length).toBe(5 * (1 + width * 4))
    expect(inflated[0]).toBe(0)
    expect(inflated[1]).toBe(255)
    expect(inflated[2 * (1 + width * 4) + 1]).toBe(128)
  })
})

describe('conv-share URL Hash share link codec', () => {
  test('encodes and decodes conversation snapshots losslessly', () => {
    const bundle = makeRichBundle()
    const result = createHashShareLink(bundle, 'https://chat.example.com/')

    expect(result.kind).toBe('url')
    if (result.kind !== 'url') return
    expect(result.url.startsWith(`https://chat.example.com/${SHARE_HASH_PREFIX}`)).toBe(true)
    expect(result.encodedLength).toBeLessThanOrEqual(MAX_SHARE_HASH_LENGTH)

    const hash = result.url.slice('https://chat.example.com/'.length)
    const decoded = parseShareHash(hash)
    expect(decoded).not.toBeNull()
    if (!decoded) return

    const restored = snapshotToExportBundle(decoded)
    expect(restored.title).toBe(bundle.title)
    expect(restored.turns).toHaveLength(1)
    expect(restored.turns[0].user?.text).toBe(bundle.turns[0].user?.text)
    expect(restored.turns[0].assistant?.thinkingText).toBe(bundle.turns[0].assistant?.thinkingText)
    expect(restored.turns[0].assistant?.sources).toHaveLength(1)
  })

  test('returns too-large fallback when conversation exceeds safe URL hash budget and rejects invalid hashes', () => {
    const hugeBundle = makeRichBundle()
    // Build incompressible pseudo-random payload exceeding URL hash limit
    let noise = ''
    let seed = 1337
    for (let i = 0; i < 40_000; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0
      noise += String.fromCharCode(33 + (seed % 90))
    }
    if (hugeBundle.turns[0].assistant) {
      hugeBundle.turns[0].assistant.answerMarkdown = noise
    }
    const result = createHashShareLink(hugeBundle, 'https://chat.example.com/')
    expect(result.kind).toBe('too-large')

    expect(parseShareHash('#chat')).toBeNull()
    expect(parseShareHash(`${SHARE_HASH_PREFIX}!!!invalid-base64!!!`)).toBeNull()
  })
})
