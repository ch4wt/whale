import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { en } from '../../../i18n/en.js'
import { zh } from '../../../i18n/zh.js'
import type { AssistantMessage, Message, UserMessage } from '../../../services/chat/types.js'
import {
  extractOutlineItems,
  getOutlineAnchorTop,
  MIN_OUTLINE_ITEMS,
  normalizeOutlineTitle,
  resolveActiveOutlineId,
  shouldShowOutline,
} from '../outlineState.js'

const messagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const makeUser = (
  id: string,
  content: string,
  files: UserMessage['files'] = []
): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1000,
})

const makeAssistant = (id: string, text = 'answer'): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 1001,
  model: null,
  prefix: false,
  status: 'done',
  blocks: [{ type: 'text', text }],
})

test('extractOutlineItems builds single-line titles from user questions with attachment fallback', () => {
  const messages: Message[] = [
    makeUser('u1', '第一行\n\n  第二行问题  '),
    makeAssistant('a1'),
    makeUser('u2', '   ', [
      { id: 'f1', serverId: 's1', name: 'report.pdf', size: 1024, isImage: false, mimeType: 'application/pdf' },
    ]),
    makeAssistant('a2'),
    makeUser('u3', ''),
  ]

  const items = extractOutlineItems(messages, 'Attachment')
  assert.deepEqual(items, [
    { id: 'u1', title: '第一行 第二行问题', index: 0 },
    { id: 'u2', title: 'report.pdf', index: 1 },
    { id: 'u3', title: 'Attachment', index: 2 },
  ])
  assert.equal(normalizeOutlineTitle('  hello\tworld\n!  '), 'hello world !')
})

test('shouldShowOutline only shows on desktop web when there are more than 1 conversation turns', () => {
  assert.equal(MIN_OUTLINE_ITEMS, 2)

  const singleTurn = extractOutlineItems([makeUser('u1', 'Only one question'), makeAssistant('a1')])
  const multiTurn = extractOutlineItems([
    makeUser('u1', 'First question'),
    makeAssistant('a1'),
    makeUser('u2', 'Second question'),
    makeAssistant('a2'),
  ])

  assert.equal(shouldShowOutline([], false), false)
  assert.equal(shouldShowOutline(singleTurn, false), false)
  assert.equal(shouldShowOutline(multiTurn, false), true)
  assert.equal(shouldShowOutline(multiTurn, true), false)
})

test('resolveActiveOutlineId tracks reading position and bottom state accurately', () => {
  const items = extractOutlineItems([
    makeUser('u1', 'Q1'),
    makeAssistant('a1'),
    makeUser('u2', 'Q2'),
    makeAssistant('a2'),
    makeUser('u3', 'Q3'),
    makeAssistant('a3'),
  ])

  const anchorTop = getOutlineAnchorTop(60, 800)
  assert.equal(anchorTop, 200)

  // Scrolled to bottom activates the latest question
  assert.equal(
    resolveActiveOutlineId({
      items,
      metrics: [
        { id: 'u1', top: -800 },
        { id: 'u2', top: -200 },
        { id: 'u3', top: 320 },
      ],
      anchorTop,
      nearBottom: true,
    }),
    'u3'
  )

  // Reading the long reply under u2 (u2 scrolled above anchor, u3 still below anchor) keeps u2 active
  assert.equal(
    resolveActiveOutlineId({
      items,
      metrics: [
        { id: 'u1', top: -700 },
        { id: 'u2', top: -120 },
        { id: 'u3', top: 480 },
      ],
      anchorTop,
      nearBottom: false,
    }),
    'u2'
  )

  // At top before u1 crosses anchor falls back to the first question
  assert.equal(
    resolveActiveOutlineId({
      items,
      metrics: [
        { id: 'u1', top: 240 },
        { id: 'u2', top: 680 },
      ],
      anchorTop,
      nearBottom: false,
    }),
    'u1'
  )

  assert.equal(
    resolveActiveOutlineId({ items: [], metrics: [], anchorTop, nearBottom: false }),
    null
  )
})

test('ConversationOutline enforces desktop-only visibility, DeepSeek tokens, truncation, and i18n', () => {
  const css = readFileSync(path.join(messagesDir, 'ConversationOutline.module.css'), 'utf8')
  const outlineTsx = readFileSync(path.join(messagesDir, 'ConversationOutline.tsx'), 'utf8')
  const listTsx = readFileSync(path.join(messagesDir, 'MessageList.tsx'), 'utf8')

  assert.match(css, /@media not all and \(min-width:\s*768px\)[\s\S]*\.root\s*\{[^}]*display:\s*none\s*;/)
  assert.match(css, /\.itemTitle\s*\{[\s\S]*text-overflow:\s*ellipsis\s*;/)
  assert.match(css, /var\(--dsw-alias-brand-primary\)/)
  assert.match(css, /var\(--dsw-specific-menu\)/)
  assert.match(css, /var\(--dsw-alias-tooltip-bg\)/)

  assert.ok(outlineTsx.includes('createPortal'))
  assert.ok(outlineTsx.includes('titleEl.scrollWidth <= titleEl.clientWidth'))
  assert.ok(listTsx.includes('shouldShowOutline(outlineItems, isMobile)'))
  assert.ok(listTsx.includes("scrollMessageElementIntoView(scrollEl, targetEl, 'start')"))

  assert.ok(zh.chatOutlineAriaLabel.length > 0)
  assert.ok(en.chatOutlineAriaLabel.length > 0)
  assert.ok(zh.chatOutlineOpenAriaLabel.length > 0)
  assert.ok(en.chatOutlineOpenAriaLabel.length > 0)
  assert.ok(zh.chatOutlineAttachmentFallback.length > 0)
  assert.ok(en.chatOutlineAttachmentFallback.length > 0)
})
