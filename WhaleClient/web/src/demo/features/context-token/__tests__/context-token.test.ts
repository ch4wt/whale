import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { saveAuth } from '../../../../gate/api/auth.js'
import { en } from '../../../i18n/en.js'
import { zh } from '../../../i18n/zh.js'
import type { AssistantMessage, Message, UserMessage } from '../../../services/chat/types.js'
import {
  buildVisibleHistorySignature,
  computeContextTokenBreakdown,
  computeRingStrokeOffset,
  CONTEXT_WINDOW_LIMIT,
  estimateFileAttachmentTokens,
  estimateHistoryTokens,
  estimateInstructionsAndToolsTokens,
  estimateTextTokens,
  extractRetainedOutputTokens,
  extractRetainedTurnTotalTokens,
  extractUsageInputTokens,
  extractUsageTotalTokens,
  formatTokenCount,
  formatUsagePercent,
  hasServerToolUse,
  isPlainTextFile,
  MIN_VISIBLE_RING_RATIO,
  resolveCalibratableTurn,
} from '../../../utils/tokenCounter.js'
import {
  readSessionUsageCalibration,
  resetUsageCalibrationMemory,
  writeSessionUsageCalibration,
} from '../usageStorage.js'

const featureDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chatInputPath = path.resolve(featureDir, '../../components/chatInput/ChatInput.tsx')

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>()

  get length(): number {
    return this.data.size
  }

  clear(): void {
    this.data.clear()
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.data.delete(key)
  }

  setItem(key: string, value: string): void {
    this.data.set(key, String(value))
  }
}

const originalLocalStorage = globalThis.localStorage

beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: new MemoryStorage(),
    configurable: true,
  })
  resetUsageCalibrationMemory()
})

afterEach(() => {
  resetUsageCalibrationMemory()
  Object.defineProperty(globalThis, 'localStorage', {
    value: originalLocalStorage,
    configurable: true,
  })
})

const makeUser = (id: string, content: string, files: UserMessage['files'] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1000,
})

const makeAssistant = (
  id: string,
  text: string,
  overrides: Partial<AssistantMessage> = {}
): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 2000,
  model: 'deepseek-flash',
  prefix: true,
  status: 'done',
  blocks: text ? [{ type: 'text', text }] : [],
  ...overrides,
})

test('estimateTextTokens applies DeepSeek official CJK 0.6 and non-CJK 0.3 formula with Math.ceil', () => {
  assert.equal(estimateTextTokens(''), 0)
  // 4 Chinese characters * 0.6 = 2.4 -> ceil = 3
  assert.equal(estimateTextTokens('你好世界'), 3)
  // 11 ASCII chars * 0.3 = 3.3 -> ceil = 4
  assert.equal(estimateTextTokens('hello world'), 4)
  // 2 Chinese (1.2) + 6 ASCII/space (1.8) = 3.0 -> ceil = 3
  assert.equal(estimateTextTokens('你好 world'), 3)
  // Digits, punctuation, whitespace all count at 0.3
  assert.equal(estimateTextTokens('12345 !@#\n'), Math.ceil(10 * 0.3))
  // Surrogate pair emoji counts as 1 non-CJK char (0.3 -> ceil = 1), not 2 UTF-16 code units
  assert.equal(estimateTextTokens('🐳'), 1)
  // CJK Extension B surrogate pair (𠀀 U+20000) counts as 1 CJK char
  assert.equal(estimateTextTokens('𠀀𠀀'), Math.ceil(2 * 0.6))
})

