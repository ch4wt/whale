import { getContextRounds, getReplyText } from '../services/chat/reply.js'
import type { AssistantMessage, FileAttachment, Message, UserMessage } from '../services/chat/types.js'

/** 上下文窗口上限：1.0M tokens */
export const CONTEXT_WINDOW_LIMIT = 1_000_000
/** 预警阈值：80%（800K tokens） */
export const CONTEXT_WARNING_THRESHOLD = 0.8
/** 危险阈值：95%（950K tokens） */
export const CONTEXT_DANGER_THRESHOLD = 0.95
/** 有进度时圆环最小可见弧度比例，确保极小 Token 用量也能被视觉感知 */
export const MIN_VISIBLE_RING_RATIO = 0.03

/** 与 chat/store.ts 中保持一致的默认系统指令文案 */
export const DEFAULT_SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'

const MESSAGE_OVERHEAD_TOKENS = 4
const IMAGE_FALLBACK_TOKENS = 1000
const MIN_BINARY_FILE_TOKENS = 256
const MAX_BINARY_FILE_TOKENS = 12_000
/** 二进制文档（DOCX/PDF/PPTX 等）含大量压缩与图片数据，按实测 5.5MB DOCX ≈ 8K~10K tokens 估算 */
const BINARY_BYTES_PER_TOKEN = 512

/**
 * DeepSeek Messages API 服务端内置指令与工具声明的实测基准开销：
 * - 关闭智能搜索（仅 system + latestReminder + deepseek_read_url）：基础封装约 9 tokens（总指令约 30 tokens）
 * - 开启智能搜索（声明 deepseek_web_search）：服务端注入完整搜索指令与工具 Schema 约 +1020 tokens（总指令约 1050 tokens）
 */
const BASE_READ_URL_TOOL_TOKENS = 9
const WEB_SEARCH_TOOL_SCHEMA_TOKENS = 1020

/** 可直接按 UTF-8 纯文本读取并用公式估算 Token 的常见文本/代码文件扩展名 */
const PLAIN_TEXT_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'mdx',
  'json',
  'jsonl',
  'csv',
  'tsv',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'log',
  'sql',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'mts',
  'cts',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'cs',
  'rb',
  'php',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'bat',
  'cmd',
  'r',
  'lua',
  'pl',
  'scala',
  'dart',
  'vue',
  'svelte',
  'astro',
  'graphql',
  'gql',
  'proto',
  'tex',
  'rst',
  'diff',
  'patch',
])

export type ContextUsageStatus = 'normal' | 'warning' | 'danger'
export type ContextWarningLevel = 'none' | 'near_limit' | 'exceeded'

export type UsageCalibrationRecord = {
  /** 经 DeepSeek 规则校准后、可带入下一轮上下文的有效总 Token（不含思考/安全输出及多步搜索累计计费） */
  totalTokens: number
  signature: string
  updatedAt: number
}

export type TokenBreakdown = {
  /** 历史对话积累的上下文 Token 数 */
  conversation: number
  /** 当前输入框草稿（含待发送附件）的估算 Token 数 */
  currentInput: number
  /** 系统指令与内置工具声明占用的 Token 数 */
  instructionsAndTools: number
  /** 已用 Token 总计 */
  totalUsed: number
  /** 剩余可用 Token 数（最小为 0） */
  free: number
  /** 上下文窗口上限（1,000,000） */
  limit: number
  /** 使用率（totalUsed / limit，超出上限时可大于 1） */
  usageRatio: number
  /** 圆形进度环配色状态 */
  status: ContextUsageStatus
  /** 弹窗底部预警文案等级 */
  warningLevel: ContextWarningLevel
  /** 历史对话是否已通过服务端 API usage 校准 */
  calibrated: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readFiniteNonNegative = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return value
}

const isCjkCodeUnit = (code: number): boolean =>
  (code >= 0x4e00 && code <= 0x9fff) ||
  (code >= 0x3400 && code <= 0x4dbf) ||
  (code >= 0xf900 && code <= 0xfaff)

