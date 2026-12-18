import { useEffect, useState } from 'react'
import { useMobileViewport, useIsMobile } from '../../demo/app/viewport.js'
import { Button } from '../../demo/components/base/Button.js'
import { useTranslate } from '../../demo/i18n/index.js'
import { requestWithAuth, verifyAccountOperation, type Captcha, type StoredAuth } from '../api/auth.js'
import { request } from '../api/http.js'
import { signOut } from '../session.js'

export function PhoneBinding(props: { auth: StoredAuth }) {
  const t = useTranslate()
  const frame = useMobileViewport(useIsMobile())
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [password, setPassword] = useState('')
  const [factorCode, setFactorCode] = useState('')
  const [captcha, setCaptcha] = useState<Captcha>()
  const [answer, setAnswer] = useState('')
  const [remaining, setRemaining] = useState(0)
  const [completed, setCompleted] = useState(false)
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setRemaining(remaining - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])
  const refreshCaptcha = async () => {
    setCaptcha(await request<Captcha>(props.auth.server, '/api/auth/captcha'))
    setAnswer('')
  }
  const submit = async (bind: boolean) => {
    if (busy) return
    setBusy(true)
    try {
      if (bind) {
        const proof = await verifyAccountOperation(
          props.auth,
          'account.binding.bind',
          { provider: 'phone' },
          password,
          factorCode
        )
        await requestWithAuth(props.auth, '/api/auth/bind-phone', {
          method: 'POST',
          headers: { 'X-Security-Proof': proof },
          json: { phone, sms_code: code },
        })
        setPassword('')
        setFactorCode('')
        setCode('')
        setCompleted(true)
        setNotice(t('bindingRelogin'))
      } else {
        await requestWithAuth(props.auth, '/api/auth/sms-code', {
          method: 'POST',
          json: { phone, scene: 'bind', captcha_id: captcha?.captcha_id, captcha_code: answer },
        })
        setRemaining(60)
        setCaptcha(undefined)
        setAnswer('')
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
        <Button
          variant='outlined'
          disabled={busy || completed}
          onClick={() => {
            void refreshCaptcha().catch((err) => setNotice((err as Error).message))
          }}
        >
          {t('whaleRefresh')}
        </Button>
        {captcha && (
          <label className='field'>
            <img src={captcha.image} alt={t('whaleImage')} />
            {t('whaleImage')}
            <input value={answer} maxLength={4} onChange={(event) => setAnswer(event.target.value)} />
          </label>
        )}
        {props.auth.user?.has_password && (
          <label className='field'>
            {t('bindingPassword')}
            <input
              type='password'
              autoComplete='current-password'
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
        )}
        <label className='field'>
          {t('bindingMFA')}
          <input
            autoComplete='one-time-code'
            value={factorCode}
            onChange={(event) => setFactorCode(event.target.value)}
          />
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
            <Button
              variant='outlined'
              size='m'
              disabled={busy || completed || !phone.trim() || !captcha || remaining > 0}
              onClick={() => submit(false)}
            >
              {remaining ? remaining + 's' : t('whaleSend')}
            </Button>
          </div>
        </div>
        <p role='status'>{notice}</p>
        <button className='primary' disabled={busy || completed || code.length !== 6}>
          {t('whaleBind')}
        </button>
        <button type='button' className='link-button' onClick={signOut}>
          {t('whaleExit')}
        </button>
      </form>
    </div>
  )
}