test('formatTokenCount and formatUsagePercent format boundaries accurately', () => {
  assert.equal(formatTokenCount(0), '0')
  assert.equal(formatTokenCount(-5), '0')
  assert.equal(formatTokenCount(42), '42')
  assert.equal(formatTokenCount(999), '999')
  assert.equal(formatTokenCount(1000), '1.0K')
  assert.equal(formatTokenCount(29_800), '29.8K')
  assert.equal(formatTokenCount(970_200), '970.2K')
  assert.equal(formatTokenCount(999_950), '1.0M')
  assert.equal(formatTokenCount(1_000_000), '1.0M')
  assert.equal(formatTokenCount(1_250_000), '1.3M')

  assert.equal(formatUsagePercent(0), '0%')
  assert.equal(formatUsagePercent(1), '<1%')
  assert.equal(formatUsagePercent(9_999), '<1%')
  assert.equal(formatUsagePercent(60_000), '6%')
  assert.equal(formatUsagePercent(799_999), '79%')
  assert.equal(formatUsagePercent(800_000), '80%')
  assert.equal(formatUsagePercent(949_999), '94%')
  assert.equal(formatUsagePercent(950_000), '95%')
  assert.equal(formatUsagePercent(1_000_000), '100%')
  assert.equal(formatUsagePercent(1_050_000), '105%')
})

test('computeRingStrokeOffset omits arc at 0 and enforces minimum visible arc for tiny progress', () => {
  const circumference = 100
  assert.equal(computeRingStrokeOffset(0, circumference), null)
  assert.equal(computeRingStrokeOffset(-0.1, circumference), null)

  const tinyOffset = computeRingStrokeOffset(0.0001, circumference)
  assert.equal(tinyOffset, circumference * (1 - MIN_VISIBLE_RING_RATIO))

  assert.equal(computeRingStrokeOffset(0.5, circumference), 50)
  assert.equal(computeRingStrokeOffset(1, circumference), 0)
  assert.equal(computeRingStrokeOffset(1.3, circumference), 0)
})

test('extractUsageTotalTokens and extractUsageInputTokens handle Anthropic and OpenAI usage shapes', () => {
  const anthropicUsage = {
    input_tokens: 1200,
    cache_creation_input_tokens: 300,
    cache_read_input_tokens: 500,
    output_tokens: 400,
  }
  assert.equal(extractUsageTotalTokens(anthropicUsage), 2400)
  assert.equal(extractUsageInputTokens(anthropicUsage), 2000)

  assert.equal(extractUsageTotalTokens({ total_tokens: 3500 }), 3500)
  assert.equal(extractUsageTotalTokens({ prompt_tokens: 1000, completion_tokens: 250 }), 1250)
  assert.equal(extractUsageInputTokens({ prompt_tokens: 1000, completion_tokens: 250 }), 1000)

  assert.equal(extractUsageTotalTokens(null), null)
  assert.equal(extractUsageTotalTokens({}), null)
  assert.equal(
    extractUsageTotalTokens({
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    }),
    null
  )
})

test('computeContextTokenBreakdown returns strict zero for empty new chat', () => {
  const breakdown = computeContextTokenBreakdown({
    visibleMessages: [],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder: '2026-12-11,星期五,,Web,中文',
  })
  assert.equal(breakdown.conversation, 0)
  assert.equal(breakdown.currentInput, 0)
  assert.equal(breakdown.instructionsAndTools, 0)
  assert.equal(breakdown.totalUsed, 0)
  assert.equal(breakdown.free, CONTEXT_WINDOW_LIMIT)
  assert.equal(breakdown.status, 'normal')
  assert.equal(breakdown.warningLevel, 'none')
  assert.equal(breakdown.calibrated, false)
})

