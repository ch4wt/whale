import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { usePreviewFile } from '../../services/previewState.js'
import {
  groupMessagesIntoTurns,
  ShareTurnRow,
  toggleShareTurn,
  useConvShareStore,
} from '../../features/conv-share/index.js'
import { useTranslate } from '../../i18n/index.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import { consumeMessageJump, useMessageJump } from '../../services/chat/messageJumpState.js'
import type { Message, Session } from '../../services/chat/types.js'
import { IconChevronDownOutline14 } from '../base/icons.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ConversationOutline } from './ConversationOutline.js'
import styles from './MessageList.module.css'
import { extractOutlineItems, shouldShowOutline } from './outlineState.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { isNearBottom, resolveScrollTransition } from './scrollState.js'
import { UserMessage } from './UserMessage.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}

const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }
const SEARCH_HIGHLIGHT_DURATION_MS = 1500

const escapeSelectorValue = (value: string): string =>
  typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')

const scrollMessageElementIntoView = (
  scrollEl: HTMLDivElement,
  targetEl: HTMLElement,
  block: 'center' | 'start' = 'center'
): number | null => {
  const containerRect = scrollEl.getBoundingClientRect()
  const elRect = targetEl.getBoundingClientRect()
  if (containerRect.height > 0) {
    const offsetWithinContainer = elRect.top - containerRect.top + scrollEl.scrollTop
    const desiredTop =
      block === 'start' || elRect.height > containerRect.height * 0.8
        ? offsetWithinContainer - 24
        : offsetWithinContainer - (containerRect.height - elRect.height) / 2
    const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
    const clampedTop = Math.max(0, Math.min(desiredTop, maxTop))
    if (typeof scrollEl.scrollTo === 'function') {
      scrollEl.scrollTo({ top: clampedTop, behavior: 'smooth' })
    } else {
      scrollEl.scrollTop = clampedTop
    }
    return clampedTop
  }
  if (typeof targetEl.scrollIntoView === 'function') {
    targetEl.scrollIntoView({ behavior: 'smooth', block })
  }
  return null
}

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const previewOpen = usePreviewFile() !== null
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const pendingJump = useMessageJump((state) => state.target)
  const [highlight, setHighlight] = useState<{
    sessionId: string
    messageId: string
    nonce: number
  } | null>(null)
  const highlightRef = useRef(highlight)
  highlightRef.current = highlight
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const highlightFrameRef = useRef<number | null>(null)
  const messages = getVisibleMessages(session)
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  const syncScrollButton = useCallback((el: HTMLDivElement) => {
    const nearBottom = isNearBottom(el)
    if (nearBottom) {
      stickyRef.current = true
    }
    scrollTopRef.current = el.scrollTop
    setShowScrollToBottom(!stickyRef.current && !nearBottom)
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    stickyRef.current = true
    setShowScrollToBottom(false)
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const handleResize = () => {
      if (stickyRef.current) {
        scrollToBottom()
        setShowScrollToBottom(false)
        return
      }
      if (isNearBottom(scroll)) {
        stickyRef.current = true
        setShowScrollToBottom(false)
      }
    }
    const observer = new ResizeObserver(handleResize)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      syncScrollButton(scroll)
      return
    }
    const activeJump = useMessageJump.getState().target
    if (activeJump && activeJump.conversationId === session.id) {
      stickyRef.current = false
      return
    }
    stickyRef.current = true
    scrollToBottom()
    setShowScrollToBottom(false)
  }, [session.id, lastMessageId, scrollToBottom, syncScrollButton])

  const clearHighlightTimers = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
    if (highlightFrameRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(highlightFrameRef.current)
      highlightFrameRef.current = null
    }
  }, [])

  // 切换会话或卸载时及时清理高亮定时器
  useEffect(() => {
    clearHighlightTimers()
    setHighlight((current) => (current?.sessionId === session.id ? current : null))
    return () => {
      clearHighlightTimers()
    }
  }, [session.id, clearHighlightTimers])

  // 搜索结果点击跳转：等目标消息渲染到 DOM 后平滑居中滚动并施加 ~1.5s 淡出高亮
  useEffect(() => {
    if (!pendingJump || pendingJump.conversationId !== session.id) {
      return
    }
    const scrollEl = scrollRef.current
    if (!scrollEl) {
      return
    }
    const targetEl = scrollEl.querySelector<HTMLElement>(
      `[data-message-id="${escapeSelectorValue(pendingJump.messageId)}"]`
    )
    if (!targetEl) {
      if (!session.messages.some((item) => item.id === pendingJump.messageId)) {
        consumeMessageJump(pendingJump.token)
      }
      return
    }

    stickyRef.current = false
    const targetTop = scrollMessageElementIntoView(scrollEl, targetEl)
    if (targetTop !== null) {
      scrollTopRef.current = targetTop
      setShowScrollToBottom(
        !isNearBottom({
          scrollHeight: scrollEl.scrollHeight,
          scrollTop: targetTop,
          clientHeight: scrollEl.clientHeight,
        })
      )
    }
    consumeMessageJump(pendingJump.token)

    clearHighlightTimers()
    const targetSessionId = session.id
    const targetMessageId = pendingJump.messageId
    const targetToken = pendingJump.token

    const applyHighlight = () => {
      setHighlight({ sessionId: targetSessionId, messageId: targetMessageId, nonce: targetToken })
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null
        setHighlight((current) => (current?.nonce === targetToken ? null : current))
      }, SEARCH_HIGHLIGHT_DURATION_MS)
    }

    const sameHighlighted =
      highlightRef.current?.sessionId === targetSessionId &&
      highlightRef.current.messageId === targetMessageId
    if (sameHighlighted && typeof requestAnimationFrame === 'function') {
      setHighlight(null)
      highlightFrameRef.current = requestAnimationFrame(() => {
        highlightFrameRef.current = null
        applyHighlight()
      })
    } else {
      applyHighlight()
    }
  }, [pendingJump, session.id, messages, session.messages, clearHighlightTimers])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
      setShowScrollToBottom(false)
    } else {
      el.scrollTop = scrollTopRef.current
      syncScrollButton(el)
    }
    const onScroll = () => {
      const next = resolveScrollTransition({
        sticky: stickyRef.current,
        prevScrollTop: scrollTopRef.current,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      })
      stickyRef.current = next.sticky
      scrollTopRef.current = next.scrollTop
      setShowScrollToBottom(next.showScrollToBottom)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom, syncScrollButton])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  const shareActive = useConvShareStore(
    (state) => state.active && state.sessionId === session.id
  )
  const selectedTurnIds = useConvShareStore((state) => state.selectedTurnIds)
  const shareBusy = useConvShareStore((state) => state.busyAction !== null)
  const turns = useMemo(
    () => (shareActive ? groupMessagesIntoTurns(messages) : []),
    [shareActive, messages]
  )
  const indexById = useMemo(
    () => (shareActive ? new Map(messages.map((msg, idx) => [msg.id, idx])) : null),
    [shareActive, messages]
  )
  const outlineItems = useMemo(
    () => extractOutlineItems(messages, t('chatOutlineAttachmentFallback')),
    [messages, t]
  )
  const showOutline = shouldShowOutline(outlineItems, isMobile)

  const jumpToOutlineMessage = useCallback((messageId: string) => {
    const scrollEl = scrollRef.current
    if (!scrollEl) {
      return
    }
    const targetEl = scrollEl.querySelector<HTMLElement>(
      `[data-message-id="${escapeSelectorValue(messageId)}"]`
    )
    if (!targetEl) {
      return
    }
    stickyRef.current = false
    const targetTop = scrollMessageElementIntoView(scrollEl, targetEl, 'start')
    const checkTop = targetTop ?? scrollEl.scrollTop
    setShowScrollToBottom(
      !isNearBottom({
        scrollHeight: scrollEl.scrollHeight,
        scrollTop: checkTop,
        clientHeight: scrollEl.clientHeight,
      })
    )
  }, [])

  const renderMessageItem = (message: Message, index: number) => {
    const highlighted = highlight?.sessionId === session.id && highlight.messageId === message.id
    return message.role === 'user' ? (
      <UserMessage
        key={message.id}
        sessionId={session.id}
        message={message}
        retryUploadId={uploadRetryId}
        isFirst={index === 0}
        isLast={index === lastIndex || index === lastIndex - 1}
        busy={streaming}
        highlighted={highlighted}
        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
        onSelectVersion={selectVersion}
      />
    ) : (
      <AssistantMessage
        key={message.id}
        sessionId={session.id}
        message={message}
        isLast={index === lastIndex}
        streaming={streaming && index === lastIndex}
        busy={streaming}
        highlighted={highlighted}
        versions={versions.get(message.id) ?? EMPTY_VERSIONS}
        onSelectVersion={selectVersion}
      />
    )
  }

  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div className={styles.stage}>
        <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
          <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
            <div ref={contentRef} className={styles.column}>
              {shareActive
                ? turns.map((turn) => (
                    <ShareTurnRow
                      key={turn.id}
                      turnIndex={turn.index}
                      selected={selectedTurnIds.has(turn.id)}
                      disabled={shareBusy}
                      onToggle={() => toggleShareTurn(turn.id)}
                    >
                      {turn.user
                        ? renderMessageItem(turn.user, indexById?.get(turn.user.id) ?? 0)
                        : null}
                      {turn.assistant
                        ? renderMessageItem(turn.assistant, indexById?.get(turn.assistant.id) ?? 0)
                        : null}
                    </ShareTurnRow>
                  ))
                : messages.map((message, index) => renderMessageItem(message, index))}
            </div>
          </div>
          <div className={styles.footerWrap}>
            {showScrollToBottom ? (
              <div className={styles.scrollButtonAnchor}>
                <button
                  type="button"
                  className={styles.scrollToBottom}
                  aria-label={t('scrollToBottom')}
                  onClick={jumpToBottom}
                >
                  <IconChevronDownOutline14 />
                </button>
              </div>
            ) : null}
            {footer}
          </div>
        </div>
        {showOutline && !previewOpen ? (
          <ConversationOutline
            sessionId={session.id}
            items={outlineItems}
            scrollContainerRef={scrollRef}
            onJumpToMessage={jumpToOutlineMessage}
          />
        ) : null}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
