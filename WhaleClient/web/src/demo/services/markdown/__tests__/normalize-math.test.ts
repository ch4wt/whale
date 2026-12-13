import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeDisplayMath } from '../normalizeMath.js'
import { toMdAst } from '../parse.js'

test('normalizeDisplayMath splits trailing text after multiline and single-line \\[...\\] and $$...$$', () => {
  assert.equal(
    normalizeDisplayMath('前面正文\n\n\\[\nE = mc^2\n\\]。\n\n后面正常段落。'),
    '前面正文\n\n\\[\nE = mc^2\n\\]\n。\n\n后面正常段落。'
  )

  assert.equal(normalizeDisplayMath('\\[ E = mc^2 \\]。'), '\\[\nE = mc^2\n\\]\n。')

  assert.equal(
    normalizeDisplayMath('\\[ E = mc^2 \\]，其中 $c$ 为光速。'),
    '\\[\nE = mc^2\n\\]\n，其中 $c$ 为光速。'
  )

  assert.equal(normalizeDisplayMath('$$\nE = mc^2\n$$。'), '$$\nE = mc^2\n$$\n。')
})

test('normalizeDisplayMath preserves container prefixes and repairs lazy continuation inside containers', () => {
  assert.equal(
    normalizeDisplayMath('- 结论：\n  \\[\n  a^2 + b^2 = c^2\n  \\]。'),
    '- 结论：\n  \\[\n  a^2 + b^2 = c^2\n  \\]\n  。'
  )

  assert.equal(
    normalizeDisplayMath('> \\[\n> x + y = 1\n> \\]。'),
    '> \\[\n> x + y = 1\n> \\]\n> 。'
  )

  // 模型在容器里顶格写续行或结束行时补齐前缀
  assert.equal(
    normalizeDisplayMath('> \\[\nx + y = 1\n\\]。'),
    '> \\[\n> x + y = 1\n> \\]\n> 。'
  )

  assert.equal(
    normalizeDisplayMath('1) 推导：\n   \\[\na^2 + b^2 = c^2\n\\]。'),
    '1) 推导：\n   \\[\n   a^2 + b^2 = c^2\n   \\]\n   。'
  )

  assert.equal(
    normalizeDisplayMath('- \\[ a^2 + b^2 = c^2 \\]。后文'),
    '- \\[\n  a^2 + b^2 = c^2\n  \\]\n  。后文'
  )
})

test('normalizeDisplayMath skips fenced code blocks, escaped delimiters, inline math, and unclosed streaming blocks', () => {
  const texFence = '```tex\n\\[\nE = mc^2\n\\]。\n```'
  assert.equal(normalizeDisplayMath(texFence), texFence)

  const tildeFence = '~~~markdown\n$$\nE = mc^2\n$$。\n~~~'
  assert.equal(normalizeDisplayMath(tildeFence), tildeFence)

  // 反引号围栏的 info string 含反引号时不视作代码块，内部公式正常处理
  assert.equal(
    normalizeDisplayMath('```foo`bar\n\\[\nE = mc^2\n\\]。'),
    '```foo`bar\n\\[\nE = mc^2\n\\]\n。'
  )

  // 结束围栏长度不足时不提前退出代码块
  const nestedFence = '````markdown\n```\n\\[\nE = mc^2\n\\]。\n````'
  assert.equal(normalizeDisplayMath(nestedFence), nestedFence)

  // \\] 前有 1 个反斜杠（奇数）不算结束符
  assert.equal(
    normalizeDisplayMath('\\[\na \\\\] b\n\\]。'),
    '\\[\na \\\\] b\n\\]\n。'
  )

  // 流式未闭合公式原样保留
  const unclosed = '\\[\nE = mc^2'
  assert.equal(normalizeDisplayMath(unclosed), unclosed)

  const unclosedInQuote = '> \\[\nx + y = 1'
  assert.equal(normalizeDisplayMath(unclosedInQuote), unclosedInQuote)

  // 句中的 \[...\] 不在行首，保持原样
  const inlineBracket = '公式为 \\[ E = mc^2 \\]，其中 $c$ 为光速。'
  assert.equal(normalizeDisplayMath(inlineBracket), inlineBracket)

  // 已有换行或无后续非空白文本的结束符保持原样
  const cleanBlock = '\\[\nx^2+1\n\\]\n\n后面正常段落。'
  assert.equal(normalizeDisplayMath(cleanBlock), cleanBlock)
})

test('toMdAst parses display math and following prose separately while keeping inline $$ intact', () => {
  const ast = toMdAst('\\[\nx^2+1\n\\]。后面是正文。', {
    sources: undefined,
    disableLink: false,
  })
  assert.equal(ast.children.length, 2)
  assert.equal(ast.children[0]?.type, 'math')
  assert.equal(ast.children[0]?.value, 'x^2+1')
  assert.equal(ast.children[1]?.type, 'paragraph')
  const firstText = ast.children[1]?.children[0]
  assert.equal(firstText?.type, 'text')
  assert.ok(firstText?.value.startsWith('。后面是正文。'))

  // 列表容器内的公式和后续正文都在同一个 listItem 里
  const listAst = toMdAst('- 结论：\n  \\[\n  a^2 + b^2 = c^2\n  \\]。后文', {
    sources: undefined,
    disableLink: false,
  })
  assert.equal(listAst.children.length, 1)
  assert.equal(listAst.children[0]?.type, 'list')
  const listItem = listAst.children[0]?.children[0]
  assert.equal(listItem?.type, 'listItem')
  assert.deepEqual(
    listItem?.children.map((node) => node.type),
    ['paragraph', 'math', 'paragraph']
  )
  assert.equal(listItem?.children[1]?.type === 'math' && listItem.children[1].value, 'a^2 + b^2 = c^2')

  // 引用容器内的公式和后续正文都在同一个 blockquote 里
  const quoteAst = toMdAst('> \\[\n> x + y = 1\n> \\]。后文', {
    sources: undefined,
    disableLink: false,
  })
  assert.equal(quoteAst.children.length, 1)
  assert.equal(quoteAst.children[0]?.type, 'blockquote')
  assert.deepEqual(
    quoteAst.children[0]?.children.map((node) => node.type),
    ['math', 'paragraph']
  )
  assert.equal(
    quoteAst.children[0]?.children[0]?.type === 'math' && quoteAst.children[0].children[0].value,
    'x + y = 1'
  )

  // 单行 $$ ... $$。后面 仍然解析为 paragraph[inlineMath, text]
  const inlineDollarAst = toMdAst('$$ E = mc^2 $$。后面', {
    sources: undefined,
    disableLink: false,
  })
  assert.equal(inlineDollarAst.children.length, 1)
  assert.equal(inlineDollarAst.children[0]?.type, 'paragraph')
  assert.deepEqual(
    inlineDollarAst.children[0]?.children.map((node) => node.type),
    ['inlineMath', 'text']
  )
  assert.equal(
    inlineDollarAst.children[0]?.children[0]?.type === 'inlineMath' &&
      inlineDollarAst.children[0].children[0].value,
    'E = mc^2'
  )
  assert.equal(
    inlineDollarAst.children[0]?.children[1]?.type === 'text' &&
      inlineDollarAst.children[0].children[1].value,
    '。后面'
  )
})