/**
 * DeepSeek 官方经验公式估算文本 Token 数：
 * - 中文/CJK 统一表意文字：字符数 × 0.6
 * - 英文、数字、符号及空白字符：字符数 × 0.3
 * 两者相加后向上取整（Math.ceil）。
 */
export const estimateTextTokens = (text: string): number => {
  if (!text) {
    return 0
  }
  let cjkCount = 0
  let otherCount = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        const codePoint = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        if (codePoint >= 0x20000 && codePoint <= 0x2ebef) {
          cjkCount += 1
        } else {
          otherCount += 1
        }
        i += 1
        continue
      }
    }
    if (isCjkCodeUnit(code)) {
      cjkCount += 1
    } else {
      otherCount += 1
    }
  }
  return Math.ceil(cjkCount * 0.6 + otherCount * 0.3)
}

/** 判断文件是否属于可本地直接读取文本内容的纯文本/代码文件 */
export const isPlainTextFile = (name: string, mimeType = ''): boolean => {
  const normalizedMime = mimeType.toLowerCase()
  if (
    normalizedMime.startsWith('text/') ||
    normalizedMime === 'application/json' ||
    normalizedMime === 'application/xml' ||
    normalizedMime === 'application/javascript' ||
    normalizedMime === 'application/x-javascript' ||
    normalizedMime === 'application/typescript'
  ) {
    return true
  }
  const dot = name.lastIndexOf('.')
  if (dot <= 0) {
    return false
  }
  return PLAIN_TEXT_EXTS.has(name.slice(dot + 1).toLowerCase())
}

/** 估算单个附件的 Token 数：有解析文本时按公式精确计算，否则按图片/文档启发式兜底 */
export const estimateFileAttachmentTokens = (
  file: Pick<FileAttachment, 'name' | 'size' | 'isImage' | 'mimeType'>,
  parsedText?: string | null
): number => {
  if (typeof parsedText === 'string') {
    const textTokens = estimateTextTokens(parsedText)
    return textTokens > 0 ? textTokens : estimateTextTokens(file.name)
  }
  if (file.isImage) {
    return IMAGE_FALLBACK_TOKENS
  }
  if (file.size <= 0) {
    return estimateTextTokens(file.name)
  }
  return Math.min(
    MAX_BINARY_FILE_TOKENS,
    Math.max(MIN_BINARY_FILE_TOKENS, Math.ceil(file.size / BINARY_BYTES_PER_TOKEN))
  )
}

/**
 * 判断本轮回复是否触发了服务端多步工具调用（联网搜索、深度搜索、网页抓取等）。
 * DeepSeek 在包含 server_tool_use 的轮次中，message_delta.usage 会把所有内部子调用的输入/输出
 * 累计为计费总量（远大于单次上下文窗口），且搜索结果块不会进入下一轮历史上下文。
 */
export const hasServerToolUse = (reply: Pick<AssistantMessage, 'blocks' | 'usage'>): boolean => {
  if (
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'web_fetch_tool_result'
    )
  ) {
    return true
  }
  if (!isRecord(reply.usage) || !isRecord(reply.usage.server_tool_use)) {
    return false
  }
  return Object.values(reply.usage.server_tool_use).some(
    (count) => typeof count === 'number' && Number.isFinite(count) && count > 0
  )
}

/**
 * 从服务端返回的 usage 对象中提取原始计费总 Token 数。
 * 兼容 Anthropic Messages API（input_tokens + cache_* + output_tokens）
 * 与 OpenAI Chat Completions API（total_tokens 或 prompt_tokens + completion_tokens）。
 */
