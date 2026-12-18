import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  wechatOAuth,
  smsLogin,
  type Captcha,
  fetchStatus,
  login,
  registerAccount,
  submitLoginCode,
  submitStepUpCode,
  wechatLogin,
  type LoginStep,
  type ServerStatus,
  type StepUpMethod,
  type StoredAuth,
} from '../api/auth.js'
import { useTranslate } from '../../demo/i18n/index.js'
import { useIsMobile, useMobileViewport } from '../../demo/app/viewport.js'
import { Button } from '../../demo/components/base/Button.js'
import { ApiError, normalizeServer, request } from '../api/http.js'
import { Turnstile } from './Turnstile.js'

const LAST_SERVER = 'whaleclient:server'
/** 默认服务器；用户改过就以本地保存的为准 */
const DEFAULT_SERVER = ''

type Mode = 'reset' | 'login' | 'register' | 'wechat' | 'sms'

/** 登录流程里还要再输一次验证码的那一步 */
type CodeStep = Exclude<LoginStep, { kind: 'done' }>

type Field = 'username' | 'password' | 'confirm' | 'email' | 'code'
type FieldError = { field: Field; message: string }
type Notice = { tone: 'info' | 'success'; text: string }

/** 创建长期令牌前的再次验证：2FA 要等验证器刷新，微信要在公众号重新获取 */
const STEP_UP_NOTICE: Record<StepUpMethod, string> = {
  '2fa': '为了授权此设备，请等验证器刷新后输入新的验证码',
  wechat: '为了授权此设备，请在公众号再回复一次「验证码」，输入新收到的验证码',
}

const STEP_UP_LABEL: Record<StepUpMethod, string> = {
  '2fa': '授权此设备：两步验证码',
  wechat: '授权此设备：微信验证码',
}

/** 能对应到某个输入框的后端错误（按 message_key），显示在该输入框下方 */
const FIELD_BY_KEY: Record<string, Field> = {
  'Username or password is incorrect, or user has been banned': 'password',
  'Username already exists or has been deleted': 'username',
  'Email address is already in use': 'email',
  'Verification code is incorrect or has expired': 'code',
  'Verification failed. Please try again.': 'code',
}

/** 本地校验失败，直接标在对应输入框下 */
class InputError extends Error {
  constructor(
    readonly field: Field,
    message: string
  ) {
    super(message)
  }
}