test('computeContextTokenBreakdown prefers API usage without double-counting instructions and responds to search toggle', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const messages: Message[] = [
    makeUser('u1', '请解释量子纠缠'),
    makeAssistant('a1', '量子纠缠是量子力学中的一种现象。', {
      search: false,
      latestReminder,
      usage: {
        input_tokens: 1000,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 800,
        output_tokens: 500,
      },
    }),
  ]

  const base = computeContextTokenBreakdown({
    visibleMessages: messages,
    draftTextTokens: 50,
    draftAttachmentTokens: 0,
    searchEnabled: false,
    latestReminder,
  })
  const expectedInstructionsOff = estimateInstructionsAndToolsTokens({
    searchEnabled: false,
    latestReminder,
  })

  assert.equal(base.calibrated, true)
  assert.equal(base.instructionsAndTools, expectedInstructionsOff)
  assert.equal(base.conversation + base.instructionsAndTools, 2500)
  assert.equal(base.currentInput, 50)
  assert.equal(base.totalUsed, 2550)
  assert.equal(base.free, CONTEXT_WINDOW_LIMIT - 2550)

  // Enabling web search increases instructionsAndTools without changing calibrated conversation base
  const withSearch = computeContextTokenBreakdown({
    visibleMessages: messages,
    draftTextTokens: 50,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(withSearch.instructionsAndTools > base.instructionsAndTools)
  assert.equal(withSearch.conversation, base.conversation)
  assert.equal(
    withSearch.totalUsed - base.totalUsed,
    withSearch.instructionsAndTools - base.instructionsAndTools
  )
})

test('cached usage calibration applies on reload and falls back to formula when history is edited or branched', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const originalMessages: Message[] = [
    makeUser('u1', '第一轮提问'),
    makeAssistant('a1', '第一轮回答内容'),
  ]
  const originalSig = buildVisibleHistorySignature(originalMessages)

  // Reloaded session without inline usage falls back to persisted calibration when signature matches
  const fromCache = computeContextTokenBreakdown({
    visibleMessages: originalMessages,
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: false,
    latestReminder,
    cachedCalibration: {
      totalTokens: 12_000,
      signature: originalSig,
      updatedAt: 1000,
    },
  })
  assert.equal(fromCache.calibrated, true)
  assert.equal(fromCache.totalUsed, 12_000)

  // After editing or switching branch, signature mismatches -> falls back to formula sum
  const editedMessages: Message[] = [
    makeUser('u1-v2', '编辑后的更长提问内容，用于验证分支切换回退公式'),
    makeAssistant('a1-v2', '新的回答内容'),
  ]
  const fallback = computeContextTokenBreakdown({
    visibleMessages: editedMessages,
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: false,
    latestReminder,
    cachedCalibration: {
      totalTokens: 12_000,
      signature: originalSig,
      updatedAt: 1000,
    },
  })
  assert.equal(fallback.calibrated, false)
  assert.equal(fallback.conversation, estimateHistoryTokens(editedMessages))
})

test('computeContextTokenBreakdown enforces 80% warning, 95% danger, and >1.0M exceeded thresholds', () => {
  const makeAtTotal = (targetTotal: number) => {
    const messages: Message[] = [
      makeUser('u1', 'hi'),
      makeAssistant('a1', 'ok', {
        search: false,
        usage: {
          input_tokens: targetTotal,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 0,
        },
      }),
    ]
    return computeContextTokenBreakdown({
      visibleMessages: messages,
      draftTextTokens: 0,
      draftAttachmentTokens: 0,
      searchEnabled: false,
    })
  }

  const below80 = makeAtTotal(799_999)
  assert.equal(below80.status, 'normal')
  assert.equal(below80.warningLevel, 'none')
  assert.equal(below80.free, 200_001)

  const at80 = makeAtTotal(800_000)
  assert.equal(at80.status, 'warning')
  assert.equal(at80.warningLevel, 'near_limit')
  assert.equal(at80.free, 200_000)

  const below95 = makeAtTotal(949_999)
  assert.equal(below95.status, 'warning')
  assert.equal(below95.warningLevel, 'near_limit')

  const at95 = makeAtTotal(950_000)
  assert.equal(at95.status, 'danger')
  assert.equal(at95.warningLevel, 'near_limit')

  const at100 = makeAtTotal(1_000_000)
  assert.equal(at100.status, 'danger')
  assert.equal(at100.warningLevel, 'near_limit')
  assert.equal(at100.free, 0)

  const exceeded = makeAtTotal(1_000_001)
  assert.equal(exceeded.status, 'danger')
  assert.equal(exceeded.warningLevel, 'exceeded')
  assert.equal(exceeded.free, 0)
})