export const extractUsageTotalTokens = (usage: unknown): number | null => {
  if (!isRecord(usage)) {
    return null
  }
  const openAiTotal = readFiniteNonNegative(usage, 'total_tokens')
  if (openAiTotal !== null && openAiTotal > 0) {
    return Math.round(openAiTotal)
  }
  const promptTokens = readFiniteNonNegative(usage, 'prompt_tokens')
  const completionTokens = readFiniteNonNegative(usage, 'completion_tokens')
  if (promptTokens !== null || completionTokens !== null) {
    const sum = (promptTokens ?? 0) + (completionTokens ?? 0)
    return sum > 0 ? Math.round(sum) : null
  }
  const inputTokens = readFiniteNonNegative(usage, 'input_tokens')
  const cacheCreation = readFiniteNonNegative(usage, 'cache_creation_input_tokens') ?? 0
  const cacheRead = readFiniteNonNegative(usage, 'cache_read_input_tokens') ?? 0
  const outputTokens = readFiniteNonNegative(usage, 'output_tokens')
  if (inputTokens === null && outputTokens === null && cacheCreation === 0 && cacheRead === 0) {
    return null
  }
  const total = (inputTokens ?? 0) + cacheCreation + cacheRead + (outputTokens ?? 0)
  return total > 0 ? Math.round(total) : null
}

/**
 * 提取输入侧 Token 数：
 * - Anthropic Messages API：input_tokens（未命中缓存）+ cache_creation_input_tokens + cache_read_input_tokens（命中缓存）
 * - OpenAI Chat Completions API：prompt_tokens（已包含 prompt_cache_hit_tokens + prompt_cache_miss_tokens）
 */
export const extractUsageInputTokens = (usage: unknown): number | null => {
  if (!isRecord(usage)) {
    return null
  }
  const promptTokens = readFiniteNonNegative(usage, 'prompt_tokens')
  if (promptTokens !== null && promptTokens > 0) {
    return Math.round(promptTokens)
  }
  const cacheHit = readFiniteNonNegative(usage, 'prompt_cache_hit_tokens')
  const cacheMiss = readFiniteNonNegative(usage, 'prompt_cache_miss_tokens')
  if (cacheHit !== null || cacheMiss !== null) {
    const sum = (cacheHit ?? 0) + (cacheMiss ?? 0)
    return sum > 0 ? Math.round(sum) : null
  }
  const inputTokens = readFiniteNonNegative(usage, 'input_tokens')
  const cacheCreation = readFiniteNonNegative(usage, 'cache_creation_input_tokens') ?? 0
  const cacheRead = readFiniteNonNegative(usage, 'cache_read_input_tokens') ?? 0
  if (inputTokens === null && cacheCreation === 0 && cacheRead === 0) {
    return null
  }
  const totalInput = (inputTokens ?? 0) + cacheCreation + cacheRead
  return totalInput > 0 ? Math.round(totalInput) : null
}

const extractUsageRawOutputTokens = (usage: unknown): number | null => {
  if (!isRecord(usage)) {
    return null
  }
  const outputTokens = readFiniteNonNegative(usage, 'output_tokens')
  if (outputTokens !== null) {
    return Math.round(outputTokens)
  }
  const completionTokens = readFiniteNonNegative(usage, 'completion_tokens')
  if (completionTokens !== null) {
    return Math.round(completionTokens)
  }
  return null
}

/**
 * 提取本轮回复中「会保留到下一轮上下文」的输出 Token 数。
 * 严格遵循 DeepSeek 多轮对话上下文规则：
 * - output_tokens 包含最终正文、思考过程（thinking_tokens / reasoning_tokens）与安全审查（safety_tokens）；
 * - 历史轮次的思考过程（reasoning_content / thinking）与安全审查输出不会回传给下一轮请求；
 * - 因此带入下一轮的真实输出上下文 = output_tokens - thinking_tokens - safety_tokens。
 */
