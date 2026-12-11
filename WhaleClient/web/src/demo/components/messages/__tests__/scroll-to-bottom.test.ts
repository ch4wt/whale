import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { en } from '../../../i18n/en.js'
import { zh } from '../../../i18n/zh.js'
import { isNearBottom, resolveScrollTransition, STICKY_THRESHOLD } from '../scrollState.js'

const messagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const extractRuleBody = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`))
  assert.ok(match, `Expected CSS rule for ${selector}`)
  return match[1]
}

test('isNearBottom treats content within STICKY_THRESHOLD or without overflow as at bottom', () => {
  assert.equal(isNearBottom({ scrollHeight: 500, scrollTop: 0, clientHeight: 800 }), true)
  assert.equal(
    isNearBottom({ scrollHeight: 1200, scrollTop: 1200 - 800 - (STICKY_THRESHOLD - 1), clientHeight: 800 }),
    true
  )
  assert.equal(
    isNearBottom({ scrollHeight: 1200, scrollTop: 1200 - 800 - STICKY_THRESHOLD, clientHeight: 800 }),
    false
  )
})

test('resolveScrollTransition reveals scroll-to-bottom button only after scrolling up past threshold', () => {
  // Micro-scroll up within threshold keeps following bottom and hides button
  const microUp = resolveScrollTransition({
    sticky: true,
    prevScrollTop: 1200,
    scrollHeight: 2000,
    scrollTop: 1180,
    clientHeight: 800,
  })
  assert.deepEqual(microUp, {
    sticky: true,
    showScrollToBottom: false,
    scrollTop: 1180,
  })

  // Scrolling up past threshold detaches sticky follow and shows the button
  const scrolledUp = resolveScrollTransition({
    sticky: true,
    prevScrollTop: 1180,
    scrollHeight: 2000,
    scrollTop: 900,
    clientHeight: 800,
  })
  assert.deepEqual(scrolledUp, {
    sticky: false,
    showScrollToBottom: true,
    scrollTop: 900,
  })

  // Scrolling partially downward while still above threshold keeps the button visible
  const partialDown = resolveScrollTransition({
    sticky: false,
    prevScrollTop: 900,
    scrollHeight: 2000,
    scrollTop: 1050,
    clientHeight: 800,
  })
  assert.deepEqual(partialDown, {
    sticky: false,
    showScrollToBottom: true,
    scrollTop: 1050,
  })

  // Streaming growth while sticky remains true does not flicker the button before ResizeObserver snaps
  const streamingGrowth = resolveScrollTransition({
    sticky: true,
    prevScrollTop: 1200,
    scrollHeight: 2300,
    scrollTop: 1200,
    clientHeight: 800,
  })
  assert.deepEqual(streamingGrowth, {
    sticky: true,
    showScrollToBottom: false,
    scrollTop: 1200,
  })

  // Returning near bottom re-attaches sticky follow and hides the button
  const reachedBottom = resolveScrollTransition({
    sticky: false,
    prevScrollTop: 1050,
    scrollHeight: 2000,
    scrollTop: 1180,
    clientHeight: 800,
  })
  assert.deepEqual(reachedBottom, {
    sticky: true,
    showScrollToBottom: false,
    scrollTop: 1180,
  })
})

test('scroll-to-bottom button uses DeepSeek-style elevated circle with chevron icon and anchored layout', () => {
  const tsx = readFileSync(path.join(messagesDir, 'MessageList.tsx'), 'utf8')
  const css = readFileSync(path.join(messagesDir, 'MessageList.module.css'), 'utf8')

  assert.ok(tsx.includes('<IconChevronDownOutline14 />'))
  assert.ok(tsx.includes("aria-label={t('scrollToBottom')}"))
  assert.ok(zh.scrollToBottom.length > 0)
  assert.ok(en.scrollToBottom.length > 0)

  const footerWrapBody = extractRuleBody(css, '.footerWrap')
  assert.match(footerWrapBody, /\bposition\s*:\s*sticky\s*;/)
  assert.match(footerWrapBody, /\bbottom\s*:\s*0\s*;/)
  assert.match(footerWrapBody, /\bmargin-top\s*:\s*auto\s*;/)

  const anchorBody = extractRuleBody(css, '.scrollButtonAnchor')
  assert.match(anchorBody, /\bheight\s*:\s*0\s*;/)
  assert.match(anchorBody, /\bpointer-events\s*:\s*none\s*;/)

  const buttonBody = extractRuleBody(css, '.scrollToBottom')
  assert.match(buttonBody, /\bposition\s*:\s*absolute\s*;/)
  assert.match(buttonBody, /\bborder-radius\s*:\s*50%\s*;/)
  assert.match(buttonBody, /\bbackground\s*:\s*var\(--dsw-alias-button-elevated-fill\)\s*;/)
  assert.match(buttonBody, /\bpointer-events\s*:\s*auto\s*;/)
})