export const Login = ({ onDone }: { onDone: (auth: StoredAuth) => void }) => {
  const t = useTranslate()
  const [server] = useState(() => localStorage.getItem(LAST_SERVER) ?? DEFAULT_SERVER)
  const [mode, setMode] = useState<Mode>('login')
  const [status, setStatus] = useState<ServerStatus | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const frame = useMobileViewport(useIsMobile())
  const api = normalizeServer(server)
  const [visible, setVisible] = useState(false)
  const [agreed, setAgreed] = useState(false)
  const [invite, setInvite] = useState(() => {
    const params = new URLSearchParams(location.search)
    return params.get('aff') || params.get('invite') || ''
  })
  const [required, setRequired] = useState(false)
  const [captcha, setCaptcha] = useState<Captcha>()
  const [answer, setAnswer] = useState('')
  const [sending, setSending] = useState(false)
  const [remaining, setRemaining] = useState(0)
  const [legal, setLegal] = useState('')
  const [retry, setRetry] = useState(0)
  const [loadError, setLoadError] = useState<'whaleAuthMissing' | 'whaleAuthUnavailable'>()
  const pendingImage = useRef(false)
  const [qr, setQr] = useState('')
  const [email, setEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [step, setStep] = useState<CodeStep | null>(null)
  /** 与具体输入框无关的错误（网络、限流、权限等），显示在按钮上方 */
  const [error, setError] = useState('')
  const [fieldError, setFieldError] = useState<FieldError | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  const submittingRef = useRef(false)
  const [turnstileToken, setTurnstileToken] = useState('')
  /** 换 key 让验证框重新挂载，拿一个新 token */
  const [turnstileKey, setTurnstileKey] = useState(0)

  const smsFlow = mode === 'sms'
  const emailFlow = mode === 'register' || mode === 'reset' || smsFlow
  const showCaptcha = status?.captcha_enabled && ((emailFlow && !remaining) || (mode === 'login' && required))
  const proof = { captcha_id: captcha?.captcha_id ?? '', captcha_code: answer }
  const refreshImage = async () => {
    if (pendingImage.current) return
    pendingImage.current = true
    setAnswer('')
    setCaptcha(undefined)
    try {
      setCaptcha(await request<Captcha>(api, '/api/auth/captcha'))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      pendingImage.current = false
    }
  }
  useEffect(() => {
    if (showCaptcha && !captcha) void refreshImage()
  }, [showCaptcha])
  useEffect(() => {
    if (!remaining) return
    const timer = setTimeout(() => setRemaining(remaining - 1), 1000)
    return () => clearTimeout(timer)
  }, [remaining])
  const send = async () => {
    if (submittingRef.current || remaining) return
    clearMessages()
    if (smsFlow ? !/^\+?[0-9]{8,15}$/.test(phone.trim()) : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))
      return setError(t('whaleInvalid'))
    if (showCaptcha && (!captcha || answer.length !== 4)) return setError(t('whaleImageHint'))
    submittingRef.current = true
    setSending(true)
    try {
      await request(api, smsFlow ? '/api/auth/sms-code' : '/api/auth/email-code', {
        method: 'POST',
        json: smsFlow
          ? { phone: phone.trim(), scene: 'login', ...proof }
          : {
              email: email.trim(),
              scene: mode === 'reset' ? 'reset_password' : 'register',
              ...proof,
            },
      })
      setCaptcha(undefined)
      setAnswer('')
      setRemaining(60)
      setNotice({ tone: 'success', text: t('whaleSent') })
    } catch (err) {
      setError((err as Error).message)
      if (showCaptcha) void refreshImage()
    } finally {
      setSending(false)
      submittingRef.current = false
    }
  }
  const openLegal = async (path: string) => {
    try {
      const text = await request<unknown>(api, '/api/' + path)
      setLegal(typeof text === 'string' && text ? text : t('whaleEmpty'))
    } catch (err) {
      setError((err as Error).message)
    }
  }
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10000)
    fetchStatus(server, controller.signal)
      .then((value) => alive && setStatus(value))
      .catch((err: unknown) => {
        if (alive)
          setLoadError(err instanceof ApiError && err.status === 404 ? 'whaleAuthMissing' : 'whaleAuthUnavailable')
      })
      .finally(() => clearTimeout(timeout))
    return () => {
      alive = false
      clearTimeout(timeout)
      controller.abort()
    }
  }, [server, retry])

  const showPassword = Boolean(status)
  const canRegister = !!status?.email_register_enabled
  // 与主站一致：开关和 site key 都有才算开启。微信登录、两步验证接口不校验 Turnstile
  const turnstileSiteKey = status?.turnstile_check ? (status.turnstile_site_key ?? '') : ''
  const showTurnstile = Boolean(turnstileSiteKey) && !step && mode !== 'wechat' && mode !== 'reset' && !smsFlow

  const resetTurnstile = () => {
    setTurnstileToken('')
    setTurnstileKey((key) => key + 1)
  }

  /** 登录结果要么结束，要么进入下一个验证码步骤 */
  const advance = (next: LoginStep) => {
    if (next.kind === 'done') {
      onDone(next.auth)
      return
    }
    setStep(next)
    setCode('')
    if (next.kind === 'stepUpCode') {
      const text = STEP_UP_NOTICE[next.method]
      setNotice({ tone: 'info', text })
    } else {
      setNotice(null)
    }
    setBusy(false)
  }

  const clearMessages = () => {
    setError('')
    setFieldError(null)
    setNotice(null)
  }

  /** 用户改了哪个输入框，就清掉那个输入框下的错误 */
  const clearFieldError = (field: Field) => setFieldError((current) => (current?.field === field ? null : current))

  const switchMode = (next: Mode) => {
    if (next === mode || busy || sending) return
    setMode(next)
    setPassword('')
    setVisible(false)
    setAnswer('')
    clearMessages()
    setCode('')
    if (turnstileSiteKey) resetTurnstile()
  }

  const submit = async () => {
    if (!status || submittingRef.current) return
    submittingRef.current = true
    setBusy(true)
    clearMessages()
    try {
      localStorage.setItem(LAST_SERVER, server.trim())

      if (step?.kind === 'loginCode') {
        const next = await submitLoginCode(server, step.flowToken, code.trim(), step.authMode)
        advance(next)
        return
      }
      if (step?.kind === 'stepUpCode') {
        onDone(await submitStepUpCode(step.pending, step.method, code.trim()))
        return
      }

      if (mode === 'sms') {
        if (!status.sms_enabled) throw new Error(t('whaleAuthUnavailable'))
        advance(await smsLogin(api, phone.trim(), code.trim(), agreed))
        return
      }
      if (mode === 'wechat') {
        if (!code.trim()) throw new InputError('code', '请输入微信验证码')
        const next = await wechatLogin(server, code.trim())
        advance(next)
        return
      }

      if (mode === 'register' && !agreed) throw new Error(t('whaleMustAgree'))
      if (!password || (mode === 'login' && !username.trim())) throw new Error(t('whaleRequired'))
      if (emailFlow) {
        if (!email.trim()) throw new Error(t('whaleInvalid'))
        if (!/^\d{6}$/.test(code)) throw new Error(t('whaleCodeHint'))
        if (Array.from(password).length < 8 || Array.from(password).length > 128)
          throw new Error(t('whalePasswordRule'))
      }
      if (mode === 'reset') {
        await request(api, '/api/auth/reset-password', {
          method: 'POST',
          json: { email: email.trim(), email_code: code, new_password: password },
        })
        setUsername(email.trim())
        setMode('login')
        setCode('')
        setPassword('')
        setVisible(false)
        setNotice({ tone: 'success', text: t('whaleDone') })
        return
      }
      const turnstile = turnstileSiteKey ? turnstileToken : undefined
      if (turnstileSiteKey && !turnstile) throw new Error('请先完成人机验证')
      if (turnstile) resetTurnstile()
      if (mode === 'login' && showCaptcha && (!captcha || answer.length !== 4)) throw new Error(t('whaleImageHint'))
      const next =
        mode === 'register'
          ? await registerAccount(
              api,
              {
                email: email.trim(),
                email_code: code,
                password,
                invite_code: invite.trim(),
                agreed_terms: agreed,
              },
              turnstile
            )
          : await login(api, username.trim(), password, turnstile, showCaptcha ? proof : undefined)
      setPassword('')
      advance(next)
    } catch (e) {
      if (e instanceof ApiError && e.key === 'CAPTCHA_REQUIRED') {
        setRequired(true)
        if (showCaptcha || captcha) void refreshImage()
      }
      const field = e instanceof InputError ? e.field : e instanceof ApiError && e.key ? FIELD_BY_KEY[e.key] : undefined
      let message = (e as Error).message
      const weChatCode = (mode === 'wechat' && !step) || (step?.kind === 'stepUpCode' && step.method === 'wechat')
      if (field === 'code' && weChatCode && e instanceof ApiError) {
        message = '验证码错误或已过期，请在公众号重新回复「验证码」获取新的验证码'
      }
      if (field) setFieldError({ field, message })
      else setError(message)
    } finally {
      submittingRef.current = false
      setBusy(false)
    }
  }

  const title = {
    login: t('whaleLogin'),
    register: t('whaleSubmit'),
    reset: t('whaleReset'),
    wechat: t('whaleWeChat'),
    sms: t('smsLogin'),
  }[mode]
  const imageField = showCaptcha && (
    <div className='field'>
      <label htmlFor='image-answer'>{t('whaleImage')}</label>
      <div className='auth-row'>
        <input
          id='image-answer'
          autoCapitalize='off'
          autoComplete='off'
          maxLength={4}
          placeholder={t('whaleImageHint')}
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
        />
        <button
          type='button'
          disabled={sending || busy}
          className='captcha-img'
          aria-label={t('whaleRefresh')}
          onClick={refreshImage}
        >
          {captcha ? <img alt={t('whaleImage')} src={captcha.image} /> : t('whaleRefresh')}
        </button>
      </div>
    </div>
  )
  return (
    <div ref={frame} className='login whale-auth'>
      <form
        className='login-card'
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className='brand'>
          <img className='brand-logo' src='brand-avatar.png' alt='' />
          <div className='brand-name'>小虎鲸</div>
        </div>
        {!status && !loadError && <Alert tone='info'>{t('whaleAuthLoading')}</Alert>}
        {loadError && (
          <>
            <Alert tone='error'>{t(loadError)}</Alert>
            <Button
              block
              onClick={() => {
                setLoadError(undefined)
                setRetry(retry + 1)
              }}
            >
              {t('whaleRetry')}
            </Button>
          </>
        )}
        {!step &&
          showPassword &&
          (mode === 'reset' || mode === 'wechat' || smsFlow ? (
            <button className='link-button' type='button' onClick={() => switchMode('login')}>
              ← {t('whaleBack')}
            </button>
          ) : (
            <div className='tabs'>
              <button
                type='button'
                aria-pressed={mode === 'login'}
                className={mode === 'login' ? 'tab active' : 'tab'}
                onClick={() => switchMode('login')}
              >
                {t('whaleLogin')}
              </button>
              {canRegister && (
                <button
                  type='button'
                  aria-pressed={mode === 'register'}
                  className={mode === 'register' ? 'tab active' : 'tab'}
                  onClick={() => switchMode('register')}
                >
                  {t('whaleSignup')}
                </button>
              )}
            </div>
          ))}

        {(showPassword || step) &&
          (step ? (
            <label className='field'>
              <span>{step.kind === 'stepUpCode' ? STEP_UP_LABEL[step.method] : '两步验证码'}</span>
              <input
                value={code}
                inputMode='numeric'
                autoComplete='one-time-code'
                aria-invalid={fieldError?.field === 'code'}
                onChange={(e) => {
                  setCode(e.target.value)
                  clearFieldError('code')
                }}
              />
              <FieldHint error={fieldError} field='code' />
            </label>
          ) : mode === 'wechat' ? (
            <>
              {qr ? <img className='wechat-qr' src={qr} alt='微信公众号二维码' /> : null}
              <p className='wechat-hint'>扫描二维码关注公众号，回复“验证码”以接收验证码。</p>
              <label className='field'>
                <span>微信验证码</span>
                <input
                  value={code}
                  aria-invalid={fieldError?.field === 'code'}
                  onChange={(e) => {
                    setCode(e.target.value)
                    clearFieldError('code')
                  }}
                />
                <FieldHint error={fieldError} field='code' />
              </label>
            </>
          ) : (
            <>
              {emailFlow ? (
                <>
                  <label className='field'>
                    <span>{smsFlow ? t('bindingPhone') : t('whaleEmail')}</span>
                    <input
                      autoComplete={smsFlow ? 'tel' : 'email'}
                      inputMode={smsFlow ? 'tel' : 'email'}
                      autoCapitalize='off'
                      placeholder={smsFlow ? t('bindingPhone') : t('whaleEmailHint')}
                      value={smsFlow ? phone : email}
                      onChange={(e) => {
                        if (smsFlow) setPhone(e.target.value)
                        else setEmail(e.target.value)
                        clearFieldError('email')
                      }}
                    />
                    <FieldHint field='email' error={fieldError} />
                  </label>
                  {imageField}
                  <div className='field'>
                    <label htmlFor='mail-code'>{t('whaleCode')}</label>
                    <div className='auth-row'>
                      <input
                        id='mail-code'
                        autoComplete='one-time-code'
                        inputMode='numeric'
                        maxLength={6}
                        placeholder={t('whaleCodeHint')}
                        value={code}
                        onChange={(e) => {
                          setCode(e.target.value)
                          clearFieldError('code')
                        }}
                      />
                      <Button variant='outlined' size='m' disabled={!!remaining || sending || busy} onClick={send}>
                        {remaining ? remaining + 's' : t('whaleSend')}
                      </Button>
                    </div>
                    <FieldHint field='code' error={fieldError} />
                  </div>
                </>
              ) : (
                <label className='field'>
                  <span>{t('whaleAccount')}</span>
                  <input
                    autoComplete='username'
                    autoCapitalize='off'
                    spellCheck={false}
                    placeholder={t('whaleAccountHint')}
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value)
                      clearFieldError('password')
                    }}
                  />
                </label>
              )}
              {!smsFlow && (
                <div className='field'>
                  <label htmlFor='auth-password'>{mode === 'reset' ? t('whaleNew') : t('whalePassword')}</label>
                  <div className='auth-row password-row'>
                    <input
                      id='auth-password'
                      type={visible ? 'text' : 'password'}
                      autoComplete={emailFlow ? 'new-password' : 'current-password'}
                      placeholder={emailFlow ? t('whalePasswordRule') : t('whalePasswordHint')}
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value)
                        clearFieldError('password')
                      }}
                    />
                    <button
                      type='button'
                      aria-label={visible ? t('whaleHide') : t('whaleShow')}
                      aria-pressed={visible}
                      onClick={() => setVisible(!visible)}
                    >
                      <svg
                        width='20'
                        height='20'
                        viewBox='0 0 24 24'
                        stroke='currentColor'
                        fill='none'
                        strokeWidth='1.7'
                        aria-hidden
                      >
                        <path d='M2 12Q12 -3 22 12Q12 27 2 12Z' />
                        <circle cx='12' cy='12' r='3' />
                        {visible && <path d='M3 3L21 21' />}
                      </svg>
                    </button>
                  </div>
                  <FieldHint field='password' error={fieldError} />
                </div>
              )}
              {mode === 'login' && (
                <>
                  {imageField}
                  <button type='button' className='forgot' onClick={() => switchMode('reset')}>
                    {t('whaleRecover')}
                  </button>
                </>
              )}
              {mode === 'register' && (
                <>
                  <label className='field'>
                    <span>{t('whaleInvite')}</span>
                    <input
                      autoComplete='off'
                      placeholder={t('whaleInviteHint')}
                      value={invite}
                      onChange={(e) => setInvite(e.target.value)}
                    />
                  </label>
                  <div className='auth-terms'>
                    <label>
                      <input type='checkbox' checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                      {t('whaleAgree')}
                    </label>
                    <button type='button' onClick={() => openLegal('user-agreement')}>
                      {t('whaleTerms')}
                    </button>
                    {t('whaleAnd')}
                    <button type='button' onClick={() => openLegal('privacy-policy')}>
                      {t('whalePrivacy')}
                    </button>
                  </div>
                  {legal && (
                    <dialog
                      ref={(node) => {
                        if (node && !node.open) node.showModal()
                      }}
                      onCancel={() => setLegal('')}
                    >
                      <p>{legal}</p>
                      <Button onClick={() => setLegal('')}>{t('whaleClose')}</Button>
                    </dialog>
                  )}
                </>
              )}
            </>
          ))}

        {smsFlow && (
          <div className='auth-terms'>
            <label>
              <input type='checkbox' checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
              {t('whaleAgree')}
            </label>
            <button type='button' onClick={() => openLegal('user-agreement')}>
              {t('whaleTerms')}
            </button>
            <button type='button' onClick={() => openLegal('privacy-policy')}>
              {t('whalePrivacy')}
            </button>
            {legal && <p>{legal}</p>}
          </div>
        )}
        {showPassword && showTurnstile ? (
          <Turnstile
            key={turnstileKey}
            siteKey={turnstileSiteKey}
            onVerify={setTurnstileToken}
            onExpire={() => setTurnstileToken('')}
            onError={setError}
          />
        ) : null}

        {error ? <Alert tone='error'>{error}</Alert> : null}
        {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

        {(step || showPassword) && (
          <button
            type='submit'
            className='primary'
            disabled={busy || !status || sending || (!step && mode === 'register' && !canRegister)}
          >
            {busy ? t('whaleBusy') : step ? t('whaleVerify') : title}
          </button>
        )}
        {step ? (
          <button
            className='link-button'
            disabled={busy}
            onClick={() => {
              setStep(null)
              setCode('')
              clearMessages()
              if (turnstileSiteKey) resetTurnstile()
            }}
          >
            返回
          </button>
        ) : null}
        {!step && status?.sms_enabled && !smsFlow && (
          <Button variant='outlined' disabled={busy || sending} onClick={() => switchMode('sms')}>
            {t('smsLogin')}
          </Button>
        )}
        {!step && status && mode !== 'reset' && mode !== 'wechat' && status.wechat_mode !== 'disabled' && (
          <>
            <div className='auth-divider'>{t('whaleOther')}</div>
            <button
              type='button'
              className='wechat-signin'
              disabled={busy || sending}
              onClick={async () => {
                if (submittingRef.current) return
                clearMessages()
                if (status.wechat_mode === 'coming_soon') {
                  setNotice({ tone: 'info', text: t('whaleSoon') })
                  return
                }
                submittingRef.current = true
                setBusy(true)
                try {
                  if (status.wechat_provider === 'official_account') {
                    const result = await request<{ qr_code: string }>(api, '/api/auth/wechat/url')
                    setQr(result.qr_code)
                    setMode('wechat')
                    setCode('')
                  } else advance(await wechatOAuth(api, status.wechat_provider === 'direct'))
                } catch (err) {
                  setError((err as Error).message)
                } finally {
                  setBusy(false)
                  submittingRef.current = false
                }
              }}
            >
              <svg viewBox='0 0 32 28' width='28' height='25' fill='#07c160' aria-hidden>
                <path d='M4 16C-4 7 7 -2 16 2Q21 4 22 9C14 7 7 13 10 20L7 19 3 21Z' />
                <path d='M16 24C6 19 13 8 23 10Q36 13 29 23L30 27 26 25Q21 27 16 24' />
                <g fill='white'>
                  <circle cx='8' cy='8' r='1.6' />
                  <circle cx='15' cy='8' r='1.6' />
                  <circle cx='18' cy='16' r='1.4' />
                  <circle cx='25' cy='16' r='1.4' />
                </g>
              </svg>
              {t('whaleWeChat')}
            </button>
          </>
        )}
      </form>
    </div>
  )
}