export const extractRetainedOutputTokens = (
  reply: Pick<AssistantMessage, 'blocks' | 'usage'>
): number | null => {
  const usage: unknown = reply.usage
  if (!isRecord(usage)) {
    return null
  }
  const rawOutput = extractUsageRawOutputTokens(usage)
  if (rawOutput === null) {
    return null
  }
  if (rawOutput === 0) {
    return 0
  }

  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : null
  const completionDetails = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : null

  if (outputDetails) {
    const thinking =
      readFiniteNonNegative(outputDetails, 'thinking_tokens') ??
      readFiniteNonNegative(outputDetails, 'reasoning_tokens') ??
      0
    const safety = readFiniteNonNegative(outputDetails, 'safety_tokens') ?? 0
    return Math.max(0, Math.round(rawOutput - thinking - safety))
  }

  if (completionDetails) {
    const reasoning = readFiniteNonNegative(completionDetails, 'reasoning_tokens') ?? 0
    return Math.max(0, Math.round(rawOutput - reasoning))
  }

  // 某些中转/旧格式未返回 output_tokens_details，但本轮存在非空思考块时，用正文公式估算并封顶于 rawOutput
  const hasThinkingBlock = reply.blocks.some(
    (block) => block.type === 'thinking' && block.thinking.trim().length > 0
  )
  if (hasThinkingBlock) {
    const visibleEstimate = estimateTextTokens(getReplyText(reply as AssistantMessage))
    return Math.min(rawOutput, visibleEstimate)
  }

  return rawOutput
}

/**
 * 计算单次干净轮次（无 server_tool_use 多步累计）结束后，实际保留在上下文窗口中的总 Token 数：
 * retainedTotal = (input_tokens + cache_creation_input_tokens + cache_read_input_tokens) + retainedOutputTokens
 */
export const extractRetainedTurnTotalTokens = (
  reply: Pick<AssistantMessage, 'blocks' | 'usage'>
): number | null => {
  if (hasServerToolUse(reply)) {
    return null
  }
  const inputTokens = extractUsageInputTokens(reply.usage)
  const retainedOutput = extractRetainedOutputTokens(reply)
  if (inputTokens !== null) {
    const total = inputTokens + (retainedOutput ?? 0)
    return total > 0 ? total : null
  }
  // 仅有 OpenAI total_tokens 且缺少分项拆解时的兜底
  return extractUsageTotalTokens(reply.usage)
}

/** 估算系统指令与内置工具声明占用的 Token 数 */
export const estimateInstructionsAndToolsTokens = ({
  systemPrompt = DEFAULT_SYSTEM_PROMPT,
  latestReminder,
  searchEnabled,
}: {
  systemPrompt?: string
  latestReminder?: string
  searchEnabled: boolean
}): number => {
  const fullSystem = latestReminder ? `${systemPrompt}\n${latestReminder}` : systemPrompt
  const systemTokens = estimateTextTokens(fullSystem)
  const toolTokens = BASE_READ_URL_TOOL_TOKENS + (searchEnabled ? WEB_SEARCH_TOOL_SCHEMA_TOKENS : 0)
  return systemTokens + toolTokens
}

/**
 * 估算单条历史用户消息的 Token 数，严格对齐 reply.ts 的 toRequestMessages / toFileBlocks 规则：
 * 历史消息中 serverId 为 null 的附件（如导入/跨设备同步且本地无原件的附件）不会进入 API 请求，不计入上下文。
 */
const estimateUserMessageTokens = (
  message: UserMessage,
  includeUnsentAttachments = false
): number => {
  const effectiveFiles = includeUnsentAttachments
    ? message.files
    : message.files.filter((file) => Boolean(file.serverId))
  if (!message.content && effectiveFiles.length === 0) {
    return 0
  }
  let total = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.content)
  for (const file of effectiveFiles) {
    total += estimateFileAttachmentTokens(file)
  }
  return total
}

