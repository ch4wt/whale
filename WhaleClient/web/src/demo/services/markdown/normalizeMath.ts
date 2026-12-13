interface ContainerPrefix {
  prefix: string
  continuation: string
  quoteCount: number
  content: string
}

interface FenceState {
  char: '`' | '~'
  length: number
  quoteCount: number
}

interface MathState {
  kind: 'bracket' | 'dollar'
  fenceLen: number
  continuation: string
  quoteCount: number
  buffer: Array<{ raw: string; formatted: string }>
}

function findUnescapedClosingBracket(text: string): number {
  let from = 0
  while (from < text.length) {
    const idx = text.indexOf('\\]', from)
    if (idx === -1) return -1
    let backslashes = 0
    for (let i = idx - 1; i >= 0 && text[i] === '\\'; i--) {
      backslashes++
    }
    // 结束符前连续反斜杠为奇数时表示被转义（如 \\]），不能当作结束符
    if (backslashes % 2 === 0) return idx
    from = idx + 2
  }
  return -1
}

/** 解析行首容器前缀（空白、>、无序/有序列表标记），并算出续行前缀 */
function parseContainerPrefix(line: string): ContainerPrefix {
  let pos = 0
  let prefix = ''
  let continuation = ''
  let quoteCount = 0

  while (pos < line.length) {
    const wsStart = pos
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) {
      pos++
    }
    if (pos > wsStart) {
      const ws = line.slice(wsStart, pos)
      prefix += ws
      continuation += ws
    }
    if (pos >= line.length) break

    if (line[pos] === '>') {
      const marker = line[pos + 1] === ' ' ? '> ' : '>'
      pos += marker.length
      prefix += marker
      continuation += marker
      quoteCount++
      continue
    }

    if (line[pos] === '-' || line[pos] === '*' || line[pos] === '+') {
      const wsMatch = line.slice(pos + 1).match(/^[ \t]+/)
      if (!wsMatch) break
      const marker = line[pos] + wsMatch[0]
      pos += marker.length
      prefix += marker
      continuation += ' ' + wsMatch[0]
      continue
    }

    const olMatch = line.slice(pos).match(/^(\d{1,9}[.)])([ \t]+)/)
    if (olMatch) {
      const [, marker, ws] = olMatch
      pos += marker.length + ws.length
      prefix += marker + ws
      continuation += ' '.repeat(marker.length) + ws
      continue
    }

    break
  }

  return { prefix, continuation, quoteCount, content: line.slice(pos) }
}

/** 从字符串开头消费最多 maxQuotes 个引用标记 `>`（不把公式里的 `- ` 误认作列表） */
function consumeQuoteMarkers(
  str: string,
  maxQuotes: number
): { found: number; endPos: number } {
  let pos = 0
  let found = 0
  while (found < maxQuotes && pos < str.length) {
    let p = pos
    while (p < str.length && (str[p] === ' ' || str[p] === '\t')) p++
    if (p >= str.length || str[p] !== '>') break
    p++
    if (str[p] === ' ') p++
    pos = p
    found++
  }
  return { found, endPos: pos }
}

/** 对齐公式续行或结束行的容器前缀，防止模型顶格写触发 CommonMark lazy continuation */
function alignMathLinePrefix(
  line: string,
  continuation: string,
  quoteCount: number
): { linePrefix: string; content: string; formatted: string } {
  if (continuation === '') {
    const ws = line.match(/^[ \t]*/)?.[0] ?? ''
    return { linePrefix: ws, content: line.slice(ws.length), formatted: line }
  }

  if (quoteCount === 0) {
    if (line.trim().length === 0) {
      return { linePrefix: '', content: line, formatted: line }
    }
    const ws = line.match(/^[ \t]*/)?.[0] ?? ''
    if (line.startsWith(continuation)) {
      return { linePrefix: ws, content: line.slice(ws.length), formatted: line }
    }
    const body = line.slice(ws.length)
    return { linePrefix: continuation, content: body, formatted: continuation + body }
  }

  const lineQuotes = consumeQuoteMarkers(line, quoteCount)
  if (lineQuotes.found === quoteCount) {
    const contQuotes = consumeQuoteMarkers(continuation, quoteCount)
    const reqTrailingWs = continuation.slice(contQuotes.endPos)
    const quotePart = line.slice(0, lineQuotes.endPos)
    const rest = line.slice(lineQuotes.endPos)
    const restWs = rest.match(/^[ \t]*/)?.[0] ?? ''
    if (reqTrailingWs === '' || rest.startsWith(reqTrailingWs)) {
      return {
        linePrefix: quotePart + restWs,
        content: rest.slice(restWs.length),
        formatted: line,
      }
    }
    if (rest.trim().length === 0) {
      return { linePrefix: quotePart, content: rest, formatted: line }
    }
    const body = rest.slice(restWs.length)
    const linePrefix = quotePart + reqTrailingWs
    return { linePrefix, content: body, formatted: linePrefix + body }
  }

  if (lineQuotes.found === 0) {
    if (line.trim().length === 0) {
      const trimmedCont = continuation.trimEnd()
      return { linePrefix: trimmedCont, content: '', formatted: trimmedCont }
    }
    const ws = line.match(/^[ \t]*/)?.[0] ?? ''
    const body = line.slice(ws.length)
    const linePrefix = continuation + ws
    return { linePrefix, content: body, formatted: linePrefix + body }
  }

  const contQuotes = consumeQuoteMarkers(continuation, lineQuotes.found)
  const missingPrefix = continuation.slice(contQuotes.endPos)
  const quotePart = line.slice(0, lineQuotes.endPos)
  const rest = line.slice(lineQuotes.endPos)
  const restWs = rest.match(/^[ \t]*/)?.[0] ?? ''
  const body = rest.slice(restWs.length)
  const linePrefix = quotePart + missingPrefix + restWs
  return { linePrefix, content: body, formatted: linePrefix + body }
}

