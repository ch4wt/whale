import { useEffect, useState } from 'react'
import { Button } from '../../demo/components/base/Button.js'
import { useTranslate } from '../../demo/i18n/index.js'
import {
  bindWeChat,
  fetchSelf,
  requestWithAuth,
  verifyAccountOperation,
  type AuthUser,
  type Captcha,
  type StoredAuth,
} from '../api/auth.js'
import { request } from '../api/http.js'

type BindingFlow = { flow_token: string; old_email_required: boolean }

// The two account panels share this native binding flow and their existing Button.
export const AccountBindings = (props: {
  auth: StoredAuth
  profile: AuthUser | null
  onUpdate: (user: AuthUser) => void
}) => {
  const t = useTranslate()
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [oldCode, setOldCode] = useState('')
  const [password, setPassword] = useState('')
  const [factorCode, setFactorCode] = useState('')
  const [captcha, setCaptcha] = useState<Captcha>()
  const [answer, setAnswer] = useState('')
  const [flow, setFlow] = useState<BindingFlow>()
  const [sms, setSms] = useState(false)
  const [busy, setBusy] = useState(false)
  const [remaining, setRemaining] = useState(0)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    request<{ sms_enabled: boolean }>(props.auth.server, '/api/auth/capabilities')
      .then((value) => {
        if (active) setSms(value.sms_enabled)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [props.auth.server])
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setRemaining(remaining - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])
  if (!props.profile) return <p role='status'>{t('whaleAuthLoading')}</p>
  const run = async (operation: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setMessage('')
    setError('')
    try {
      await operation()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const refreshCaptcha = async () => {
    setCaptcha(await request<Captcha>(props.auth.server, '/api/auth/captcha'))
    setAnswer('')
  }
  const verify = (scope: string, context: unknown) =>
    verifyAccountOperation(
      { ...props.auth, user: props.profile ?? props.auth.user },
      scope,
      context,
      password,
      factorCode
    )
  const refreshed = async () => {
    const user = await fetchSelf(props.auth)
    if (user) props.onUpdate(user)
    setPassword('')
    setCode('')
    setOldCode('')
    setFactorCode('')
    setMessage(t('bindingDone'))
  }
  const sendEmail = () =>
    run(async () => {
      const proof = props.profile?.initial_wechat_email_binding
        ? undefined
        : await verify('account.binding.bind', {
            provider: 'email',
            email: email.trim().toLowerCase(),
          })
      const result = await requestWithAuth<BindingFlow>(props.auth, '/api/auth/email-code', {
        method: 'POST',
        json: {
          email: email.trim(),
          scene: 'bind',
          captcha_id: captcha?.captcha_id,
          captcha_code: answer,
        },
        headers: proof ? { 'X-Security-Proof': proof } : undefined,
      })
      setFlow(result)
      setRemaining(60)
      setCaptcha(undefined)
      setAnswer('')
      setMessage(t('whaleSent'))
    })
  const unlink = (provider: string) =>
    run(async () => {
      const proof = await verify('account.binding.local_unbind', { provider })
      await requestWithAuth(props.auth, '/api/auth/bindings/' + provider, {
        method: 'DELETE',
        headers: { 'X-Security-Proof': proof },
      })
      setMessage(t('bindingRelogin'))
    })
  return (
    <section aria-label={t('bindingTitle')}>
      <h3>{t('bindingTitle')}</h3>
      <p>
        {t('whaleEmail')}: {props.profile?.email || t('bindingNone')}
      </p>
      <p>
        {t('whaleWeChat')}: {props.profile?.wechat_openid ? t('bindingBound') : t('bindingNone')}
      </p>
      {props.profile?.has_password && (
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
      <label className='field'>
        {t('whaleEmail')}
        <input
          type='email'
          value={email}
          onChange={(event) => {
            setEmail(event.target.value)
            setFlow(undefined)
          }}
        />
      </label>
      <Button variant='outlined' size='s' disabled={busy} onClick={() => void run(refreshCaptcha)}>
        {t('whaleRefresh')}
      </Button>
      {captcha && (
        <label className='field'>
          <img src={captcha.image} alt={t('whaleImage')} />
          {t('whaleImage')}
          <input maxLength={4} value={answer} onChange={(event) => setAnswer(event.target.value)} />
        </label>
      )}
      <Button size='s' disabled={busy || remaining > 0 || !captcha} onClick={sendEmail}>
        {remaining ? remaining + 's' : t('whaleSend')}
      </Button>
      {flow && (
        <>
          <label className='field'>
            {t('whaleCode')}
            <input autoComplete='one-time-code' value={code} onChange={(event) => setCode(event.target.value)} />
          </label>
          {flow.old_email_required && (
            <label className='field'>
              {t('bindingOldCode')}
              <input value={oldCode} onChange={(event) => setOldCode(event.target.value)} />
            </label>
          )}
          <Button
            size='s'
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await requestWithAuth(props.auth, '/api/oauth/email/bind', {
                  method: 'POST',
                  json: { flow_token: flow.flow_token, new_code: code, old_code: oldCode },
                })
                setFlow(undefined)
                await refreshed()
              })
            }
          >
            {t('bindingConfirm')}
          </Button>
        </>
      )}
      <Button
        size='s'
        variant='outlined'
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await bindWeChat(props.auth, await verify('account.binding.bind', { provider: 'wechat' }))
            setMessage(t('bindingRelogin'))
          })
        }
      >
        {t('bindingWeChat')}
      </Button>
      {props.profile?.email && (
        <Button size='s' variant='dangerOutlined' disabled={busy} onClick={() => void unlink('email')}>
          {t('bindingUnlinkEmail')}
        </Button>
      )}
      {props.profile?.wechat_openid && (
        <Button size='s' variant='dangerOutlined' disabled={busy} onClick={() => void unlink('wechat')}>
          {t('bindingUnlinkWeChat')}
        </Button>
      )}
      {sms && (
        <>
          <label className='field'>
            {t('bindingPhone')}
            <input type='tel' value={phone} onChange={(event) => setPhone(event.target.value)} />
          </label>
          <Button
            size='s'
            disabled={busy || remaining > 0 || !captcha}
            onClick={() =>
              void run(async () => {
                await requestWithAuth(props.auth, '/api/auth/sms-code', {
                  method: 'POST',
                  json: {
                    phone,
                    scene: 'bind',
                    captcha_id: captcha?.captcha_id,
                    captcha_code: answer,
                  },
                })
                setRemaining(60)
                setMessage(t('whaleSent'))
              })
            }
          >
            {t('whaleSend')}
          </Button>
          <label className='field'>
            {t('whaleCode')}
            <input value={code} onChange={(event) => setCode(event.target.value)} />
          </label>
          <Button
            size='s'
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const proof = await verify('account.binding.bind', { provider: 'phone' })
                await requestWithAuth(props.auth, '/api/auth/bind-phone', {
                  method: 'POST',
                  headers: { 'X-Security-Proof': proof },
                  json: { phone, sms_code: code },
                })
                setMessage(t('bindingRelogin'))
              })
            }
          >
            {t('bindingConfirm')}
          </Button>
          {props.profile?.phone && (
            <Button size='s' variant='dangerOutlined' disabled={busy} onClick={() => void unlink('phone')}>
              {t('bindingUnlinkPhone')}
            </Button>
          )}
        </>
      )}
      {error && (
        <p role='alert' className='acc-error'>
          {error}
        </p>
      )}
      {message && <p role='status'>{message}</p>}
    </section>
  )
}