const estimateAssistantMessageTokens = (message: AssistantMessage): number => {
  let contentTokens = estimateTextTokens(getReplyText(message))
  for (const block of message.blocks) {
    if (block.type === 'web_fetch_tool_result' && block.kind === 'read_link') {
      if (block.content.type === 'web_fetch_result') {
        contentTokens += estimateTextTokens(block.content.url)
        if (block.content.content.title) {
          contentTokens += estimateTextTokens(block.content.content.title)
        }
        if (block.content.content.source.data) {
          contentTokens += estimateTextTokens(block.content.content.source.data)
        }
      }
    }
  }
  return contentTokens > 0 ? MESSAGE_OVERHEAD_TOKENS + contentTokens : 0
}

/**
 * 为当前可见分支的历史消息生成稳定指纹。
 * 编辑消息、删除消息、重新生成或切换分支时指纹变化，自动触发校准缓存失效并回退公式重算。
 */
export const buildVisibleHistorySignature = (visibleMessages: Message[]): string => {
  const rounds = getContextRounds(visibleMessages)
  if (rounds.length === 0) {
    return ''
  }
  return rounds
    .map(([user, reply]) => {
      const fileSig = user.files.map((f) => `${f.id}:${f.size}`).join(',')
      const replyTextLen = getReplyText(reply).length
      return `u:${user.id}:${user.content.length}:${fileSig}|a:${reply.id}:${reply.status}:${reply.blocks.length}:${replyTextLen}`
    })
    .join(';')
}

/** 回退公式：累加当前可见分支中所有实际会进入请求上下文的历史消息 Token（与 reply.ts toRequestMessages 一致） */
export const estimateHistoryTokens = (visibleMessages: Message[]): number => {
  let total = 0
  for (const [user, reply] of getContextRounds(visibleMessages)) {
    const userTokens = estimateUserMessageTokens(user)
    if (userTokens === 0) {
      continue
    }
    total += userTokens + estimateAssistantMessageTokens(reply)
  }
  return total
}

const findInFlightTail = (
  visibleMessages: Message[]
): { user: UserMessage; reply: AssistantMessage } | null => {
  const last = visibleMessages.at(-1)
  const prev = visibleMessages.at(-2)
  if (
    last?.role === 'assistant' &&
    (last.status === 'pending' || last.status === 'streaming') &&
    prev?.role === 'user'
  ) {
    return { user: prev, reply: last }
  }
  return null
}

/** 返回可用于持久化校准的最新干净已完成轮次及其有效保留总 Token 数 */
export const resolveCalibratableTurn = (
  visibleMessages: Message[]
): { totalTokens: number; signature: string } | null => {
  const rounds = getContextRounds(visibleMessages)
  const lastRound = rounds.at(-1)
  if (!lastRound) {
    return null
  }
  const [, reply] = lastRound
  if (reply.status !== 'done' && reply.status !== 'stopped') {
    return null
  }
  const totalTokens = extractRetainedTurnTotalTokens(reply)
  if (totalTokens === null) {
    return null
  }
  const signature = buildVisibleHistorySignature(visibleMessages)
  if (!signature) {
    return null
  }
  return { totalTokens, signature }
}

