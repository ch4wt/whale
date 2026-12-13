import { useEffect, useMemo, useState } from 'react'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { EMPTY_DRAFT, useDrafts, type DraftAttachment } from '../../services/chat/drafts.js'
import { createLatestReminder } from '../../services/chat/latestReminder.js'
import { useChatStore } from '../../services/chat/store.js'
import { useUploads } from '../../services/attachments.js'
import { BATCH_OUTPUT_TOKENS, needsTextBatches } from '../../services/textBatches.js'
import { useSettings } from '../../services/settings.js'
import {
  computeContextTokenBreakdown,
  estimateFileAttachmentTokens,
  estimateTextTokens,
  isPlainTextFile,
  resolveCalibratableTurn,
  type TokenBreakdown,
} from '../../utils/tokenCounter.js'
import { readSessionUsageCalibration, writeSessionUsageCalibration } from './usageStorage.js'

const DRAFT_DEBOUNCE_MS = 150
const MAX_FULL_READ_BYTES = 4 * 1024 * 1024
const SAMPLE_READ_BYTES = 1024 * 1024

/** 按 File 实例缓存已解析文本附件的 Token 数，避免重复读取文件 */
const parsedFileTokens = new WeakMap<File, number>()

const readPlainTextFileTokens = async (file: File): Promise<number> => {
  const cached = parsedFileTokens.get(file)
  if (cached !== undefined) {
    return cached
  }
  let tokens: number
  try {
    if (file.size <= MAX_FULL_READ_BYTES) {
      const content = await file.text()
      tokens = estimateFileAttachmentTokens(
        { name: file.name, size: file.size, isImage: false, mimeType: file.type },
        content
      )
    } else {
      const slice = file.slice(0, SAMPLE_READ_BYTES)
      const content = await slice.text()
      const sampleTokens = estimateTextTokens(content)
      tokens =
        sampleTokens > 0
          ? Math.ceil((sampleTokens * file.size) / SAMPLE_READ_BYTES)
          : estimateFileAttachmentTokens({
              name: file.name,
              size: file.size,
              isImage: false,
              mimeType: file.type,
            })
    }
  } catch {
    tokens = estimateFileAttachmentTokens({
      name: file.name,
      size: file.size,
      isImage: false,
      mimeType: file.type,
    })
  }
  parsedFileTokens.set(file, tokens)
  return tokens
}

const sumDraftAttachmentTokens = (attachments: DraftAttachment[]): number => {
  let total = 0
  for (const attachment of attachments) {
    const { file, isImage } = attachment
    if (!isImage && needsTextBatches(file.name, file.type, file.size)) continue
    const cached = !isImage ? parsedFileTokens.get(file) : undefined
    if (cached !== undefined) {
      total += cached
    } else {
      total += estimateFileAttachmentTokens({
        name: file.name,
        size: file.size,
        isImage,
        mimeType: file.type,
      })
    }
  }
  return total
}

/**
 * 订阅当前会话历史、输入框草稿（150ms 防抖）及工具开关，
 * 实时计算上下文 Token 分项统计并自动持久化服务端 usage 校准基准。
 */
export const useContextTokens = (sessionId: string | null): TokenBreakdown => {
  const session = useChatStore((state) =>
    sessionId !== null && Object.hasOwn(state.sessionCache, sessionId)
      ? state.sessionCache[sessionId]
      : undefined
  )
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const searchEnabled = useSettings((state) => state.search)
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)

  const [debouncedDraft, setDebouncedDraft] = useState<{
    sessionId: string | null
    text: string
    tokens: number
  }>(() => ({
    sessionId,
    text: draft.text,
    tokens: estimateTextTokens(draft.text),
  }))

  // 切换会话或清空文本时立即同步；同一会话内持续输入时使用 150ms 防抖避免长文本卡顿。
  useEffect(() => {
    if (debouncedDraft.sessionId !== sessionId || draft.text === '') {
      setDebouncedDraft({
        sessionId,
        text: draft.text,
        tokens: estimateTextTokens(draft.text),
      })
      return
    }
    if (debouncedDraft.text === draft.text) {
      return
    }
    const timer = window.setTimeout(() => {
      setDebouncedDraft({
        sessionId,
        text: draft.text,
        tokens: estimateTextTokens(draft.text),
      })
    }, DRAFT_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [sessionId, draft.text, debouncedDraft.sessionId, debouncedDraft.text])

  // 异步读取纯文本/代码类待发送附件内容，按 DeepSeek 公式精确计入当前输入。
  const [attachmentTick, setAttachmentTick] = useState(0)
  useEffect(() => {
    const unread = draft.attachments.filter(
      (item) =>
        !item.isImage &&
        !needsTextBatches(item.file.name, item.file.type, item.file.size) &&
        isPlainTextFile(item.file.name, item.file.type) &&
        !parsedFileTokens.has(item.file)
    )
    if (unread.length === 0) {
      return
    }
    let alive = true
    void Promise.all(unread.map((item) => readPlainTextFileTokens(item.file))).then(() => {
      if (alive) {
        setAttachmentTick((value) => value + 1)
      }
    })
    return () => {
      alive = false
    }
  }, [draft.attachments])

  const visibleMessages = useMemo(() => (session ? getVisibleMessages(session) : []), [session])

  // 对话完成收到 API usage 后，将真实总 Token 与当前分支指纹持久化作为该会话校准基准。
  useEffect(() => {
    if (!sessionId) {
      return
    }
    const calibratable = resolveCalibratableTurn(visibleMessages)
    if (!calibratable) {
      return
    }
    writeSessionUsageCalibration(sessionId, {
      totalTokens: calibratable.totalTokens,
      signature: calibratable.signature,
      updatedAt: Date.now(),
    })
  }, [sessionId, visibleMessages])

  const latestReminder = useMemo(
    () => createLatestReminder({ locale, location }),
    [locale, location]
  )

  // 切换会话的瞬间直接以当前 sessionId 的草稿为准，绝不串用上一个会话的防抖值。
  const draftTextTokens =
    debouncedDraft.sessionId === sessionId ? debouncedDraft.tokens : estimateTextTokens(draft.text)

  // 最终对话只引用摘要，分段阅读的输入不占同一个上下文窗口。
  const summaryTokens = useUploads((state) =>
    draft.attachments.reduce((total, { id }) => {
      const task = state.tasks[id]
      return task?.status === 'staged' ? total + task.parts.length * BATCH_OUTPUT_TOKENS : total
    }, 0)
  )
  const draftAttachmentTokens =
    summaryTokens +
    useMemo(
      () => sumDraftAttachmentTokens(draft.attachments),
      // attachmentTick 驱动异步文本附件解析完成后的重算
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [draft.attachments, attachmentTick]
    )

  return useMemo(() => {
    const cachedCalibration = sessionId ? readSessionUsageCalibration(sessionId) : null
    return computeContextTokenBreakdown({
      visibleMessages,
      draftTextTokens,
      draftAttachmentTokens,
      searchEnabled,
      latestReminder,
      cachedCalibration,
    })
  }, [
    sessionId,
    visibleMessages,
    draftTextTokens,
    draftAttachmentTokens,
    searchEnabled,
    latestReminder,
  ])
}
