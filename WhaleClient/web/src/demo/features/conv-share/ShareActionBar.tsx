import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '../../components/base/Button.js'
import { Modal } from '../../components/base/Modal.js'
import { showToast } from '../../components/base/toastState.js'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import type { Session } from '../../services/chat/types.js'
import { copyText } from '../../utils/clipboard.js'
import {
  runCreateShareLink,
  runExportLongImage,
  runExportMarkdown,
  runExportStandaloneHtml,
  runExportWord,
  type ShareLinkFlowOutcome,
} from './actions.js'
import { IconChainLink15, IconCheckmark12, IconSpinner14 } from './icons.js'
import {
  cancelShareExport,
  exitShareMode,
  syncShareSession,
  toggleShareSelectAll,
  useConvShareStore,
} from './state.js'
import { groupMessagesIntoTurns } from './turns.js'
import styles from './ConvShare.module.css'

/**
 * 底部悬浮分享操作栏（严格对齐 DeepSeek 交互与视觉规范）：
 * - 左侧：品牌蓝复选框 + 全选 | 已选择 X 组对话
 * - 右侧：取消、保存为Word、保存为Markdown、保存长图、🔗 创建分享链接
 * - 支持 Esc 退出多选模式、0 组选中禁用导出按钮、长图生成进度与取消、以及单文件离线 HTML 兜底弹窗
 */