test('computeContextTokenBreakdown handles streaming in-flight turn without dropping to zero', () => {
  const streamingMessages: Message[] = [
    makeUser('u1', '请写一段长文'),
    makeAssistant('a1', '正在生成的部分正文内容', {
      status: 'streaming',
      usage: {
        input_tokens: 4000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 0,
      },
    }),
  ]
  const breakdown = computeContextTokenBreakdown({
    visibleMessages: streamingMessages,
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: false,
  })
  assert.equal(breakdown.calibrated, true)
  assert.ok(breakdown.totalUsed > 4000)
})

test('usageStorage isolates calibration records across sessions and accounts', () => {
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-a',
    expiresAt: 9999999999,
    user: { id: 1, username: 'alice' },
  })

  const messagesA: Message[] = [
    makeUser('u-a', 'hello'),
    makeAssistant('a-a', 'world', {
      usage: {
        input_tokens: 5000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 500,
      },
    }),
  ]
  const calA = resolveCalibratableTurn(messagesA)
  assert.ok(calA)
  writeSessionUsageCalibration('session-A', { ...calA, updatedAt: 100 })
  writeSessionUsageCalibration('session-B', {
    totalTokens: 88_000,
    signature: 'sig-b',
    updatedAt: 200,
  })

  assert.equal(readSessionUsageCalibration('session-A')?.totalTokens, 5500)
  assert.equal(readSessionUsageCalibration('session-B')?.totalTokens, 88_000)
  assert.equal(readSessionUsageCalibration('session-C'), null)

  // Switch account: records from account 1 must not bleed into account 2
  saveAuth({
    server: 'https://api.example.com',
    token: 'pat-b',
    expiresAt: 9999999999,
    user: { id: 2, username: 'bob' },
  })
  assert.equal(readSessionUsageCalibration('session-A'), null)
  assert.equal(readSessionUsageCalibration('session-B'), null)
})

test('plain text file detection and attachment token estimation use parsed text when provided', () => {
  assert.equal(isPlainTextFile('notes.md', ''), true)
  assert.equal(isPlainTextFile('index.ts', ''), true)
  assert.equal(isPlainTextFile('data.json', 'application/json'), true)
  assert.equal(isPlainTextFile('photo.png', 'image/png'), false)
  assert.equal(isPlainTextFile('report.pdf', 'application/pdf'), false)

  const parsed = estimateFileAttachmentTokens(
    { name: 'notes.md', size: 100, isImage: false, mimeType: 'text/markdown' },
    '这是一份中文测试文档'
  )
  assert.equal(parsed, estimateTextTokens('这是一份中文测试文档'))

  const imageTokens = estimateFileAttachmentTokens({
    name: 'photo.png',
    size: 500_000,
    isImage: true,
    mimeType: 'image/png',
  })
  assert.equal(imageTokens, 1000)
})

test('ChatInput mounts ContextTokenIndicator left of VoiceButton with required SVG and i18n contracts', () => {
  const chatInputSource = readFileSync(chatInputPath, 'utf8')
  const indicatorSource = readFileSync(path.join(featureDir, 'ContextTokenIndicator.tsx'), 'utf8')
  const indicatorCss = readFileSync(
    path.join(featureDir, 'ContextTokenIndicator.module.css'),
    'utf8'
  )

  const indicatorIdx = chatInputSource.indexOf('<ContextTokenIndicator sessionId={sessionId} />')
  const voiceIdx = chatInputSource.indexOf('<VoiceButton')
  assert.ok(indicatorIdx > 0, 'ContextTokenIndicator should be mounted in ChatInput')
  assert.ok(voiceIdx > indicatorIdx, 'ContextTokenIndicator should appear left of VoiceButton')

  assert.ok(indicatorSource.includes('const RING_SIZE = 18'))
  assert.ok(indicatorSource.includes('const RING_STROKE_WIDTH = 2.5'))
  assert.ok(indicatorSource.includes('strokeLinecap="round"'))
  assert.ok(indicatorSource.includes('rotate(-90'))
  assert.ok(indicatorCss.includes('#f59e0b'))
  assert.ok(indicatorCss.includes('#ef4444'))

  assert.equal(zh.contextWindowTitle, '上下文窗口')
  assert.equal(en.contextWindowTitle, 'Context Window')
  assert.equal(
    zh.contextWindowNearLimitNotice,
    '当前对话上下文较长，接近 1M 上限，建议适时开启新对话。'
  )
  assert.equal(
    zh.contextWindowExceededNotice,
    '已超出 1M 上下文限制，请精简当前输入或新建对话后再发送。'
  )
})