/** 计算当前会话完整的上下文 Token 分项统计与状态 */
export const computeContextTokenBreakdown = ({
  visibleMessages,
  draftTextTokens,
  draftAttachmentTokens,
  searchEnabled,
  latestReminder,
  cachedCalibration = null,
  limit = CONTEXT_WINDOW_LIMIT,
}: {
  visibleMessages: Message[]
  draftTextTokens: number
  draftAttachmentTokens: number
  searchEnabled: boolean
  latestReminder?: string
  cachedCalibration?: UsageCalibrationRecord | null
  limit?: number
}): TokenBreakdown => {
  const currentInput = Math.max(0, Math.round(draftTextTokens) + Math.round(draftAttachmentTokens))
  const rounds = getContextRounds(visibleMessages)
  const inFlight = findInFlightTail(visibleMessages)
  const hasConversationContext = rounds.length > 0 || inFlight !== null

  // 全新空会话且无草稿输入时，严格归零，确保空环轨道状态清晰可见。
  if (!hasConversationContext && currentInput === 0) {
    return {
      conversation: 0,
      currentInput: 0,
      instructionsAndTools: 0,
      totalUsed: 0,
      free: limit,
      limit,
      usageRatio: 0,
      status: 'normal',
      warningLevel: 'none',
      calibrated: false,
    }
  }

  const instructionsAndTools = estimateInstructionsAndToolsTokens({
    searchEnabled,
    latestReminder,
  })

  let conversation = 0
  let calibrated = false

  if (inFlight) {
    const prior = resolveCompletedHistoryConversation(
      visibleMessages,
      rounds,
      cachedCalibration,
      latestReminder
    )
    const estimatedTurnBase = prior.conversation + estimateUserMessageTokens(inFlight.user, true)
    const estimatedTurnOutput = estimateAssistantMessageTokens(inFlight.reply)
    const inFlightInstructions = estimateInstructionsAndToolsTokens({
      searchEnabled: Boolean(inFlight.reply.search ?? searchEnabled),
      latestReminder: inFlight.reply.latestReminder ?? latestReminder,
    })

    // 仅在 streaming 且未触发多步服务端工具调用时读取实时 usage，避免续写 pending 复用旧 usage 或搜索多步计费膨胀
    if (inFlight.reply.status === 'streaming' && !hasServerToolUse(inFlight.reply)) {
      const inFlightInput = extractUsageInputTokens(inFlight.reply.usage)
      const inFlightRawOutput = extractUsageRawOutputTokens(inFlight.reply.usage)
      if (inFlightInput !== null && inFlightRawOutput !== null && inFlightRawOutput > 0) {
        const retainedOutput = extractRetainedOutputTokens(inFlight.reply) ?? 0
        const retainedTotal = inFlightInput + retainedOutput
        const apiConversation = Math.max(
          0,
          retainedTotal - Math.min(retainedTotal, inFlightInstructions)
        )
        conversation = Math.max(prior.conversation, apiConversation)
        calibrated = true
      } else if (inFlightInput !== null) {
        const apiBaseConversation = Math.max(
          0,
          inFlightInput - Math.min(inFlightInput, inFlightInstructions)
        )
        // 若 message_start 仅上报未命中缓存或占位 input_tokens，取与已知前序基线的较大值，杜绝流式过程中统计回退减小
        conversation = Math.max(estimatedTurnBase, apiBaseConversation) + estimatedTurnOutput
        calibrated = true
      } else {
        conversation = estimatedTurnBase + estimatedTurnOutput
        calibrated = prior.calibrated
      }
    } else {
      conversation = estimatedTurnBase + estimatedTurnOutput
      calibrated = prior.calibrated
    }
  } else if (rounds.length > 0) {
    const completed = resolveCompletedHistoryConversation(
      visibleMessages,
      rounds,
      cachedCalibration,
      latestReminder
    )
    conversation = completed.conversation
    calibrated = completed.calibrated
  }

  const totalUsed = conversation + currentInput + instructionsAndTools
  const free = Math.max(0, limit - totalUsed)
  const usageRatio = limit > 0 ? totalUsed / limit : 0
  const status: ContextUsageStatus =
    usageRatio >= CONTEXT_DANGER_THRESHOLD
      ? 'danger'
      : usageRatio >= CONTEXT_WARNING_THRESHOLD
        ? 'warning'
        : 'normal'
  const warningLevel: ContextWarningLevel =
    totalUsed > limit
      ? 'exceeded'
      : usageRatio >= CONTEXT_WARNING_THRESHOLD
        ? 'near_limit'
        : 'none'

  return {
    conversation,
    currentInput,
    instructionsAndTools,
    totalUsed,
    free,
    limit,
    usageRatio,
    status,
    warningLevel,
    calibrated,
  }
}

