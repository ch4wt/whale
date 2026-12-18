import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const siderDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const webSrcDir = path.resolve(siderDir, '../../..')

const readCss = (filePath: string) => readFileSync(filePath, 'utf8')

const extractRuleBody = (css: string, selector: string): string => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  assert.ok(match, `Expected CSS rule for ${selector}`)
  return match[1]
}

const parseProp = (body: string, prop: string): string | null => {
  const match = body.match(new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*([^;]+);`))
  return match ? match[1].trim() : null
}

const parseZIndex = (body: string): number | null => {
  const raw = parseProp(body, 'z-index')
  if (raw === null) return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

const createsStackingContext = (body: string): boolean => {
  const position = parseProp(body, 'position')
  const zIndex = parseZIndex(body)
  const isolation = parseProp(body, 'isolation')
  if (isolation === 'isolate') return true
  if (position && ['relative', 'absolute', 'fixed', 'sticky'].includes(position) && zIndex !== null) {
    return true
  }
  return false
}

test('sider settings popup menu stacks above sticky chat history date headers and below dialogs', () => {
  const siderCss = readCss(path.join(siderDir, 'Sider.module.css'))
  const searchCss = readCss(path.join(siderDir, 'SearchDialog.module.css'))
  const appCss = readCss(path.join(webSrcDir, 'gate/styles/app.css'))
  const modalCss = readCss(path.join(webSrcDir, 'demo/components/base/Modal.module.css'))
  const accountCss = readCss(path.join(webSrcDir, 'demo/components/settings/AccountPanel.module.css'))

  const listWrapBody = extractRuleBody(siderCss, '.listWrap')
  const sectionHeaderBody = extractRuleBody(siderCss, '.sectionHeader')
  const bottomBody = extractRuleBody(siderCss, '.bottom')
  const menuBody = extractRuleBody(siderCss, '.menu')
  const searchMaskBody = extractRuleBody(searchCss, '.mask')
  const appDialogMaskBody = extractRuleBody(appCss, '.lp-mask')
  const accountDialogMaskBody = extractRuleBody(modalCss, '.overlay')
  const accountMobileBody = extractRuleBody(accountCss, '.mobilePage')

  const sectionHeaderZ = parseZIndex(sectionHeaderBody) ?? 0
  const bottomZ = parseZIndex(bottomBody)
  const menuZ = parseZIndex(menuBody)

  assert.ok(bottomZ !== null, 'Expected .bottom to define a numeric z-index')
  assert.ok(menuZ !== null, 'Expected .menu to define a numeric z-index')

  // Effective stacking level within .sider:
  // If .listWrap creates a stacking context, .sectionHeader cannot escape .listWrap.
  // Otherwise .sectionHeader competes directly with .bottom in .sider.
  const listWrapIsolates = createsStackingContext(listWrapBody)
  const listWrapEffectiveZ = listWrapIsolates ? (parseZIndex(listWrapBody) ?? 0) : sectionHeaderZ
  const menuEffectiveZ = createsStackingContext(bottomBody) ? bottomZ : menuZ

  assert.ok(
    menuEffectiveZ > listWrapEffectiveZ,
    `Expected settings menu effective z-index (${menuEffectiveZ}) to exceed list/date-header effective z-index (${listWrapEffectiveZ})`
  )

  const appMaskZ = parseZIndex(appDialogMaskBody) ?? 0
  const accountMaskZ = parseZIndex(accountDialogMaskBody) ?? 0
  const accountMobileZ = parseZIndex(accountMobileBody) ?? 0
  const searchMaskZ = parseZIndex(searchMaskBody) ?? 0

  assert.ok(
    bottomZ < appMaskZ && bottomZ < accountMaskZ && bottomZ < accountMobileZ && bottomZ < searchMaskZ,
    `Expected .bottom z-index (${bottomZ}) to stay below dialog layers (lp=${appMaskZ}, account=${accountMaskZ}, accountMobile=${accountMobileZ}, search=${searchMaskZ})`
  )
})
