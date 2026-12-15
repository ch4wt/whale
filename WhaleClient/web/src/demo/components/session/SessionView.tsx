import clsx from 'clsx'
import { useEffect } from 'react'
import { useIOSViewport, useIsMobile } from '../../app/viewport.js'
import {
  exitShareMode,
  SessionShareTrigger,
  ShareActionBar,
  useConvShareStore,
} from '../../features/conv-share/index.js'
import { useTranslate } from '../../i18n/index.js'
import type { Session } from '../../services/chat/types.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList } from '../messages/MessageList.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = ({
  session,
  streaming,
  siderCollapsed,
}: {
  session: Session
  streaming: boolean
  siderCollapsed: boolean
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const { isIOS, isKeyboardOpen } = useIOSViewport()
  const hideCaveat = isIOS && isKeyboardOpen
  const shareActive = useConvShareStore(
    (state) => state.active && state.sessionId === session.id
  )
  const title = session.title || t('untitledChat')

  useEffect(() => () => exitShareMode(), [session.id])

  return (
    <div className={styles.view}>
      {isMobile ? (
        <MobileHeader
          title={title}
          rightSlot={<SessionShareTrigger session={session} disabled={streaming} compact />}
        />
      ) : (
        <div className={styles.header}>
          <div className={clsx(styles.title, siderCollapsed && styles.withCollapsedSider)}>
            {title}
          </div>
          <SessionShareTrigger session={session} disabled={streaming} />
        </div>
      )}
      <MessageList
        session={session}
        streaming={streaming}
        footer={
          shareActive ? (
            <ShareActionBar session={session} />
          ) : (
            <div
              className={clsx(
                styles.inputContainer,
                isIOS && styles.iosInputContainer,
                isIOS && isKeyboardOpen && styles.keyboardOpen
              )}
            >
              <ChatInput sessionId={session.id} />
              {!hideCaveat ? <div className={styles.caveat}>{t('contentCaveat')}</div> : null}
            </div>
          )
        }
      />
    </div>
  )
}
