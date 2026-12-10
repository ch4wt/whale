import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconCloseOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconEllipsisOutline16,
  IconPanelLeftOutline16,
  IconPinOutline16,
  IconSearchOutline16,
  IconSettingsOutline16,
  IconTrashOutline16,
  IconUploadOutline14,
  NewChatIcon,
} from '../base/icons.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { brand } from '../../app/brand.js'
import { readSession, signOut } from '../../../gate/session.js'
import { PINS_CHANGE_EVENT, readPinned, setPinned } from '../../../gate/pins.js'
import { getReplyText } from '../../services/chat/reply.js'
import { groupSessions } from '../../services/chat/sessionGroups.js'
import { newChat, removeSession, selectSession, useChatStore } from '../../services/chat/store.js'
import type { Message, SessionSummary } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { closeMobileSider, useMobileSider } from './mobileSiderState.js'
import { SessionItem } from './SessionItem.js'
import { fetchSelf, loadAuth, readAvatar, saveAvatar } from '../../../gate/api/auth.js'
import { createPortal } from 'react-dom'

import { DownloadPopover } from '../../../gate/views/DownloadPopover.js'
import { AppDialog } from '../../../gate/views/AppDialog.js'
import { AccountDialog } from '../../../gate/views/AccountDialog.js'
import { SearchDialog } from './SearchDialog.js'
import styles from './Sider.module.css'

const SelectIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
    <circle cx="4" cy="5.5" r="1.8" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M7.2 5.5h5.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    <circle cx="4" cy="10.5" r="1.8" stroke="currentColor" strokeWidth="1.2" fill="none" />
    <path d="M7.2 10.5h5.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
  </svg>
)

const getMessageText = (message: Message): string =>
  message.role === 'user' ? message.content : getReplyText(message)

/** 搜索命中片段：取第一条包含关键词的消息 */
const snippet = (id: string, keyword: string): string => {
  const detail = useChatStore.getState().sessionCache[id]
  if (!detail) return ''
  const key = keyword.trim().toLowerCase()
  const hit = detail.messages.find((message) => getMessageText(message).toLowerCase().includes(key))
  if (!hit) return ''
  const text = getMessageText(hit)
  const index = text.toLowerCase().indexOf(key)
  const start = Math.max(0, index - 14)
  return `${start > 0 ? '…' : ''}${text.slice(start, index + 26)}…`
}

