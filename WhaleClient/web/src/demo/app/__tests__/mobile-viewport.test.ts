import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.resolve(appDir, '../..')

const readText = (relativeToSrc: string) => readFileSync(path.join(srcDir, relativeToSrc), 'utf8')

test('mobile inputs and SearchDialog enforce >=16px font-size and preventScroll focus to avoid iOS auto-zoom', () => {
  const globalCss = readText('demo/app/global.css')
  const searchCss = readText('demo/components/sider/SearchDialog.module.css')
  const searchTsx = readText('demo/components/sider/SearchDialog.tsx')
  const appCss = readText('gate/styles/app.css')

  // Global mobile guard keeps form controls at 16px so mobile browsers never auto-zoom on focus.
  assert.match(
    globalCss,
    /@media not all and \(min-width:\s*768px\)[\s\S]*input[^}]*select[^}]*textarea[^}]*\{[^}]*font-size:\s*16px/
  )

  // SearchDialog input uses 16px on mobile and focus({ preventScroll: true }).
  assert.match(searchCss, /@media\s*\(max-width:\s*767px\)[\s\S]*\.input\s*\{[^}]*font-size:\s*16px/)
  assert.equal(/\bfocus\(\s*\)/.test(searchTsx), false, 'Expected SearchDialog focus() calls to pass { preventScroll: true }')
  assert.ok(searchTsx.includes('focus({ preventScroll: true })'))

  // Gate/Login/Account inputs also enforce 16px on mobile so new users do not zoom before entering #chat.
  assert.match(appCss, /@media\s*\(max-width:\s*767px\)[\s\S]*\.field input[\s\S]*font-size:\s*16px/)
})

test('mobile root, Landing page, and SearchDialog stay bounded inside the mobile viewport', () => {
  const globalCss = readText('demo/app/global.css')
  const appModuleCss = readText('demo/app/App.module.css')
  const searchCss = readText('demo/components/sider/SearchDialog.module.css')
  const appCss = readText('gate/styles/app.css')
  const viewportTs = readText('demo/app/viewport.ts')

  // Root containers lock width on mobile to avoid horizontal overflow scaling.
  assert.match(
    globalCss,
    /@media not all and \(min-width:\s*768px\)[\s\S]*html,\s*body,\s*#root\s*\{[^}]*width:\s*100%/
  )
  assert.match(appModuleCss, /\.frame\s*\{[^}]*width:\s*100%/)

  // Landing hero title and action buttons wrap/shrink cleanly on narrow phone screens.
  assert.match(appCss, /@media\s*\(max-width:\s*767px\)[\s\S]*\.lp-title\s*\{[^}]*max-width:\s*100%/)
  assert.match(appCss, /@media\s*\(max-width:\s*767px\)[\s\S]*\.lp-action\s*\{[^}]*min-width:\s*0/)

  // Portaled SearchDialog respects visualViewport CSS variables when mobile keyboard opens.
  assert.match(searchCss, /--app-viewport-height/)
  assert.ok(viewportTs.includes('document.documentElement'))
  assert.ok(viewportTs.includes('root.style.setProperty'))
})