test('extractRetainedOutputTokens excludes DeepSeek thinking_tokens and safety_tokens from retained context', () => {
  // DeepSeek Messages API with output_tokens_details
  const replyWithThinking = makeAssistant('a1', '最终正文回答', {
    usage: {
      input_tokens: 1240,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 9600,
      output_tokens: 6224,
      output_tokens_details: { thinking_tokens: 4142, safety_tokens: 0 },
    } as AssistantMessage['usage'],
  })
  assert.equal(extractRetainedOutputTokens(replyWithThinking), 2082)
  assert.equal(extractRetainedTurnTotalTokens(replyWithThinking), 10_840 + 2082)

  // DeepSeek Messages API with safety_tokens
  const replyWithSafety = makeAssistant('a2', '正常回答', {
    usage: {
      input_tokens: 9982,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 640,
      output_tokens: 390,
      output_tokens_details: { thinking_tokens: 189, safety_tokens: 49 },
    } as AssistantMessage['usage'],
  })
  assert.equal(extractRetainedOutputTokens(replyWithSafety), 152)
  assert.equal(extractRetainedTurnTotalTokens(replyWithSafety), 10_622 + 152)

  // OpenAI-compatible DeepSeek usage with completion_tokens_details.reasoning_tokens
  const openAiReasoningReply = makeAssistant('a3', 'final answer', {
    usage: {
      prompt_tokens: 5000,
      completion_tokens: 1500,
      completion_tokens_details: { reasoning_tokens: 1100 },
    } as unknown as AssistantMessage['usage'],
  })
  assert.equal(extractRetainedOutputTokens(openAiReasoningReply), 400)
  assert.equal(extractRetainedTurnTotalTokens(openAiReasoningReply), 5400)

  // Fallback when output_tokens_details is absent but thinking blocks exist
  const replyWithoutDetails = makeAssistant('a4', '简短回答', {
    blocks: [
      { type: 'thinking', thinking: '很长一段内部思考过程'.repeat(200) },
      { type: 'text', text: '简短回答' },
    ],
    usage: {
      input_tokens: 2000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 1800,
    },
  })
  assert.equal(extractRetainedOutputTokens(replyWithoutDetails), estimateTextTokens('简短回答'))
})

