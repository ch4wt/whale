import clsx from 'clsx'
import { useIOSViewport, useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

/** 新对话：问候语 + 输入框。桌面端居中；移动端输入框吸底 */
export const Welcome = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const { isIOS, isKeyboardOpen } = useIOSViewport()
  const hideCaveat = isIOS && isKeyboardOpen
  return (
    <div className={styles.container}>
      {isMobile ? <MobileHeader /> : null}
      <div
        className={clsx(
          styles.welcome,
          isIOS && styles.iosWelcome,
          isIOS && isKeyboardOpen && styles.keyboardOpen
        )}
      >
        <div className={styles.greeting}>{t('welcomeMessageChat250808')}</div>
        <ChatInput sessionId={null} />
        {isMobile && !hideCaveat ? <div className={styles.caveat}>{t('contentCaveat')}</div> : null}
      </div>
    </div>
  )
}
