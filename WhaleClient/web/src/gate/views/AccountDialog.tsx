import { useEffect, useState } from 'react'

import {
  type AuthUser,
  changePassword,
  fetchSelf,
  loadAuth,
  readAvatar,
  saveAvatar,
  updateAuthUser,
  updateUsername,
  uploadAvatar,
} from '../api/auth.js'
import { useIsMobile, useMobileViewport } from '../../demo/app/viewport.js'
import { useTranslate } from '../../demo/i18n/index.js'
import { request } from '../api/http.js'
import { readSession, rememberUser } from '../session.js'
import { AvatarViewer } from './AvatarViewer.js'

/** 账号管理：头像、用户名、密码 */
export const AccountDialog = ({
  initialProfile,
  onUpdate,
  onClose,
}: {
  initialProfile: AuthUser | null
  onUpdate: (user: AuthUser) => void
  onClose: () => void
}) => {
  const frame = useMobileViewport(useIsMobile())
  const t = useTranslate()
  const [securityUrl, setSecurityUrl] = useState('')
  const [auth] = useState(loadAuth)
  const [profile, setProfile] = useState<AuthUser | null>(initialProfile)
  const [nameDraft, setNameDraft] = useState('')
  const [pwdCurrent, setPwdCurrent] = useState('')
  const [pwdNext, setPwdNext] = useState('')
  const [avatar, setAvatar] = useState<string | null>(() => readAvatar())
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [viewing, setViewing] = useState(false)

  const session = readSession()

  useEffect(() => {
    if (!auth) return
    let alive = true
    request<{ securityUrl?: string }>(auth.server, '/api/auth/authing/config')
      .then((config) => {
        if (alive && config.securityUrl?.startsWith('https://')) setSecurityUrl(config.securityUrl)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [auth])

  useEffect(() => {
    if (!auth || initialProfile) return
    let alive = true
    fetchSelf(auth)
      .then((value) => {
        if (!alive) return
        setProfile(value ?? null)
        // 以服务端为准：没设头像就清掉本地缓存，避免显示别的账号留下的头像
        const remote = (value as { avatar?: string } | null)?.avatar ?? ''
        saveAvatar(remote)
        setAvatar(readAvatar())
        window.dispatchEvent(new Event('whaleclient:avatar'))
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [auth, initialProfile])

  const saveName = async () => {
    if (!auth || !nameDraft.trim()) return
    setBusy('name')
    setError('')
    setMessage('')
    try {
      const updated = await updateUsername(auth, nameDraft.trim())
      const nextName = nameDraft.trim()
      rememberUser(nextName)
      updateAuthUser(updated)
      setProfile(updated)
      onUpdate(updated)
      window.dispatchEvent(new Event('whaleclient:user'))
      setMessage('用户名已更新')
      setNameDraft('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const savePwd = async () => {
    if (!auth || !pwdCurrent || !pwdNext) return
    setBusy('pwd')
    setError('')
    setMessage('')
    try {
      await changePassword(auth, pwdCurrent, pwdNext)
      setPwdCurrent('')
      setPwdNext('')
      setMessage('密码已更新，下次登录用新密码')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const pickAvatar = async (file?: File | null) => {
    if (!file || !auth) return
    setError('')
    setMessage('')
    try {
      const url = await uploadAvatar(auth, file)
      saveAvatar(url)
      setAvatar(readAvatar())
      window.dispatchEvent(new Event('whaleclient:avatar'))
      setMessage('头像已上传')
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const nextRename = profile?.username_next_change_at ? new Date(profile.username_next_change_at) : null
  const renameHint =
    nextRename && nextRename.getTime() > Date.now()
      ? t('whaleNext', { date: nextRename.toLocaleString() })
      : t('whaleRule')
  const displayName = profile?.username || session?.username || '-'

  return (
    <div ref={frame} className='acc-mask' onClick={onClose}>
      <div className='acc-dialog' onClick={(event) => event.stopPropagation()}>
        <div className='acc-head'>
          <span>账号管理</span>
          <button type='button' onClick={onClose} aria-label='关闭'>
            ×
          </button>
        </div>

        <div className='acc-avatar-row'>
          <span className='acc-avatar'>
            {avatar ? (
              <img src={avatar} alt='' onClick={() => setViewing(true)} />
            ) : (
              displayName.slice(0, 1).toUpperCase()
            )}
          </span>
          <label className='acc-upload'>
            更换头像
            <input type='file' accept='image/*' onChange={(event) => pickAvatar(event.target.files?.[0])} />
          </label>
        </div>

        <div className='acc-field'>
          <span>当前用户名</span>
          <strong>{displayName}</strong>
        </div>
        <div className='acc-field'>
          <span>{t('whaleEmail')}</span>
          <strong>{profile?.email || '—'}</strong>
        </div>
        <div className='acc-field'>
          <span>{t('whaleRename')}</span>
          <small>{renameHint}</small>
          <div className='acc-inline'>
            <input
              value={nameDraft}
              name='new-username'
              autoComplete='off'
              placeholder='输入新用户名'
              onChange={(event) => setNameDraft(event.target.value)}
            />
            <button
              type='button'
              aria-label={t('whaleRename')}
              disabled={busy === 'name' || !nameDraft.trim()}
              onClick={saveName}
            >
              保存
            </button>
          </div>
        </div>

        <div className='acc-field'>
          <span>修改密码</span>
          <div className='acc-inline'>
            <input
              type='password'
              value={pwdCurrent}
              autoComplete='new-password'
              placeholder='当前密码'
              onChange={(event) => setPwdCurrent(event.target.value)}
            />
            <input
              type='password'
              value={pwdNext}
              autoComplete='new-password'
              placeholder='新密码'
              onChange={(event) => setPwdNext(event.target.value)}
            />
            <button type='button' disabled={busy === 'pwd'} onClick={savePwd}>
              保存
            </button>
          </div>
        </div>

        {securityUrl && (
          <div className='acc-field'>
            <a href={securityUrl} target='_blank' rel='noopener noreferrer'>
              {t('authingLink')}
            </a>
          </div>
        )}
        {error ? <div className='acc-error'>{error}</div> : null}
        {message ? <div className='acc-ok'>{message}</div> : null}
      </div>
      {viewing && avatar ? <AvatarViewer src={avatar} onClose={() => setViewing(false)} /> : null}
    </div>
  )
}
