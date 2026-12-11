import clsx from 'clsx'
import { IconButton } from '../../components/base/IconButton.js'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import type { Session } from '../../services/chat/types.js'
import { IconShareArrow16 } from './icons.js'
import { enterShareMode, exitShareMode, useConvShareStore } from './state.js'
import { groupMessagesIntoTurns } from './turns.js'
import styles from './ConvShare.module.css'

/**
 * 会话顶部右上角轻量「分享」触发按钮：
 * 点击进入对话组多选分享模式（默认全选）；若已在分享模式则点击退出。
 */
export const SessionShareTrigger = ({
  session,
  disabled = false,
  compact = false,
}: {
  session: Session
  disabled?: boolean
  compact?: boolean
}) => {
  const t = useTranslate()
  const active = useConvShareStore(
    (state) => state.active && state.sessionId === session.id
  )
  const visibleMessages = getVisibleMessages(session)
  const hasMessages = visibleMessages.length > 0
  const isDisabled = disabled || !hasMessages

  const handleClick = () => {
    if (isDisabled) return
    if (active) {
      exitShareMode()
      return
    }
    const turns = groupMessagesIntoTurns(visibleMessages)
    enterShareMode(
      session.id,
      turns.map((turn) => turn.id)
    )
  }

  if (compact) {
    return (
      <IconButton
        size="xl"
        tone="primary"
        icon={<IconShareArrow16 />}
        aria-label={t('sessionItemMenuShareOption')}
        aria-pressed={active}
        disabled={isDisabled}
        onClick={handleClick}
      />
    )
  }

  return (
    <button
      type="button"
      className={clsx(styles.headerShareBtn, active && styles.headerShareBtnActive)}
      aria-pressed={active}
      disabled={isDisabled}
      onClick={handleClick}
    >
      <IconShareArrow16 />
      <span>{t('sessionItemMenuShareOption')}</span>
    </button>
  )
}

/**
 * 单条 AI 回复底部操作栏中的轻量「分享」图标按钮（对齐附件截图 2）。
 */
export const MessageShareButton = ({
  session,
  disabled = false,
}: {
  session: Session | undefined
  disabled?: boolean
}) => {
  const t = useTranslate()
  const handleClick = () => {
    if (!session || disabled) return
    const turns = groupMessagesIntoTurns(getVisibleMessages(session))
    if (turns.length === 0) return
    enterShareMode(
      session.id,
      turns.map((turn) => turn.id)
    )
  }

  return (
    <IconButton
      icon={<IconShareArrow16 />}
      tooltip={t('sessionItemMenuShareOption')}
      tooltipPlacement="bottom"
      disabled={disabled || !session}
      onClick={handleClick}
    />
  )
}
