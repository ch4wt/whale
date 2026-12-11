import clsx from 'clsx'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import styles from './ConversationOutline.module.css'
import {
  getOutlineAnchorTop,
  resolveActiveOutlineId,
  type OutlineElementMetric,
  type OutlineItem,
} from './outlineState.js'
import { isNearBottom } from './scrollState.js'

const CLOSE_DELAY_MS = 120
const MANUAL_LOCK_MS = 750
const OUTLINE_BOTTOM_THRESHOLD = 24
const TOOLTIP_GAP_PX = 10
const VIEWPORT_PADDING_PX = 8
const TOOLTIP_MAX_WIDTH = 340
const TOOLTIP_MIN_WIDTH = 160

type HoveredTip = {
  id: string
  text: string
  rowEl: HTMLButtonElement
}

type TooltipPosition = {
  top: number
  left: number
  maxWidth: number
}

/**
 * 桌面端右侧快捷目录：
 * - 收起态以竖向短横线（当前所在轮次高亮蓝色）呈现；
 * - 悬停或聚焦后展开为问题标题目录浮层，超长标题悬停时在左侧浮出完整原文；
 * - 点击条目平滑滚动定位到对应提问。
 */
export const ConversationOutline = ({
  sessionId,
  items,
  scrollContainerRef,
  onJumpToMessage,
}: {
  sessionId: string
  items: readonly OutlineItem[]
  scrollContainerRef: RefObject<HTMLDivElement | null>
  onJumpToMessage: (messageId: string) => void
}) => {
  const t = useTranslate()
  const rootRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const manualTargetRef = useRef<{ id: string; expiresAt: number } | null>(null)
  const focusOnExpandRef = useRef(false)

  const [expanded, setExpanded] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(() => items.at(-1)?.id ?? null)
  const [hoveredTip, setHoveredTip] = useState<HoveredTip | null>(null)
  const [tipPosition, setTipPosition] = useState<TooltipPosition | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const openOutline = useCallback(
    (moveFocus = false) => {
      clearCloseTimer()
      if (moveFocus) {
        focusOnExpandRef.current = true
      }
      setExpanded(true)
    },
    [clearCloseTimer]
  )

  const scheduleCloseOutline = useCallback(() => {
    clearCloseTimer()
    setHoveredTip(null)
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null
      setExpanded(false)
    }, CLOSE_DELAY_MS)
  }, [clearCloseTimer])

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer])

  // 切换会话时收起目录、清理临时状态并重置手动定位锁
  useEffect(() => {
    clearCloseTimer()
    manualTargetRef.current = null
    setExpanded(false)
    setHoveredTip(null)
  }, [sessionId, clearCloseTimer])

  // 根据滚动容器实时计算当前阅读所处的问题轮次
  const syncActiveFromScroll = useCallback(() => {
    if (items.length === 0) {
      setActiveId(null)
      return
    }
    const manual = manualTargetRef.current
    if (manual && performance.now() < manual.expiresAt) {
      if (items.some((item) => item.id === manual.id)) {
        setActiveId(manual.id)
        return
      }
      manualTargetRef.current = null
    }

    const scrollEl = scrollContainerRef.current
    if (!scrollEl) {
      setActiveId((prev) =>
        prev && items.some((item) => item.id === prev) ? prev : items[items.length - 1].id
      )
      return
    }

    const byId = new Map<string, HTMLElement>()
    for (const node of scrollEl.querySelectorAll<HTMLElement>('[data-message-id]')) {
      const id = node.dataset.messageId
      if (id) {
        byId.set(id, node)
      }
    }

    const metrics: OutlineElementMetric[] = []
    for (const item of items) {
      const el = byId.get(item.id)
      if (el) {
        metrics.push({ id: item.id, top: el.getBoundingClientRect().top })
      }
    }

    const rect = scrollEl.getBoundingClientRect()
    const anchorTop = getOutlineAnchorTop(rect.top, rect.height)
    const nearBottom = isNearBottom(scrollEl, OUTLINE_BOTTOM_THRESHOLD)
    const nextId = resolveActiveOutlineId({ items, metrics, anchorTop, nearBottom })
    setActiveId(nextId)
  }, [items, scrollContainerRef])

  useLayoutEffect(() => {
    syncActiveFromScroll()
  }, [syncActiveFromScroll])

  useEffect(() => {
    const scrollEl = scrollContainerRef.current
    if (!scrollEl) {
      return
    }
    let rafId = 0
    const scheduleSync = () => {
      if (rafId !== 0) {
        return
      }
      rafId = requestAnimationFrame(() => {
        rafId = 0
        syncActiveFromScroll()
      })
    }
    const cancelManualLock = () => {
      manualTargetRef.current = null
    }

    scrollEl.addEventListener('scroll', scheduleSync, { passive: true })
    scrollEl.addEventListener('wheel', cancelManualLock, { passive: true })
    scrollEl.addEventListener('touchstart', cancelManualLock, { passive: true })
    scrollEl.addEventListener('pointerdown', cancelManualLock, { passive: true })

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null
    if (observer) {
      observer.observe(scrollEl)
      const contentEl = scrollEl.firstElementChild
      if (contentEl instanceof Element) {
        observer.observe(contentEl)
      }
    }

    return () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId)
      }
      scrollEl.removeEventListener('scroll', scheduleSync)
      scrollEl.removeEventListener('wheel', cancelManualLock)
      scrollEl.removeEventListener('touchstart', cancelManualLock)
      scrollEl.removeEventListener('pointerdown', cancelManualLock)
      observer?.disconnect()
    }
  }, [scrollContainerRef, syncActiveFromScroll])

  // 展开卡片或收起轨道时，将当前激活项滚动到可视范围内
  useLayoutEffect(() => {
    if (!activeId) {
      return
    }
    const container = expanded ? listRef.current : railRef.current
    if (!container) {
      return
    }
    const activeNode = Array.from(
      container.querySelectorAll<HTMLElement>('[data-outline-id]')
    ).find((node) => node.dataset.outlineId === activeId)
    if (activeNode && typeof activeNode.scrollIntoView === 'function') {
      activeNode.scrollIntoView({ block: 'nearest' })
    }
    if (expanded && focusOnExpandRef.current) {
      focusOnExpandRef.current = false
      const targetFocus = activeNode ?? listRef.current?.querySelector<HTMLElement>('[data-outline-id]')
      targetFocus?.focus({ preventScroll: true })
    }
  }, [expanded, activeId])

  // 计算左侧完整问题悬浮提示坐标，避免溢出视口或遮挡目录卡片
  useLayoutEffect(() => {
    if (!expanded || !hoveredTip) {
      setTipPosition(null)
      return
    }
    const cardEl = cardRef.current
    const tipEl = tooltipRef.current
    if (!cardEl || !tipEl) {
      return
    }
    const cardRect = cardEl.getBoundingClientRect()
    const rowRect = hoveredTip.rowEl.getBoundingClientRect()
    const maxWidth = Math.max(
      TOOLTIP_MIN_WIDTH,
      Math.min(TOOLTIP_MAX_WIDTH, cardRect.left - TOOLTIP_GAP_PX - VIEWPORT_PADDING_PX)
    )
    tipEl.style.maxWidth = `${maxWidth}px`
    const tipRect = tipEl.getBoundingClientRect()
    const left = Math.max(VIEWPORT_PADDING_PX, cardRect.left - tipRect.width - TOOLTIP_GAP_PX)
    const centeredTop = rowRect.top + rowRect.height / 2 - tipRect.height / 2
    const top = Math.max(
      VIEWPORT_PADDING_PX,
      Math.min(centeredTop, window.innerHeight - tipRect.height - VIEWPORT_PADDING_PX)
    )
    setTipPosition({ top, left, maxWidth })
  }, [expanded, hoveredTip])

  const handleSelectItem = (messageId: string) => {
    manualTargetRef.current = {
      id: messageId,
      expiresAt: performance.now() + MANUAL_LOCK_MS,
    }
    setActiveId(messageId)
    onJumpToMessage(messageId)
  }

  const handleItemEnter = (item: OutlineItem, rowEl: HTMLButtonElement) => {
    const titleEl = rowEl.querySelector<HTMLElement>('[data-outline-title]')
    if (!titleEl || titleEl.scrollWidth <= titleEl.clientWidth + 1) {
      setHoveredTip(null)
      return
    }
    setHoveredTip({ id: item.id, text: item.title, rowEl })
  }

  const handleItemLeave = (itemId: string) => {
    setHoveredTip((current) => (current?.id === itemId ? null : current))
  }

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextFocused = event.relatedTarget
    if (nextFocused instanceof Node && rootRef.current?.contains(nextFocused)) {
      return
    }
    focusOnExpandRef.current = false
    scheduleCloseOutline()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && expanded) {
      event.stopPropagation()
      clearCloseTimer()
      focusOnExpandRef.current = false
      setHoveredTip(null)
      setExpanded(false)
      if (
        rootRef.current?.contains(document.activeElement) &&
        document.activeElement instanceof HTMLElement
      ) {
        document.activeElement.blur()
      }
      return
    }
    if (!expanded || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) {
      return
    }
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[data-outline-id]') ?? []
    )
    if (buttons.length === 0) {
      return
    }
    event.preventDefault()
    const currentIdx = buttons.findIndex((button) => button === document.activeElement)
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const nextIdx =
      currentIdx === -1
        ? event.key === 'ArrowDown'
          ? 0
          : buttons.length - 1
        : (currentIdx + delta + buttons.length) % buttons.length
    buttons[nextIdx].focus()
  }

  const resolvedActiveId =
    activeId && items.some((item) => item.id === activeId) ? activeId : (items.at(-1)?.id ?? null)

  return (
    <nav
      ref={rootRef}
      aria-label={t('chatOutlineAriaLabel')}
      className={styles.root}
      onMouseEnter={() => openOutline(false)}
      onMouseLeave={scheduleCloseOutline}
      onFocus={(event) => {
        if (event.target === railRef.current) {
          openOutline(true)
        } else {
          openOutline(false)
        }
      }}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      {expanded ? (
        <div ref={cardRef} className={styles.card}>
          <div
            ref={listRef}
            className={styles.list}
            onScroll={() => setHoveredTip(null)}
          >
            {items.map((item) => {
              const active = item.id === resolvedActiveId
              return (
                <button
                  key={item.id}
                  type="button"
                  data-outline-id={item.id}
                  aria-current={active ? 'true' : undefined}
                  className={clsx(styles.item, active && styles.itemActive)}
                  onClick={() => handleSelectItem(item.id)}
                  onMouseEnter={(event) => handleItemEnter(item, event.currentTarget)}
                  onMouseLeave={() => handleItemLeave(item.id)}
                  onFocus={(event) => handleItemEnter(item, event.currentTarget)}
                  onBlur={() => handleItemLeave(item.id)}
                >
                  <span data-outline-title="" className={styles.itemTitle}>
                    {item.title}
                  </span>
                  <span
                    className={clsx(styles.itemTick, active && styles.itemTickActive)}
                    aria-hidden="true"
                  />
                </button>
              )
            })}
          </div>
        </div>
      ) : (
        <div
          ref={railRef}
          role="button"
          tabIndex={0}
          aria-label={t('chatOutlineOpenAriaLabel')}
          aria-expanded={false}
          className={styles.rail}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openOutline(true)
            }
          }}
        >
          {items.map((item) => {
            const active = item.id === resolvedActiveId
            return (
              <span
                key={item.id}
                data-outline-id={item.id}
                aria-hidden="true"
                className={clsx(styles.railTick, active && styles.railTickActive)}
              />
            )
          })}
        </div>
      )}

      {expanded && hoveredTip
        ? createPortal(
            <div
              ref={tooltipRef}
              role="tooltip"
              className={styles.previewTooltip}
              style={
                tipPosition
                  ? {
                      top: tipPosition.top,
                      left: tipPosition.left,
                      maxWidth: tipPosition.maxWidth,
                    }
                  : { top: 0, left: 0, visibility: 'hidden' }
              }
            >
              {hoveredTip.text}
            </div>,
            document.body
          )
        : null}
    </nav>
  )
}