/** 展开的侧边栏：名称与收起按钮、开启新对话、按时间分组的会话列表、底部设置；移动端放在抽屉里，收起按钮关闭抽屉 */
export const Sider = ({ mobile = false }: { mobile?: boolean }) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  const [now, setNow] = useState(Date.now)
  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    const sync = () => setAvatar(readAvatar())
    const syncUser = () => setUserName(readSession()?.username ?? '')
    window.addEventListener('whaleclient:avatar', sync)
    const auth = loadAuth()
    if (auth) {
      fetchSelf(auth)
        .then((profile) => {
          const remote = (profile as { avatar?: string } | null)?.avatar
          if (remote) {
            saveAvatar(remote)
            sync()
          }
        })
        .catch(() => undefined)
    }
    window.addEventListener('whaleclient:user', syncUser)
    return () => {
      window.removeEventListener('whaleclient:avatar', sync)
      window.removeEventListener('whaleclient:user', syncUser)
    }
  }, [])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (!accountRef.current?.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [menuOpen])
  const [appOpen, setAppOpen] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [pinVersion, setPinVersion] = useState(0)
  const [hoverDownload, setHoverDownload] = useState(false)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const [accountOpen, setAccountOpen] = useState(false)
  const [avatar, setAvatar] = useState<string | null>(() => readAvatar())
  const [userName, setUserName] = useState(() => readSession()?.username ?? '')

  useEffect(() => {
    const refresh = () => setPinVersion((value) => value + 1)
    window.addEventListener(PINS_CHANGE_EVENT, refresh)
    return () => window.removeEventListener(PINS_CHANGE_EVENT, refresh)
  }, [])
  const [query] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [deleting, setDeleting] = useState<SessionSummary | null>(null)
  const exitSelectMode = () => {
    setSelectMode(false)
    setSelected(new Set())
  }

  useEffect(() => {
    if (!selectMode || deleting || searchOpen || appOpen || accountOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        exitSelectMode()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectMode, deleting, searchOpen, appOpen, accountOpen])

  const session = readSession()
  const filtered = useMemo(() => {
    const value = query.trim().toLowerCase()
    if (!value) return sessions
    const cache = useChatStore.getState().sessionCache
    return sessions.filter((item) => {
      if ((item.title || '').toLowerCase().includes(value)) return true
      const detail = cache[item.id]
      if (!detail) return false
      return detail.messages.some((message) => getMessageText(message).toLowerCase().includes(value))
    })
  }, [sessions, query])
  const pinned = useMemo(() => readPinned(), [pinVersion])
  const groups = useMemo(() => groupSessions(filtered, now, t, pinned), [filtered, now, t, pinned])
  const selectedIds = useMemo(
    () => sessions.filter((item) => selected.has(item.id)).map((item) => item.id),
    [sessions, selected]
  )
  const allSelectedPinned =
    selectedIds.length > 0 && selectedIds.every((id) => pinned.has(id))
  const importRef = useRef<HTMLInputElement>(null)
  const accountRef = useRef<HTMLDivElement>(null)
  const [importing, setImporting] = useState(false)

  const importFile = async (file: File | undefined) => {
    if (!file || importing) return
    setImporting(true)
    try {
      const { importHistory } = await import('../../services/chat/backup.js')
      const count = await importHistory(file)
      showToast(count === 1 ? t('historyImportedOne') : t('historyImported', { count: String(count) }))
    } catch {
      showToast({ key: 'historyImportFailed', type: 'error' })
    } finally {
      setImporting(false)
    }
  }

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      clearTimeout(timer)
      const time = Date.now()
      setNow(time)
      const midnight = new Date(time).setHours(24, 0, 0, 0)
      timer = setTimeout(refresh, midnight - time)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    refresh()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  return (
    <div className={clsx(styles.sider, mobile && styles.mobile)}>
      <div className={styles.top}>
        <div className={styles.brand}>
          {brand.avatar ? (
            <img className={styles.brandAvatar} src={brand.avatar} alt="" />
          ) : null}
          <div className={styles.appName}>{brand.name}</div>
        </div>
        <div className={styles.topActions}>
          {selectMode ? null : (
            <IconButton
              size="m"
              icon={<IconSearchOutline16 />}
              tooltip="搜索对话"
              tooltipPlacement="bottom"
              onClick={() => setSearchOpen(true)}
            />
          )}
          <IconButton
            size="m"
            icon={<IconPanelLeftOutline16 />}
            tooltip={t('collapseSiderbarButton')}
            tooltipPlacement="bottom"
            onClick={() => (mobile ? closeMobileSider() : setSiderCollapsed(true))}
          />
        </div>
      </div>
      {selectMode ? (
        <div className={styles.selectHeader}>
          <span className={styles.selectCount}>
            {t('multiSelectCount', { count: selectedIds.length })}
          </span>
          <IconButton
            size="xs"
            tone="primary"
            className={styles.selectClose}
            icon={<IconCloseOutline16 />}
            tooltip={t('multiSelectExit')}
            tooltipPlacement="bottom"
            onClick={exitSelectMode}
          />
        </div>
      ) : (
        <button
          type="button"
          className={styles.newChat}
          onClick={() => {
            newChat()
            closeMobileSider()
          }}
        >
          <span className={styles.newChatIcon}>
            <NewChatIcon />
          </span>
          {t('newChat')}
        </button>
      )}
      <div className={styles.listWrap}>
        {query.trim() ? (
          <div className={styles.list}>
            {filtered.length === 0 ? (
              <div className={styles.emptyResult}>没有匹配的对话</div>
            ) : (
              filtered.map((item) => (
                <div
                  key={item.id}
                  className={styles.resultItem}
                  onClick={() => {
                    selectSession(item.id)
                    closeMobileSider()
                  }}
                >
                  <div className={styles.resultTitle}>{item.title || t('untitledChat')}</div>
                  <div className={styles.resultSnippet}>{snippet(item.id, query)}</div>
                </div>
              ))
            )}
          </div>
        ) : (
        <div className={styles.list}>
          {groups.map((group, groupIndex) => (
            <div
              key={group.key}
              className={clsx(
                styles.section,
                group.key === 'pinned' && groupIndex < groups.length - 1 && styles.pinnedSection
              )}
            >
              <div className={styles.sectionHeader}>
                <span>{group.label}</span>
                {groupIndex === 0 && !selectMode ? (
                  <IconButton
                    size="xs"
                    className={styles.selectToggle}
                    icon={<SelectIcon />}
                    tooltip={t('sessionItemMenuMultiSelectOption')}
                    tooltipPlacement="bottom"
                    onClick={() => {
                      setSelectMode(true)
                      setSelected(new Set())
                    }}
                  />
                ) : null}
              </div>
              {group.sessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  active={session.id === activeId}
                  pinned={pinned.has(session.id)}
                  onDelete={() => setDeleting(session)}
                  selectable={selectMode}
                  selected={selected.has(session.id)}
                  onMultiSelect={() => {
                    setSelectMode(true)
                    setSelected(new Set([session.id]))
                  }}
                  onToggleSelect={() =>
                    setSelected((current) => {
                      const next = new Set(current)
                      if (next.has(session.id)) next.delete(session.id)
                      else next.add(session.id)
                      return next
                    })
                  }
                />
              ))}
            </div>
          ))}
        </div>
        )}
      </div>
      {selectMode ? (
        <div className={styles.selectFooter}>
          <button
            type="button"
            className={styles.selectFooterBtn}
            disabled={selectedIds.length === 0}
            onClick={() => {
              setPinned(selectedIds, !allSelectedPinned)
              exitSelectMode()
            }}
          >
            <IconPinOutline16 />
            <span>{allSelectedPinned ? t('multiSelectUnpin') : t('multiSelectPin')}</span>
          </button>
          <span className={styles.selectFooterDivider} aria-hidden />
          <button
            type="button"
            className={clsx(styles.selectFooterBtn, styles.selectFooterDanger)}
            disabled={selectedIds.length === 0}
            onClick={() => {
              selectedIds.forEach((id) => void removeSession(id))
              exitSelectMode()
            }}
          >
            <IconTrashOutline16 />
            <span>{t('multiSelectDelete')}</span>
          </button>
        </div>
      ) : (
        <div className={styles.bottom}>
        <button
          type="button"
          className={styles.importButton}
          disabled={importing}
          onClick={() => importRef.current?.click()}
        >
          <span className={styles.importIcon}>
            <IconUploadOutline14 />
          </span>
          <span>{importing ? '导入中…' : t('historyImport')}</span>
        </button>
        <input
          ref={importRef}
          type="file"
          accept=".zip,application/zip"
          hidden
          onChange={(event) => {
            void importFile(event.target.files?.[0])
            event.target.value = ''
          }}
        />

        <div className={styles.accountRow} ref={accountRef}>
          <button type="button" className={styles.account} onClick={() => setMenuOpen((v) => !v)}>
            <span className={styles.accountAvatarWrap}>
              {brand.avatar ? (
                <img className={styles.accountAvatar} src={avatar || brand.avatar} alt="" />
              ) : (
                <span className={styles.accountAvatarFallback}>
                  {(brand.account || brand.name).slice(0, 1).toUpperCase()}
                </span>
              )}
            </span>
            <span className={styles.accountInfo}>
              <span className={styles.accountName}>{userName || session?.username || brand.account || brand.name}</span>
            </span>
          </button>
          <button
            type="button"
            className={styles.accountMore}
            aria-label="更多"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <IconEllipsisOutline16 />
          </button>

          {menuOpen ? (
            <div className={styles.menu}>
              <div
                className={styles.downloadWrap}
                onMouseEnter={(event) => {
                  setAnchor(event.currentTarget.getBoundingClientRect())
                  setHoverDownload(true)
                }}
                onMouseLeave={() => setHoverDownload(false)}
              >
                <button type="button" className={styles.menuItem} onClick={() => setAppOpen(true)}>
                  <IconDownloadOutline16 />
                  下载手机应用
                </button>
                {hoverDownload && anchor
                  ? createPortal(
                      <DownloadPopover
                        style={{
                          position: 'fixed',
                          left: anchor.right + 8,
                          bottom: Math.max(12, window.innerHeight - anchor.bottom - 8),
                        }}
                      />,
                      document.body
                    )
                  : null}
              </div>
              <a className={styles.menuItem} href="#usage" target="_blank" rel="noreferrer">
                <IconDataOutline16 />
                用量与余额
              </a>
              <button
                type="button"
                className={styles.menuItem}
                onClick={() => {
                  setMenuOpen(false)
                  openSettings('general')
                }}
              >
                <IconSettingsOutline16 />
                系统设置
              </button>
              <button
                type="button"
                className={styles.menuItem}
                onClick={() => {
                  setMenuOpen(false)
                  setAccountOpen(true)
                }}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
                  <circle cx="8" cy="5.4" r="2.6" stroke="currentColor" strokeWidth="1.2" />
                  <path d="M3.2 13c.9-2.1 2.7-3.2 4.8-3.2s3.9 1.1 4.8 3.2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                </svg>
                账号管理
              </button>
              <button type="button" className={styles.menuItem} onClick={() => signOut()}>
                <span className={styles.menuArrow}>→</span>
                退出登录
              </button>
            </div>
          ) : null}
        </div>
        </div>
      )}
      {searchOpen ? <SearchDialog onClose={() => setSearchOpen(false)} /> : null}
      {appOpen ? <AppDialog onClose={() => setAppOpen(false)} /> : null}
      {accountOpen ? <AccountDialog onClose={() => setAccountOpen(false)} /> : null}

      {deleting ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="outlined" onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const targetId = deleting.id
                  setDeleting(null)
                  void removeSession(targetId)
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
    </div>
  )
}

/** 移动端抽屉：浮在页面上方，点空白区域关闭。 */
export const MobileSider = () => {
  const open = useMobileSider((state) => state.open)
  if (!open) {
    return null
  }
  return (
    <>
      <div className={styles.drawerMask} onClick={closeMobileSider} />
      <div className={styles.drawer}>
        <Sider mobile />
      </div>
    </>
  )
}