/**
 * 归一化块级数学公式结束符：
 * - 把紧跟在 `\]` 或 `$$` 后的标点/正文拆到下一行，避免解析器把后续正文吞进 math 节点
 * - 补齐容器内续行/结束行缺失的前缀，跳过围栏代码块，并原样保留未闭合的流式公式
 */
export function normalizeDisplayMath(input: string): string {
  if (!input.includes('\\[') && !input.includes('$$')) {
    return input
  }

  const lines = input.split('\n')
  const output: string[] = []
  let fence: FenceState | null = null
  let math: MathState | null = null

  for (const rawLine of lines) {
    const hasCr = rawLine.endsWith('\r')
    const line = hasCr ? rawLine.slice(0, -1) : rawLine
    const eol = hasCr ? '\r' : ''

    if (fence) {
      output.push(rawLine)
      let afterPrefix = line
      if (fence.quoteCount > 0) {
        const quotes = consumeQuoteMarkers(line, fence.quoteCount)
        if (quotes.found < fence.quoteCount) continue
        afterPrefix = line.slice(quotes.endPos)
      }
      afterPrefix = afterPrefix.replace(/^[ \t]*/, '')
      let count = 0
      while (count < afterPrefix.length && afterPrefix[count] === fence.char) {
        count++
      }
      if (count >= fence.length && /^[ \t]*$/.test(afterPrefix.slice(count))) {
        fence = null
      }
      continue
    }

    let pending: string | null = null

    if (math) {
      const aligned = alignMathLinePrefix(line, math.continuation, math.quoteCount)

      if (math.kind === 'dollar') {
        let closeLen = 0
        while (closeLen < aligned.content.length && aligned.content[closeLen] === '$') {
          closeLen++
        }
        if (closeLen < math.fenceLen) {
          math.buffer.push({ raw: rawLine, formatted: aligned.formatted + eol })
          continue
        }
        for (const item of math.buffer) {
          output.push(item.formatted)
        }
        const trailing = aligned.content.slice(closeLen)
        if (trailing.trim().length === 0) {
          output.push(aligned.formatted + eol)
          math = null
          continue
        }
        output.push(`${aligned.linePrefix}${aligned.content.slice(0, closeLen)}${eol}`)
        pending = `${math.continuation}${trailing.trimStart()}`
        math = null
      } else {
        const closeIdx = findUnescapedClosingBracket(aligned.content)
        if (closeIdx === -1) {
          math.buffer.push({ raw: rawLine, formatted: aligned.formatted + eol })
          continue
        }
        for (const item of math.buffer) {
          output.push(item.formatted)
        }
        const trailing = aligned.content.slice(closeIdx + 2)
        if (trailing.trim().length === 0) {
          output.push(aligned.formatted + eol)
          math = null
          continue
        }
        if (closeIdx > 0) {
          output.push(`${aligned.linePrefix}${aligned.content.slice(0, closeIdx).trimEnd()}${eol}`)
          output.push(`${math.continuation}\\]${eol}`)
        } else {
          output.push(`${aligned.linePrefix}\\]${eol}`)
        }
        pending = `${math.continuation}${trailing.trimStart()}`
        math = null
      }
    } else {
      pending = line
    }

    while (pending !== null) {
      const parsed = parseContainerPrefix(pending)

      const fenceMatch = parsed.content.match(/^(`{3,}|~{3,})(.*)$/)
      if (fenceMatch) {
        const [, fenceSeq, info] = fenceMatch
        const fenceChar = fenceSeq[0] as '`' | '~'
        if (fenceChar === '~' || !info.includes('`')) {
          fence = { char: fenceChar, length: fenceSeq.length, quoteCount: parsed.quoteCount }
          output.push(pending + eol)
          pending = null
          break
        }
      }

      if (parsed.content.startsWith('\\[')) {
        const afterOpen = parsed.content.slice(2)
        const closeIdx = findUnescapedClosingBracket(afterOpen)
        if (closeIdx !== -1) {
          const inner = afterOpen.slice(0, closeIdx)
          const trailing = afterOpen.slice(closeIdx + 2)
          if (trailing.trim().length === 0) {
            output.push(pending + eol)
            pending = null
            break
          }
          output.push(`${parsed.prefix}\\[${eol}`)
          output.push(`${parsed.continuation}${inner.trim()}${eol}`)
          output.push(`${parsed.continuation}\\]${eol}`)
          pending = `${parsed.continuation}${trailing.trimStart()}`
          continue
        }

        math = {
          kind: 'bracket',
          fenceLen: 2,
          continuation: parsed.continuation,
          quoteCount: parsed.quoteCount,
          buffer: [{ raw: pending + eol, formatted: pending + eol }],
        }
        pending = null
        break
      }

      const dollarMatch = parsed.content.match(/^(\$\$+)([\s\S]*)$/)
      if (dollarMatch) {
        const [, openSeq, afterOpen] = dollarMatch
        // 同行包含其他 $（如 $$ E = mc^2 $$。后面）时，micromark 会按行内公式解析，保持原样
        if (!afterOpen.includes('$')) {
          math = {
            kind: 'dollar',
            fenceLen: openSeq.length,
            continuation: parsed.continuation,
            quoteCount: parsed.quoteCount,
            buffer: [{ raw: pending + eol, formatted: pending + eol }],
          }
          pending = null
          break
        }
      }

      output.push(pending + eol)
      pending = null
    }
  }

  if (math) {
    for (const item of math.buffer) {
      output.push(item.raw)
    }
  }

  return output.join('\n')
}