export const ShareActionBar = ({ session }: { session: Session }) => {
  const t = useTranslate()
  const selectedTurnIds = useConvShareStore((state) => state.selectedTurnIds)
  const busyAction = useConvShareStore((state) => state.busyAction)
  const progress = useConvShareStore((state) => state.progress)
  const [linkModal, setLinkModal] = useState<ShareLinkFlowOutcome | null>(null)
  const [modalCopied, setModalCopied] = useState(false)

  const title = session.title || t('untitledChat')
  const visibleMessages = getVisibleMessages(session)
  const turns = useMemo(() => groupMessagesIntoTurns(visibleMessages), [visibleMessages])
  const allTurnIds = useMemo(() => turns.map((turn) => turn.id), [turns])
  const selectedTurns = useMemo(
    () => turns.filter((turn) => selectedTurnIds.has(turn.id)),
    [turns, selectedTurnIds]
  )

  const selectedCount = selectedTurns.length
  const allSelected = turns.length > 0 && selectedCount === turns.length
  const isBusy = busyAction !== null
  const actionsDisabled = selectedCount === 0 || isBusy

  useEffect(() => {
    syncShareSession(session.id, allTurnIds)
  }, [session.id, allTurnIds])

  useEffect(() => {
    if (linkModal) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (useConvShareStore.getState().busyAction) {
        cancelShareExport()
      } else {
        exitShareMode()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [linkModal])

  const handleCancelClick = () => {
    if (isBusy) {
      cancelShareExport()
      return
    }
    exitShareMode()
  }

  const handleCreateLink = async () => {
    const outcome = await runCreateShareLink(title, selectedTurns)
    if (outcome) {
      setModalCopied(outcome.copied)
      setLinkModal(outcome)
    }
  }

  const imageBtnLabel =
    busyAction === 'image'
      ? progress > 0
        ? t('shareGeneratingProgress', { percent: progress })
        : t('shareGenerating')
      : t('shareSaveLongImage')

  return (
    <>
      <div className={styles.barOuter} role="region" aria-label={t('shareBarAriaLabel')}>
        <div className={styles.barInner}>
          <div className={styles.barLeft}>
            <button
              type="button"
              role="checkbox"
              aria-checked={allSelected}
              className={styles.selectAllBtn}
              disabled={turns.length === 0 || isBusy}
              onClick={() => toggleShareSelectAll(allTurnIds)}
            >
              <span className={clsx(styles.checkboxBox, allSelected && styles.checkboxChecked)}>
                {allSelected ? <IconCheckmark12 /> : null}
              </span>
              <span>{t('shareSelectAll')}</span>
            </button>
            <span className={styles.barDivider} aria-hidden="true" />
            <span className={styles.selectedCount} aria-live="polite">
              {t('shareSelectedTurnsCount', { count: selectedCount })}
            </span>
          </div>

          <div className={styles.barActions}>
            <button
              type="button"
              className={clsx(styles.pillBtn, styles.cancelBtn)}
              onClick={handleCancelClick}
            >
              {isBusy ? t('shareCancelExport') : t('cancel')}
            </button>

            <button
              type="button"
              className={clsx(styles.pillBtn, styles.primaryBtn)}
              disabled={actionsDisabled}
              onClick={() => void runExportWord(title, selectedTurns)}
            >
              {busyAction === 'word' ? (
                <span className={styles.spinner}>
                  <IconSpinner14 />
                </span>
              ) : null}
              <span>{busyAction === 'word' ? t('shareGenerating') : t('shareSaveWord')}</span>
            </button>

            <button
              type="button"
              className={clsx(styles.pillBtn, styles.primaryBtn)}
              disabled={actionsDisabled}
              onClick={() => void runExportMarkdown(title, selectedTurns)}
            >
              <span>{t('shareSaveMarkdown')}</span>
            </button>

            <button
              type="button"
              className={clsx(styles.pillBtn, styles.primaryBtn)}
              disabled={actionsDisabled}
              onClick={() => void runExportLongImage(title, selectedTurns)}
            >
              {busyAction === 'image' ? (
                <span className={styles.spinner}>
                  <IconSpinner14 />
                </span>
              ) : null}
              <span>{imageBtnLabel}</span>
            </button>

            <button
              type="button"
              className={clsx(styles.pillBtn, styles.primaryBtn)}
              disabled={actionsDisabled}
              onClick={() => void handleCreateLink()}
            >
              {busyAction === 'link' ? (
                <span className={styles.spinner}>
                  <IconSpinner14 />
                </span>
              ) : (
                <IconChainLink15 />
              )}
              <span>{t('shareCreateLink')}</span>
            </button>
          </div>
        </div>
      </div>

      {linkModal ? (
        <Modal
          title={t('shareLinkModalTitle')}
          closable
          className={styles.shareModal}
          onClose={() => setLinkModal(null)}
          footer={
            <div className={styles.shareModalFooter}>
              <Button
                size="m"
                variant="outlined"
                onClick={() =>
                  void runExportStandaloneHtml(title, selectedTurns, linkModal.bundle)
                }
              >
                {t('shareDownloadStandaloneHtml')}
              </Button>
              <div className={styles.shareModalFooterRight}>
                {linkModal.result.kind === 'url' ? (
                  <Button
                    size="m"
                    variant="outlined"
                    onClick={() => {
                      if (linkModal.result.kind === 'url') {
                        window.open(linkModal.result.url, '_blank', 'noreferrer')
                      }
                    }}
                  >
                    {t('shareOpenPreview')}
                  </Button>
                ) : null}
                <Button size="m" onClick={() => setLinkModal(null)}>
                  {t('close')}
                </Button>
              </div>
            </div>
          }
        >
          <div className={styles.shareModalBody}>
            {linkModal.result.kind === 'url' ? (
              <>
                <div className={styles.shareUrlRow}>
                  <input
                    type="text"
                    readOnly
                    className={styles.shareUrlInput}
                    value={linkModal.result.url}
                    aria-label={t('shareLinkModalTitle')}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <Button
                    size="m"
                    onClick={async () => {
                      if (linkModal.result.kind !== 'url') return
                      const ok = await copyText(linkModal.result.url)
                      if (ok) {
                        setModalCopied(true)
                        showToast({ key: 'shareLinkCopied' })
                      } else {
                        showToast({ key: 'copyFailed' })
                      }
                    }}
                  >
                    {modalCopied ? t('copied') : t('copy')}
                  </Button>
                </div>
                <p className={styles.shareNotice}>{t('shareHashLinkNotice')}</p>
                {linkModal.result.strippedImages ? (
                  <p className={clsx(styles.shareNotice, styles.shareWarn)}>
                    {t('shareHashImagesStrippedNotice')}
                  </p>
                ) : null}
              </>
            ) : (
              <p className={clsx(styles.shareNotice, styles.shareWarn)}>
                {t('shareHashTooLargeNotice')}
              </p>
            )}
          </div>
        </Modal>
      ) : null}
    </>
  )
}
