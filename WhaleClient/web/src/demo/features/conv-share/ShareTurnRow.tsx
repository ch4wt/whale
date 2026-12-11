import clsx from 'clsx'
import type { ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { IconCheckmark12 } from './icons.js'
import styles from './ConvShare.module.css'

/**
 * 分享多选模式下包裹 1 组对话（用户提问 + AI 回复，或孤立消息）的容器。
 * 左侧渲染品牌蓝圆角矩形复选框，支持点击切换选中状态。
 */
export const ShareTurnRow = ({
  turnIndex,
  selected,
  disabled,
  onToggle,
  children,
}: {
  turnIndex: number
  selected: boolean
  disabled: boolean
  onToggle: () => void
  children: ReactNode
}) => {
  const t = useTranslate()
  return (
    <div
      className={clsx(styles.turnRow, selected && styles.turnRowSelected)}
      data-share-turn-selected={selected ? 'true' : 'false'}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={t('shareSelectTurnLabel', { index: turnIndex + 1 })}
        disabled={disabled}
        className={styles.turnCheckboxBtn}
        onClick={onToggle}
      >
        <span className={clsx(styles.checkboxBox, selected && styles.checkboxChecked)}>
          {selected ? <IconCheckmark12 /> : null}
        </span>
      </button>
      <div className={styles.turnContent}>{children}</div>
    </div>
  )
}