const AlertIcon = ({ tone }: { tone: 'error' | 'info' | 'success' }) => (
  <svg className='alert-icon' width='16' height='16' viewBox='0 0 16 16' fill='none' aria-hidden>
    <circle cx='8' cy='8' r='6.5' stroke='currentColor' strokeWidth='1.3' />
    {tone === 'success' ? (
      <path
        d='m5.2 8.2 1.9 1.9 3.7-3.9'
        stroke='currentColor'
        strokeWidth='1.3'
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    ) : tone === 'info' ? (
      <path d='M8 7.2v3.6M8 5.2v.1' stroke='currentColor' strokeWidth='1.4' strokeLinecap='round' />
    ) : (
      <path d='M8 4.8v3.6M8 10.8v.1' stroke='currentColor' strokeWidth='1.4' strokeLinecap='round' />
    )}
  </svg>
)

/** 通用提示框：错误、提示、成功三种色调 */
const Alert = ({ tone, children }: { tone: 'error' | 'info' | 'success'; children: ReactNode }) => (
  <div className={`alert alert-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
    <AlertIcon tone={tone} />
    <span>{children}</span>
  </div>
)

/** 输入框下方的错误；只有错误属于这个输入框时才显示 */
const FieldHint = ({ error, field }: { error: FieldError | null; field: Field }) =>
  error?.field === field ? (
    <div className='field-error' role='alert'>
      <AlertIcon tone='error' />
      <span>{error.message}</span>
    </div>
  ) : null
