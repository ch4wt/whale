import clsx from 'clsx'
import { memo, useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss } from '../../components/base/anchored.js'
import { Tooltip } from '../../components/base/Tooltip.js'
import { useTranslate } from '../../i18n/index.js'
import {
  computeRingStrokeOffset,
  formatTokenCount,
  formatUsagePercent,
} from '../../utils/tokenCounter.js'
import { useContextTokens } from './useContextTokens.js'
import styles from './ContextTokenIndicator.module.css'

const RING_SIZE = 18
const RING_CENTER = RING_SIZE / 2
const RING_STROKE_WIDTH = 2.5
const RING_RADIUS = 6.75
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

const computeSegmentPercent = (value: number, denominator: number): number => {
  if (value <= 0 || denominator <= 0) {
    return 0
  }
  return Math.min(100, (value / denominator) * 100)
}

/**
 * 上下文长度（Token）圆形进度环入口 + 点击详情 Popover。
 * 零侵入挂载在输入框底部右侧工具栏，支持暗/亮色主题、分段进度条与 80%/100% 预警提示。
 */
export const ContextTokenIndicator = memo(function ContextTokenIndicator({
  sessionId,
}: {
  sessionId: string | null
}) {
  const t = useTranslate()
  const breakdown = useContextTokens(sessionId)
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  // 切换会话时自动收起旧浮层，确保视觉与新会话同步
  useEffect(() => {
    setOpen(false)
  }, [sessionId])

  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open,
    {
      side: 'top',
      align: 'end',
      offset: 10,
      measureKey: `${sessionId ?? 'new'}:${breakdown.warningLevel}:${breakdown.totalUsed}`,
    }
  )
  useDismiss(open, [anchorRef, floatingRef], close)

  const percentText = formatUsagePercent(breakdown.totalUsed, breakdown.limit)
  const usedText = formatTokenCount(breakdown.totalUsed)
  const limitText = formatTokenCount(breakdown.limit)
  const strokeOffset = computeRingStrokeOffset(breakdown.usageRatio, RING_CIRCUMFERENCE)
  const barDenominator = Math.max(breakdown.limit, breakdown.totalUsed)

  const conversationWidth = computeSegmentPercent(breakdown.conversation, barDenominator)
  const currentInputWidth = computeSegmentPercent(breakdown.currentInput, barDenominator)
  const instructionsWidth = computeSegmentPercent(breakdown.instructionsAndTools, barDenominator)

  const ariaLabel = t('contextWindowAriaLabel', {
    percent: percentText,
    used: usedText,
    limit: limitText,
  })
  const tooltipText = t('contextWindowTooltip', {
    percent: percentText,
    used: usedText,
    limit: limitText,
  })

  const button = (
    <button
      type="button"
      className={clsx(styles.trigger, open && styles.triggerActive)}
      aria-label={ariaLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
    >
      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
        fill="none"
        className={styles.ring}
        aria-hidden="true"
      >
        <circle
          className={styles.track}
          cx={RING_CENTER}
          cy={RING_CENTER}
          r={RING_RADIUS}
          strokeWidth={RING_STROKE_WIDTH}
        />
        {strokeOffset !== null ? (
          <circle
            className={clsx(
              styles.progress,
              breakdown.status === 'warning' && styles.progressWarning,
              breakdown.status === 'danger' && styles.progressDanger
            )}
            cx={RING_CENTER}
            cy={RING_CENTER}
            r={RING_RADIUS}
            strokeWidth={RING_STROKE_WIDTH}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeOffset}
            transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
          />
        ) : null}
      </svg>
    </button>
  )

  return (
    <>
      <span ref={anchorRef} className={styles.anchor}>
        {open ? button : <Tooltip content={tooltipText}>{button}</Tooltip>}
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.popover}
              style={position ? { top: position.top, left: position.left } : { visibility: 'hidden' }}
              role="dialog"
              aria-label={t('contextWindowTitle')}
            >
              <div className={styles.header}>
                <span className={styles.title}>{t('contextWindowTitle')}</span>
              </div>

              <div className={styles.overview}>
                <span
                  className={clsx(
                    styles.percent,
                    breakdown.status === 'warning' && styles.percentWarning,
                    breakdown.status === 'danger' && styles.percentDanger
                  )}
                >
                  {t('contextWindowPercentUsed', { percent: percentText })}
                </span>
                <span className={styles.summary}>
                  {t('contextWindowTokensSummary', { used: usedText, limit: limitText })}
                </span>
              </div>

              <div className={styles.barTrack} aria-hidden="true">
                {conversationWidth > 0 ? (
                  <span
                    className={clsx(styles.barSegment, styles.segmentConversation)}
                    style={{ width: `${conversationWidth}%` }}
                  />
                ) : null}
                {currentInputWidth > 0 ? (
                  <span
                    className={clsx(styles.barSegment, styles.segmentCurrentInput)}
                    style={{ width: `${currentInputWidth}%` }}
                  />
                ) : null}
                {instructionsWidth > 0 ? (
                  <span
                    className={clsx(styles.barSegment, styles.segmentInstructions)}
                    style={{ width: `${instructionsWidth}%` }}
                  />
                ) : null}
              </div>

              <ul className={styles.list}>
                <li className={styles.row}>
                  <span className={styles.rowLabel}>
                    <span className={clsx(styles.dot, styles.dotConversation)} aria-hidden="true" />
                    <span>{t('contextWindowConversation')}</span>
                  </span>
                  <span className={styles.rowValue}>{formatTokenCount(breakdown.conversation)}</span>
                </li>
                <li className={styles.row}>
                  <span className={styles.rowLabel}>
                    <span className={clsx(styles.dot, styles.dotCurrentInput)} aria-hidden="true" />
                    <span>{t('contextWindowCurrentInput')}</span>
                  </span>
                  <span className={styles.rowValue}>{formatTokenCount(breakdown.currentInput)}</span>
                </li>
                <li className={styles.row}>
                  <span className={styles.rowLabel}>
                    <span className={clsx(styles.dot, styles.dotInstructions)} aria-hidden="true" />
                    <span>{t('contextWindowInstructionsAndTools')}</span>
                  </span>
                  <span className={styles.rowValue}>
                    {formatTokenCount(breakdown.instructionsAndTools)}
                  </span>
                </li>
                <li className={styles.row}>
                  <span className={styles.rowLabel}>
                    <span className={clsx(styles.dot, styles.dotFree)} aria-hidden="true" />
                    <span>{t('contextWindowFree')}</span>
                  </span>
                  <span className={styles.rowValue}>{formatTokenCount(breakdown.free)}</span>
                </li>
              </ul>

              {breakdown.warningLevel === 'near_limit' ? (
                <div className={clsx(styles.notice, styles.noticeWarning)} role="status">
                  {t('contextWindowNearLimitNotice')}
                </div>
              ) : null}
              {breakdown.warningLevel === 'exceeded' ? (
                <div className={clsx(styles.notice, styles.noticeExceeded)} role="alert">
                  {t('contextWindowExceededNotice')}
                </div>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </>
  )
})