test('streaming next turn never decreases conversation tokens when prior turn had thinking_tokens or partial message_start', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const turn4User = makeUser('u4', '请详细分析一下这个问题')
  const turn4Assistant = makeAssistant('a4', '回答正文'.repeat(400), {
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 1240,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 9600,
      output_tokens: 6224,
      output_tokens_details: { thinking_tokens: 4142, safety_tokens: 0 },
    } as AssistantMessage['usage'],
  })

  // Idle after Turn 4: retained total = 10,840 + 2,082 = 12,922
  const afterTurn4 = computeContextTokenBreakdown({
    visibleMessages: [turn4User, turn4Assistant],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.equal(afterTurn4.totalUsed, 12_922)

  // Turn 5 submitted (pending)
  const turn5User = makeUser('u5', '继续补充一点细节吧')
  const turn5Pending = makeAssistant('a5', '', {
    status: 'pending',
    search: true,
    thinking: true,
    latestReminder,
  })
  const whilePending = computeContextTokenBreakdown({
    visibleMessages: [turn4User, turn4Assistant, turn5User, turn5Pending],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(whilePending.conversation >= afterTurn4.conversation)

  // Turn 5 message_start arrives with full prompt input = 12,938 (0-token match with DeepSeek!)
  const turn5StreamStart = makeAssistant('a5', '', {
    status: 'streaming',
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 3210,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 9728,
      output_tokens: 0,
    },
  })
  const onMessageStart = computeContextTokenBreakdown({
    visibleMessages: [turn4User, turn4Assistant, turn5User, turn5StreamStart],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(onMessageStart.conversation >= afterTurn4.conversation)

  // Turn 5 message_start with partial uncached-only input_tokens (missing cache_read) must NOT drop below prior
  const turn5PartialStart = makeAssistant('a5', '', {
    status: 'streaming',
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 3210,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
  })
  const onPartialStart = computeContextTokenBreakdown({
    visibleMessages: [turn4User, turn4Assistant, turn5User, turn5PartialStart],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(
    onPartialStart.conversation >= whilePending.conversation,
    `Expected conversation not to drop on partial message_start (${onPartialStart.conversation} vs ${whilePending.conversation})`
  )

  // While streaming visible text, conversation grows monotonically
  const turn5StreamingText = makeAssistant('a5', '正在生成的回答内容'.repeat(50), {
    status: 'streaming',
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 3210,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 9728,
      output_tokens: 0,
    },
  })
  const onStreamingText = computeContextTokenBreakdown({
    visibleMessages: [turn4User, turn4Assistant, turn5User, turn5StreamingText],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(onStreamingText.conversation > onMessageStart.conversation)
})

test('server_tool_use multi-step billing usage does not inflate history or drop on subsequent turns', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const u1 = makeUser('u1', '1')
  const a1 = makeAssistant('a1', '你好！有什么可以帮你？', {
    search: false,
    thinking: false,
    latestReminder,
    usage: {
      input_tokens: 32,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 8,
    },
  })

  // Turn 2 triggered 13 internal web searches -> cumulative billing usage is 50,849, NOT context window size!
  const u2 = makeUser('u2', '帮我搜索一下最新的行业动态并总结要点'.repeat(3))
  const a2 = makeAssistant('a2', '这是搜索总结后的正文内容。'.repeat(100), {
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 23_818,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 23_936,
      output_tokens: 3095,
      server_tool_use: { web_search_requests: 3, web_fetch_requests: 5, tool_search: 13 },
      output_tokens_details: { thinking_tokens: 637, safety_tokens: 0 },
    } as AssistantMessage['usage'],
  })

  assert.equal(hasServerToolUse(a2), true)
  assert.equal(extractRetainedTurnTotalTokens(a2), null)
  assert.equal(resolveCalibratableTurn([u1, a1, u2, a2]), null)

  const afterTurn2 = computeContextTokenBreakdown({
    visibleMessages: [u1, a1, u2, a2],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  // Anchors on Turn 1 + estimates Turn 2 retained text (~800 tokens), nowhere near the 50.8K billing sum!
  assert.ok(afterTurn2.conversation < 5000)
  assert.ok(afterTurn2.conversation > 500)

  // Turn 3 with another web search (billing sum 18,847) must grow monotonically, NOT drop from 50.8K to 18.8K!
  const u3 = makeUser('u3', '再补充查询一下细节')
  const a3 = makeAssistant('a3', '补充搜索的结论。'.repeat(30), {
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 8564,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 9472,
      output_tokens: 811,
      server_tool_use: { web_search_requests: 1, web_fetch_requests: 1, tool_search: 3 },
      output_tokens_details: { thinking_tokens: 313, safety_tokens: 0 },
    } as AssistantMessage['usage'],
  })

  const afterTurn3 = computeContextTokenBreakdown({
    visibleMessages: [u1, a1, u2, a2, u3, a3],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(
    afterTurn3.conversation > afterTurn2.conversation,
    `Expected monotonic growth across search turns (${afterTurn3.conversation} > ${afterTurn2.conversation})`
  )
})

test('toggling search off between turns updates instructionsAndTools without crashing conversation count', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const u1 = makeUser('u1', '你好')
  const a1 = makeAssistant('a1', '你好！这是一段中文回复内容，用来测试关闭联网搜索后的上下文一致性。', {
    search: true,
    thinking: true,
    latestReminder,
    usage: {
      input_tokens: 1055,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 155,
      output_tokens_details: { thinking_tokens: 77, safety_tokens: 0 },
    } as AssistantMessage['usage'],
  })

  const withSearchOn = computeContextTokenBreakdown({
    visibleMessages: [u1, a1],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  const withSearchOff = computeContextTokenBreakdown({
    visibleMessages: [u1, a1],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: false,
    latestReminder,
  })

  // Conversation stays stable (~80 tokens), while instructionsAndTools reflects search toggle (~1050 -> ~30)
  assert.equal(withSearchOff.conversation, withSearchOn.conversation)
  assert.ok(withSearchOn.instructionsAndTools > 1000)
  assert.ok(withSearchOff.instructionsAndTools < 50)
  assert.ok(withSearchOff.conversation < 150)

  // Turn 2 sent with search OFF (actual DeepSeek input_tokens = 114): conversation does not drop
  const u2 = makeUser('u2', '1')
  const a2Streaming = makeAssistant('a2', '', {
    status: 'streaming',
    search: false,
    thinking: false,
    latestReminder,
    usage: {
      input_tokens: 114,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
    },
  })
  const turn2Streaming = computeContextTokenBreakdown({
    visibleMessages: [u1, a1, u2, a2Streaming],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: false,
    latestReminder,
  })
  assert.ok(turn2Streaming.conversation >= withSearchOff.conversation)
})

test('imported history skips serverId-null unsent attachments so uncalibrated estimate aligns with API usage', () => {
  const latestReminder = '2026-12-11,星期五,,Web,中文'
  const importedFiles: UserMessage['files'] = [
    {
      id: 'f1',
      serverId: null,
      name: 'patent.pdf',
      size: 2_119_252,
      isImage: false,
      mimeType: '',
    },
    {
      id: 'f2',
      serverId: null,
      name: 'paper.docx',
      size: 5_539_279,
      isImage: false,
      mimeType: '',
    },
    {
      id: 'f3',
      serverId: null,
      name: 'photo.jpg',
      size: 3_081_123,
      isImage: true,
      mimeType: 'image/jpeg',
    },
  ]

  // Round 1 has text + serverId:null files; Round 2 has empty text + only serverId:null file (omitted by reply.ts)
  const messages: Message[] = [
    makeUser('u1', '帮我总结一下之前讨论的技术路线', importedFiles),
    makeAssistant('a1', '这是之前讨论的完整技术总结。'.repeat(20)),
    makeUser('u2', '', [importedFiles[0]]),
    makeAssistant('a2', '应该随空提问一起省略的回答'.repeat(50)),
  ]

  const uncalibrated = computeContextTokenBreakdown({
    visibleMessages: messages,
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })

  // Unsent serverId:null attachments must NOT add 100K+ phantom tokens, and empty-text round 2 is omitted
  assert.equal(uncalibrated.calibrated, false)
  assert.ok(
    uncalibrated.conversation < 500,
    `Expected unsent serverId:null attachments to be excluded, got ${uncalibrated.conversation}`
  )

  // Contrast: a real uploaded document (non-null serverId) IS counted with realistic binary doc sizing
  const uploadedDocTokens = estimateFileAttachmentTokens({
    name: 'paper.docx',
    size: 5_539_279,
    isImage: false,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  assert.ok(uploadedDocTokens >= 8000 && uploadedDocTokens <= 12_000)

  const withUploadedFile = computeContextTokenBreakdown({
    visibleMessages: [
      makeUser('u1', '分析这份文档', [{ ...importedFiles[1], serverId: 'file-api-123' }]),
      makeAssistant('a1', '好的，分析结果如下。'),
    ],
    draftTextTokens: 0,
    draftAttachmentTokens: 0,
    searchEnabled: true,
    latestReminder,
  })
  assert.ok(withUploadedFile.conversation >= uploadedDocTokens)
})
