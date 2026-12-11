import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const siderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const readText = (filePath: string) => readFileSync(filePath, 'utf8')

const extractRuleBody = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `Expected CSS rule for ${selector}`)
  return match[1]
}

const parsePaddingRight = (body: string): string => {
  const match = body.match(/(?:^|;|\s)padding\s*:\s*([^;]+);/)
  assert.ok(match, 'Expected padding declaration')
  const parts = match[1].trim().split(/\s+/)
  if (parts.length === 1) return parts[0]
  if (parts.length === 2 || parts.length === 3) return parts[1]
  return parts[1]
}

test('multi-select toggle aligns horizontally with conversation item ellipsis button', () => {
  const siderCss = readText(path.join(siderDir, 'Sider.module.css'))
  const itemCss = readText(path.join(siderDir, 'SessionItem.module.css'))

  const sectionHeaderRight = parsePaddingRight(extractRuleBody(siderCss, '.sectionHeader'))
  const itemRight = parsePaddingRight(extractRuleBody(itemCss, '.item'))
  assert.equal(sectionHeaderRight, itemRight)

  const mobileSectionMatch = siderCss.match(/\.mobile\s*\{[\s\S]*?\.sectionHeader\s*\{([^}]*)\}/)
  assert.ok(mobileSectionMatch, 'Expected .mobile .sectionHeader rule')
  const mobileItemMatch = itemCss.match(
    /@media not all and \(min-width:\s*768px\)\s*\{[\s\S]*?\.item\s*\{([^}]*)\}/
  )
  assert.ok(mobileItemMatch, 'Expected mobile .item rule')
  assert.equal(parsePaddingRight(mobileSectionMatch[1]), parsePaddingRight(mobileItemMatch[1]))

  const selectToggleBody = extractRuleBody(siderCss, '.selectToggle')
  assert.equal(
    /\bwidth\s*:/.test(selectToggleBody) || /\bheight\s*:/.test(selectToggleBody),
    false,
    'Expected .selectToggle to inherit IconButton xs dimensions (28px)'
  )
  assert.equal(
    /\bbackground(?:-color)?\s*:/.test(selectToggleBody),
    false,
    'Expected .selectToggle to have no persistent background at rest'
  )
})

test('sider and session item share the refined IconMultiSelectOutline16 icon', () => {
  const siderTsx = readText(path.join(siderDir, 'Sider.tsx'))
  const itemTsx = readText(path.join(siderDir, 'SessionItem.tsx'))

  assert.ok(siderTsx.includes('<IconMultiSelectOutline16 />'))
  assert.ok(itemTsx.includes('<IconMultiSelectOutline16 />'))
})

test('account footer merges username and ellipsis into a single menu button', () => {
  const siderTsx = readText(path.join(siderDir, 'Sider.tsx'))
  const siderCss = readText(path.join(siderDir, 'Sider.module.css'))

  const accountRowMatch = siderTsx.match(
    /<div className=\{styles\.accountRow\}[^>]*>([\s\S]*?)\{menuOpen \?/
  )
  assert.ok(accountRowMatch, 'Expected accountRow container before menu')

  const accountTriggerHtml = accountRowMatch[1]
  const buttonMatches = accountTriggerHtml.match(/<button\b/g) ?? []
  assert.equal(buttonMatches.length, 1, 'Expected only one unified button inside accountRow')
  assert.ok(accountTriggerHtml.includes('styles.accountInfo'))
  assert.ok(accountTriggerHtml.includes('styles.accountMore'))
  assert.ok(accountTriggerHtml.includes('<IconEllipsisOutline16 />'))

  const accountInfoBody = extractRuleBody(siderCss, '.accountInfo')
  assert.match(accountInfoBody, /\bflex\s*:\s*1\s*;/)

  const accountMoreBody = extractRuleBody(siderCss, '.accountMore')
  assert.equal(/\bcursor\s*:\s*pointer/.test(accountMoreBody), false)
  assert.equal(/\.accountMore:hover\s*\{/.test(siderCss), false)
})
