import { AccountBindings } from '../../../gate/views/AccountBindings.js'
import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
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
} from '../../../gate/api/auth.js'
import { readSession, rememberUser, signOut } from '../../../gate/session.js'
import { AvatarViewer } from '../../../gate/views/AvatarViewer.js'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import { closeSettings } from './settingsDialogState.js'
import styles from './Settings.module.css'

/**
 * 系统设置 -> 账号管理面板（参考 DeepSeek 设置页样式）：
 * 包含头像、用户名、修改密码与退出登录。
 */
export const AccountPanel = () => {
  const t = useTranslate()
  const [auth] = useState(loadAuth)
  const session = readSession()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [profile, setProfile] = useState<AuthUser | null>(null)
  const [avatar, setAvatar] = useState<string | null>(() => readAvatar())
  const [viewingAvatar, setViewingAvatar] = useState(false)

  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [editingPwd, setEditingPwd] = useState(false)
  const [pwdCurrent, setPwdCurrent] = useState('')
  const [pwdNext, setPwdNext] = useState('')

  const [busy, setBusy] = useState<'' | 'avatar' | 'name' | 'pwd'>('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!auth) return
    let alive = true
    fetchSelf(auth)
      .then((value) => {
        if (!alive) return
        setProfile(value ?? null)
        saveAvatar(value?.avatar ?? '')
        setAvatar(readAvatar())
        window.dispatchEvent(new Event('whaleclient:avatar'))
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [auth])

  const nextRename = profile?.username_next_change_at ? new Date(profile.username_next_change_at) : null
  const renameHint =
    nextRename && nextRename.getTime() > Date.now()
      ? t('whaleNext', { date: nextRename.toLocaleString() })
      : t('whaleRule')
  const displayName = profile?.username || auth?.user?.username || session?.username || '-'
  const canEditProfile = Boolean(auth && !auth.keyOnly)

  const onPickAvatar = async (file?: File | null) => {
    if (!file || !auth || auth.keyOnly) return
    setBusy('avatar')
    setError('')
    try {
      const url = await uploadAvatar(auth, file)
      saveAvatar(url)
      setAvatar(readAvatar())
      window.dispatchEvent(new Event('whaleclient:avatar'))
      showToast({ key: 'accountAvatarUploaded' })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const onSaveName = async () => {
    const nextName = nameDraft.trim()
    if (!auth || auth.keyOnly || !nextName) return
    setBusy('name')
    setError('')
    try {
      const updated = await updateUsername(auth, nextName)
      rememberUser(nextName)
      updateAuthUser(updated)
      setProfile(updated)
      window.dispatchEvent(new Event('whaleclient:user'))
      setNameDraft('')
      setEditingName(false)
      showToast({ key: 'accountUsernameUpdated' })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const onSavePwd = async () => {
    if (!auth || auth.keyOnly || !pwdCurrent || !pwdNext) return
    setBusy('pwd')
    setError('')
    try {
      await changePassword(auth, pwdCurrent, pwdNext)
      setPwdCurrent('')
      setPwdNext('')
      setEditingPwd(false)
      showToast({ key: 'accountPasswordUpdated' })
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  return (
    <>
      {auth?.keyOnly ? <div className={clsx(styles.cell, styles.description)}>{t('accountKeyOnlyNotice')}</div> : null}

      <div className={clsx(styles.cell, styles.row)}>
        <div className={styles.text}>
          <div className={styles.label}>{t('accountAvatarLabel')}</div>
        </div>
        <div className={styles.accountValueGroup}>
          <button
            type='button'
            className={styles.accountAvatarBtn}
            disabled={!avatar}
            aria-label={t('accountAvatarLabel')}
            onClick={() => avatar && setViewingAvatar(true)}
          >
            {avatar ? (
              <img className={styles.avatarPreview} src={avatar} alt='' />
            ) : (
              <span className={styles.accountAvatarFallback}>{displayName.slice(0, 1).toUpperCase()}</span>
            )}
          </button>
          {auth && !auth.keyOnly && <AccountBindings auth={auth} profile={profile} onUpdate={setProfile} />}
          {canEditProfile ? (
            <>
              <button
                type='button'
                className={styles.inlineLinkButton}
                disabled={busy === 'avatar'}
                onClick={() => fileInputRef.current?.click()}
              >
                {t('accountAvatarChange')}
              </button>
              <input
                ref={fileInputRef}
                type='file'
                accept='image/*'
                className={styles.fileInput}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  void onPickAvatar(file)
                }}
              />
            </>
          ) : null}
        </div>
      </div>

      <div className={styles.cell}>
        <div className={styles.row}>
          <div className={styles.text}>
            <div className={styles.label}>{t('accountUsernameLabel')}</div>
            <small>{profile?.email || '—'}</small>
          </div>
          {!editingName ? (
            <div className={styles.accountValueGroup}>
              <span className={styles.accountValueText}>{displayName}</span>
              {canEditProfile ? (
                <button
                  type='button'
                  className={styles.inlineLinkButton}
                  onClick={() => {
                    setNameDraft(displayName === '-' ? '' : displayName)
                    setError('')
                    setEditingName(true)
                  }}
                >
                  {t('whaleRename')}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {editingName && <small>{renameHint}</small>}
        {editingName ? (
          <div className={styles.accountExpandForm}>
            <input
              className={styles.accountInput}
              value={nameDraft}
              name='new-username'
              autoComplete='off'
              placeholder={t('accountUsernamePlaceholder')}
              onChange={(event) => setNameDraft(event.target.value)}
            />
            <Button variant='outlined' size='m' disabled={busy === 'name'} onClick={() => setEditingName(false)}>
              {t('accountCancel')}
            </Button>
            <Button
              variant='primary'
              size='m'
              disabled={busy === 'name' || !nameDraft.trim()}
              onClick={() => void onSaveName()}
            >
              {t('accountSave')}
            </Button>
          </div>
        ) : null}
      </div>

      {canEditProfile ? (
        <div className={styles.cell}>
          <div className={styles.row}>
            <div className={styles.text}>
              <div className={styles.label}>{t('accountPasswordLabel')}</div>
            </div>
            {!editingPwd ? (
              <Button
                variant='outlined'
                size='m'
                className={styles.cellButton}
                onClick={() => {
                  setError('')
                  setEditingPwd(true)
                }}
              >
                {t('accountPasswordChange')}
              </Button>
            ) : null}
          </div>
          {editingPwd ? (
            <div className={styles.accountExpandForm}>
              <input
                type='password'
                className={styles.accountInput}
                value={pwdCurrent}
                autoComplete='current-password'
                placeholder={t('accountPasswordCurrentPlaceholder')}
                onChange={(event) => setPwdCurrent(event.target.value)}
              />
              <input
                type='password'
                className={styles.accountInput}
                value={pwdNext}
                autoComplete='new-password'
                placeholder={t('accountPasswordNewPlaceholder')}
                onChange={(event) => setPwdNext(event.target.value)}
              />
              <Button
                variant='outlined'
                size='m'
                disabled={busy === 'pwd'}
                onClick={() => {
                  setPwdCurrent('')
                  setPwdNext('')
                  setEditingPwd(false)
                }}
              >
                {t('accountCancel')}
              </Button>
              <Button
                variant='primary'
                size='m'
                disabled={busy === 'pwd' || !pwdCurrent || !pwdNext}
                onClick={() => void onSavePwd()}
              >
                {t('accountSave')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={clsx(styles.cell, styles.row)}>
        <div className={styles.text}>
          <div className={styles.label}>{t('accountSignOutLabel')}</div>
        </div>
        <Button
          variant='dangerOutlined'
          size='m'
          className={styles.cellButton}
          onClick={() => {
            closeSettings()
            signOut()
          }}
        >
          {t('accountSignOutButton')}
        </Button>
      </div>

      {error ? <div className={styles.accountError}>{error}</div> : null}
      {viewingAvatar && avatar ? <AvatarViewer src={avatar} onClose={() => setViewingAvatar(false)} /> : null}
    </>
  )
}
