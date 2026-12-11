import clsx from 'clsx'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canSyncConversations,
  searchConversations,
  type ConversationSearchItem,
} from '../../../gate/api/conversations.js'
import { useTranslate } from '../../i18n/index.js'
import { openSessionFromSearch, useChatStore } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SearchDialog.module.css'
import {
  createConversationSearchController,
  formatSearchRelativeTime,
  resolveSearchKeyAction,
  resolveSearchViewState,
  SEARCH_DEFAULT_LIMIT,
  searchLocalConversations,
  splitHighlightSegments,
  type SearchControllerState,
} from './searchUtils.js'

const renderHighlightedText = (text: string, query: string) =>
  splitHighlightSegments(text, query).map((segment, index) =>
    segment.matched ? (
      <mark key={index} className={styles.highlight}>
        {segment.text}
      </mark>
    ) : (
      <Fragment key={index}>{segment.text}</Fragment>
    )
  )

const ChatBubbleIcon = () => (
  <svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path
      d="M10 2.75C5.99594 2.75 2.75 5.83924 2.75 9.65C2.75 11.1795 3.27502 12.5924 4.16364 13.7351L3.35 16.95L6.75952 15.8626C7.74383 16.3033 8.84304 16.55 10 16.55C14.0041 16.55 17.25 13.4608 17.25 9.65C17.25 5.83924 14.0041 2.75 10 2.75Z"
      stroke="currentColor"
      strokeWidth={1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
)

/** 历史对话搜索弹窗：DeepSeek 风格纯白浮层卡片，支持云端全量检索与消息定位高亮。 */
export const SearchDialog = ({ onClose }: { onClose: () => void }) => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const [query, setQuery] = useState('')
  const [now] = useState(Date.now)
  const [searchState, setSearchState] = useState<SearchControllerState>({
    results: [],
    appliedQuery: '',
    loading: false,
    error: false,
    activeIndex: -1,
    composing: false,
  })
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const keyboardNavRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const controllerRef = useRef<ReturnType<typeof createConversationSearchController> | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createConversationSearchController({
      fetcher: async (keyword, signal) => {
        if (canSyncConversations()) {
          return searchConversations(keyword, { limit: SEARCH_DEFAULT_LIMIT, signal })
        }
        const { sessions, sessionCache } = useChatStore.getState()
        return searchLocalConversations(sessions, sessionCache, keyword, SEARCH_DEFAULT_LIMIT)
      },
      onStateChange: (next) => {
        setSearchState(next)
      },
    })
  }

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    const controller = controllerRef.current
    return () => {
      controller?.dispose()
    }
  }, [])

  const openResult = useCallback((item: ConversationSearchItem) => {
    void openSessionFromSearch(item.conversation_id, item.message_id)
    closeMobileSider()
    onCloseRef.current()
  }, [])

  // 键盘上下移动选中项时保持其在滚动列表内可见
  useEffect(() => {
    if (!keyboardNavRef.current) {
      return
    }
    keyboardNavRef.current = false
    const activeEl = itemRefs.current[searchState.activeIndex]
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [searchState.activeIndex])

  // 全局 Esc 关闭（焦点不在输入框时同样生效，IME 合成期间忽略）
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.target === inputRef.current) {
        return
      }
      const action = resolveSearchKeyAction(event, {
        composing: controllerRef.current?.isComposing() ?? false,
        resultCount: searchState.results.length,
        activeIndex: searchState.activeIndex,
      })
      if (action.type === 'close') {
        event.preventDefault()
        onCloseRef.current()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [searchState.activeIndex, searchState.results.length])

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const action = resolveSearchKeyAction(
      {
        key: event.key,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
      },
      {
        composing: controllerRef.current?.isComposing() ?? false,
        resultCount: searchState.results.length,
        activeIndex: searchState.activeIndex,
      }
    )
    if (action.type === 'none') {
      return
    }
    event.preventDefault()
    if (action.type === 'close') {
      onCloseRef.current()
      return
    }
    if (action.type === 'move') {
      keyboardNavRef.current = true
      controllerRef.current?.setActiveIndex(action.index)
      return
    }
    if (action.type === 'select') {
      const target = searchState.results[action.index]
      if (target) {
        openResult(target)
      }
    }
  }

  const trimmedQuery = query.trim()
  const highlightQuery = searchState.appliedQuery || trimmedQuery
  const viewState = resolveSearchViewState(trimmedQuery, searchState)

  const dialog = (
    <div
      className={styles.mask}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label={t('searchConversationsDialogLabel')}
      >
        <div className={styles.searchBar}>
          <span className={styles.searchIcon} aria-hidden="true">
            <svg width={18} height={18} viewBox="0 0 18 18" fill="none">
              <circle cx={8} cy={8} r={5.6} stroke="currentColor" strokeWidth={1.6} />
              <path
                d="M12.2 12.2L16 16"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
              />
            </svg>
          </span>
          <input
            ref={inputRef}
            type="text"
            className={styles.input}
            value={query}
            placeholder={t('searchConversationsPlaceholder')}
            aria-label={t('searchConversationsPlaceholder')}
            onCompositionStart={() => controllerRef.current?.onCompositionStart()}
            onCompositionEnd={(event) => {
              const value = event.currentTarget.value
              setQuery(value)
              controllerRef.current?.onCompositionEnd(value)
            }}
            onChange={(event) => {
              const value = event.target.value
              setQuery(value)
              controllerRef.current?.onInputChange(
                value,
                Boolean((event.nativeEvent as InputEvent).isComposing)
              )
            }}
            onKeyDown={handleInputKeyDown}
          />
          {query.length > 0 ? (
            <button
              type="button"
              className={styles.clearButton}
              aria-label={t('searchConversationsClear')}
              onClick={() => {
                setQuery('')
                controllerRef.current?.clear()
                inputRef.current?.focus({ preventScroll: true })
              }}
            >
              ×
            </button>
          ) : null}
        </div>

        <div className={styles.results} role="listbox" aria-label={t('searchResult')}>
          {viewState === 'hint' ? (
            <div className={styles.stateBox}>{t('searchConversationsHint')}</div>
          ) : viewState === 'loading' ? (
            <div className={styles.stateBox} role="status" aria-live="polite">
              <span className={styles.spinner} aria-hidden="true" />
              <span>{t('searchConversationsLoading')}</span>
            </div>
          ) : viewState === 'error' ? (
            <div className={clsx(styles.stateBox, styles.stateError)} role="alert">
              {t('searchConversationsFailed')}
            </div>
          ) : viewState === 'empty' ? (
            <div className={styles.stateBox}>{t('searchConversationsEmpty')}</div>
          ) : (
            searchState.results.map((item, index) => {
              const isActive = index === searchState.activeIndex
              const displayTitle = item.title || t('untitledChat')
              const relativeTime = formatSearchRelativeTime(item.updated_at, now, locale)
              return (
                <button
                  key={`${item.conversation_id}:${item.message_id ?? 'title'}:${index}`}
                  ref={(el) => {
                    itemRefs.current[index] = el
                  }}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  className={clsx(styles.result, isActive && styles.resultActive)}
                  onMouseEnter={() => {
                    keyboardNavRef.current = false
                    controllerRef.current?.setActiveIndex(index)
                  }}
                  onClick={() => openResult(item)}
                >
                  <span className={styles.itemIcon}>
                    <ChatBubbleIcon />
                  </span>
                  <span className={styles.itemBody}>
                    <span className={styles.itemHeader}>
                      <span className={styles.title}>
                        {renderHighlightedText(displayTitle, highlightQuery)}
                      </span>
                      {relativeTime ? <span className={styles.time}>{relativeTime}</span> : null}
                    </span>
                    {item.snippet ? (
                      <span className={styles.snippet}>
                        {renderHighlightedText(item.snippet, highlightQuery)}
                      </span>
                    ) : null}
                  </span>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog
}