const resolveCompletedHistoryConversation = (
  visibleMessages: Message[],
  rounds: [UserMessage, AssistantMessage][],
  cachedCalibration: UsageCalibrationRecord | null,
  latestReminder?: string
): { conversation: number; calibrated: boolean } => {
  if (rounds.length === 0) {
    return { conversation: 0, calibrated: false }
  }

  // 从后向前查找最近一个干净锚点（具备有效 usage 且无 server_tool_use 多步累计计费），
  // 其后的搜索轮次或无 usage 轮次仅按 DeepSeek 公式累加实际会保留到下一轮的正文与提问。
  for (let i = rounds.length - 1; i >= 0; i -= 1) {
    const [, reply] = rounds[i]
    const retainedTotal = extractRetainedTurnTotalTokens(reply)
    if (retainedTotal === null) {
      continue
    }
    const anchorInstructions = estimateInstructionsAndToolsTokens({
      searchEnabled: Boolean(reply.search),
      latestReminder: reply.latestReminder ?? latestReminder,
    })
    let conversation = Math.max(0, retainedTotal - Math.min(retainedTotal, anchorInstructions))
    for (let j = i + 1; j < rounds.length; j += 1) {
      const [laterUser, laterReply] = rounds[j]
      const userTokens = estimateUserMessageTokens(laterUser)
      if (userTokens === 0) {
        continue
      }
      conversation += userTokens + estimateAssistantMessageTokens(laterReply)
    }
    return { conversation, calibrated: true }
  }

  const lastRound = rounds.at(-1)
  const signature = buildVisibleHistorySignature(visibleMessages)
  if (
    lastRound &&
    !hasServerToolUse(lastRound[1]) &&
    cachedCalibration &&
    cachedCalibration.signature === signature &&
    Number.isFinite(cachedCalibration.totalTokens) &&
    cachedCalibration.totalTokens > 0
  ) {
    const turnInstructions = estimateInstructionsAndToolsTokens({
      searchEnabled: Boolean(lastRound[1].search),
      latestReminder: lastRound[1].latestReminder ?? latestReminder,
    })
    const total = Math.round(cachedCalibration.totalTokens)
    return {
      conversation: Math.max(0, total - Math.min(total, turnInstructions)),
      calibrated: true,
    }
  }

  return {
    conversation: estimateHistoryTokens(visibleMessages),
    calibrated: false,
  }
}

/** 格式化 Token 数值：<1000 显示原整数，>=1000 自动按 K / M 格式化（保留 1 位小数） */
export const formatTokenCount = (count: number): string => {
  const normalized = Math.max(0, Math.round(Number.isFinite(count) ? count : 0))
  if (normalized < 1000) {
    return String(normalized)
  }
  if (normalized < 999_950) {
    return `${(normalized / 1000).toFixed(1)}K`
  }
  return `${(normalized / 1_000_000).toFixed(1)}M`
}

/** 格式化使用百分比：0 显示 0%，(0%, 1%) 显示 <1%，其余向下取整避免临界点颜色与数字不一致 */
export const formatUsagePercent = (used: number, limit = CONTEXT_WINDOW_LIMIT): string => {
  if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(limit) || limit <= 0) {
    return '0%'
  }
  const percent = (used / limit) * 100
  if (percent < 1) {
    return '<1%'
  }
  return `${Math.floor(percent)}%`
}

/**
 * 计算 SVG 进度弧的 stroke-dashoffset。
 * 用量为 0 时返回 null（不渲染弧线，避免 stroke-linecap="round" 在 12 点钟位置画出多余圆点）；
 * 有进度时至少展示 MIN_VISIBLE_RING_RATIO 弧段，超过 100% 时封顶为完整闭环。
 */
export const computeRingStrokeOffset = (ratio: number, circumference: number): number | null => {
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return null
  }
  const visualRatio = Math.min(1, Math.max(MIN_VISIBLE_RING_RATIO, ratio))
  return circumference * (1 - visualRatio)
}
