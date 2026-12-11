import clsx from 'clsx'
import { useEffect } from 'react'
import { useIsMobile } from '../../app/viewport.js'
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
            <div className={styles.inputContainer}>
              <ChatInput sessionId={session.id} />
              <div className={styles.caveat}>{t('contentCaveat')}</div>
            </div>
          )
        }
      />
    </div>
  )
}
