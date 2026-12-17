import { useState } from 'react'
import { useMobileViewport, useIsMobile } from '../../demo/app/viewport.js'
import { Button } from '../../demo/components/base/Button.js'
import { useTranslate } from '../../demo/i18n/index.js'
import { requestWithAuth, type AuthUser, type StoredAuth } from '../api/auth.js'
import { signOut } from '../session.js'

export function PhoneBinding(props: { auth: StoredAuth; onDone: (user: AuthUser) => void }) {
  const t = useTranslate()
  const frame = useMobileViewport(useIsMobile())
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const submit = async (bind: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      if (bind) {
        props.onDone(
          await requestWithAuth<AuthUser>(props.auth, '/api/auth/bind-phone', {
            method: 'POST',
            json: { phone, sms_code: code },
          })
        )
      } else {
        await requestWithAuth(props.auth, '/api/auth/sms-code', { method: 'POST', json: { phone } })
        setNotice(t('whaleSmsSent'))
      }
    } catch (err) {
      setNotice((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div ref={frame} className='login whale-auth'>
      <form
        role='dialog'
        aria-modal='true'
        aria-label={t('whaleBind')}
        className='login-card'
        onSubmit={(e) => {
          e.preventDefault()
          void submit(true)
        }}
      >
        <h2>{t('whaleBind')}</h2>
        <p>{t('whalePhoneHint')}</p>
        <label className='field'>
          {t('whalePhone')}
          <input type='tel' autoComplete='tel' required value={phone} onChange={(e) => setPhone(e.target.value)} />
        </label>
        <div className='field'>
          <label htmlFor='sms'>{t('whaleSMS')}</label>
          <div className='auth-row'>
            <input
              id='sms'
              required
              inputMode='numeric'
              maxLength={6}
              autoComplete='one-time-code'
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Button variant='outlined' size='m' disabled={busy || !phone.trim()} onClick={() => submit(false)}>
              {t('whaleSend')}
            </Button>
          </div>
        </div>
        <p role='status'>{notice}</p>
        <button className='primary' disabled={busy || code.length !== 6}>
          {t('whaleBind')}
        </button>
        <button type='button' className='link-button' onClick={signOut}>
          {t('whaleExit')}
        </button>
      </form>
    </div>
  )
}
