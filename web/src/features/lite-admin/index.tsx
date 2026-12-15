/*
Copyright (C) 2023-2026 QuantumNous
*/
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Info,
  LayoutGrid,
  MessageSquareText,
  Settings as SettingsIcon,
  Users as UsersIcon,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import {
  SecureVerificationDialog,
  useSecureVerification,
} from '@/features/auth/secure-verification'
import { adminClearUserBinding, updateUser } from '@/features/users/api'
import { api } from '@/lib/api'
import { formatNumber } from '@/lib/format'
import { AuthOperationError } from '@/lib/secure-verification'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn, withOccurrenceKeys } from '@/lib/utils'
import { useAuthStore } from '@/stores/auth-store'

import { LedgerHealthPanel } from './LedgerHealthPanel'
import { ProcurementSection } from './ProcurementSection'
import {
  LITE_ADMIN_ELEVATED_CARD_CLASS,
  LITE_ADMIN_TONAL_CARD_CLASS,
} from './surface'
import {
  formatCny,
  type PlatformKey,
  type PlatformOverview,
  type UserRow,
} from './types'
import type { UsageStatsFilters } from './usage/types'
import {
  clearUsageUrlParams,
  DEFAULT_USAGE_FILTERS,
  isUsageTabInSearch,
  parseUsageFiltersFromSearch,
  syncUsageUrl,
} from './usage/url-state'
import { UsageStatsPanel } from './usage/UsageStatsPanel'
import { WalletAdjustDialog } from './WalletAdjustDialog'

type UserSortKey =
  | 'topped_up'
  | 'gift'
  | 'used'
  | 'api_calls'
  | 'balance'
  | 'created_at'
type UserSortOrder = 'asc' | 'desc' | ''

type UserColumnDef = {
  label: string
  sortKey?: UserSortKey
  tooltip?: string
}

type AdminTab =
  | 'platform'
  | 'usage'
  | 'users'
  | 'logs'
  | 'user-logs'
  | 'user-detail'
  | 'settings'

type SidebarTab = 'platform' | 'usage' | 'users' | 'logs' | 'settings'

const SIDEBAR_TABS: readonly {
  key: SidebarTab
  label: string
  icon: typeof LayoutGrid
}[] = [
  { key: 'platform', label: '平台总量', icon: LayoutGrid },
  { key: 'usage', label: 'API用量统计', icon: BarChart3 },
  { key: 'users', label: '用户', icon: UsersIcon },
  { key: 'logs', label: '聊天日志', icon: MessageSquareText },
  { key: 'settings', label: '设置', icon: SettingsIcon },
]

const TAB_TITLES: Record<AdminTab, string> = {
  platform: '平台总量',
  usage: 'API 用量统计',
  users: '用户管理',
  logs: '聊天日志',
  'user-logs': '用户聊天记录',
  'user-detail': '用户资料',
  settings: '平台设置',
}

type Settings = {
  new_user_gift: number
  group_ratio: number
  log_chat_content: boolean
}

type ChatLog = {
  id: number
  user_id: number
  username: string
  model_name: string
  quota: number
  cost: number
  content: string
  created_at: number
}

type PaymentInfo = {
  epay: {
    enabled: boolean
    pay_address: string
    merchant_id: string
    key_set: boolean
  }
  stripe: { enabled: boolean; secret_set: boolean; webhook_secret_set: boolean }
  price: number
  min_top_up: number
  usd_rate: number
  pay_methods: { name?: string; type?: string }[]
}

const money = (value: number | null | undefined) => formatCny(value)

const parseMessages = (raw: string) => {
  let messages: { role: string; content: string }[] = [
    { role: '', content: raw },
  ]
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      messages = parsed
        .filter((item) => item && typeof item.content === 'string')
        .map((item) => ({
          role: String(item.role ?? ''),
          content: item.content,
        }))
    }
  } catch {
    // 不是 JSON 就按纯文本展示
  }
  return withOccurrenceKeys(messages, (message) => message.role)
}

type UserDetail = {
  id: number
  username: string
  display_name: string
  email: string
  phone?: string
  authing_id?: string
  wechat_unionid?: string
  wechat_id?: string
  role: number
  status: number
  group: string
  register_type: string
  created_at: number
  last_login_at: number
  quota: number
  used: number
  request_count: number
  audits: { action: string; content: string; ip: string; created_at: number }[]
}

type IdentityBindingTarget = {
  type: 'phone' | 'authing' | 'wechat_unionid'
  label: string
}

const USER_COLUMNS: UserColumnDef[] = [
  { label: '账号' },
  { label: '手机 / 绑定标识' },
  { label: '累计充值', sortKey: 'topped_up' },
  { label: '充值余额' },
  { label: '赠金余额' },
  { label: '消耗', sortKey: 'used' },
  {
    label: 'API调用次数',
    sortKey: 'api_calls',
    tooltip: '历史累计成功调用次数（type = 2，排除系统测试与自动标题记录）',
  },
  { label: '余额', sortKey: 'balance', tooltip: '充值余额 + 赠金余额' },
  { label: '注册时间', sortKey: 'created_at' },
  { label: '操作' },
]
const LOG_COLUMNS = ['时间', '用户', '模型', '消耗', '内容']
const USER_PAGE_SIZE = 20

function getAriaSort(
  isActive: boolean,
  order: UserSortOrder
): 'ascending' | 'descending' | 'none' {
  if (!isActive) return 'none'
  if (order === 'asc') return 'ascending'
  if (order === 'desc') return 'descending'
  return 'none'
}

function renderSortIcon(isActive: boolean, order: UserSortOrder) {
  if (isActive && order === 'asc') {
    return <ArrowUp className='text-primary h-3.5 w-3.5' aria-hidden='true' />
  }
  if (isActive && order === 'desc') {
    return <ArrowDown className='text-primary h-3.5 w-3.5' aria-hidden='true' />
  }
  return (
    <ArrowUpDown
      className='text-muted-foreground/60 h-3.5 w-3.5'
      aria-hidden='true'
    />
  )
}

const formatCreatedAt = (timestamp?: number) => {
  if (!timestamp) return '—'
  return new Date(timestamp * 1000).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

async function getJson<T>(path: string): Promise<T> {
  const res = await api.get(path, { skipErrorHandler: true })
  return res.data as T
}

function StatCard(props: {
  label: string
  value: string
  hint?: React.ReactNode
  tooltip?: React.ReactNode
  valueClassName?: string
}) {
  return (
    <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-2 py-5')}>
      <CardHeader className='px-6 pb-0'>
        <CardTitle className='flex items-center gap-1.5 text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
          <span>{props.label}</span>
          {props.tooltip ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type='button'
                    aria-label={`${props.label}说明`}
                    className='inline-flex items-center text-[#64748B] transition-colors hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
                  />
                }
              >
                <Info className='size-3.5' aria-hidden='true' />
              </TooltipTrigger>
              <TooltipContent className='max-w-80 flex-col items-start gap-1 py-2 text-[12.5px] leading-relaxed'>
                {props.tooltip}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className='px-6'>
        <div
          className={cn(
            'text-[26px] leading-tight font-bold tracking-[-0.025em] text-[#0F172A] tabular-nums dark:text-white',
            props.valueClassName
          )}
        >
          {props.value}
        </div>
        {props.hint ? (
          <div className='mt-1.5 text-[12.5px] leading-relaxed text-[#526075] dark:text-[#94A3B8]'>
            {props.hint}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}

function renderPlatformKeyBalance(row: PlatformKey) {
  if (row.balance_status === 'error') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge variant='warning' className='text-[12px] font-medium' />
          }
        >
          查询失败 (N/A)
        </TooltipTrigger>
        <TooltipContent className='max-w-64 text-[12.5px]'>
          {row.balance_message || '实时余额查询失败，请稍后重试或检查渠道密钥。'}
        </TooltipContent>
      </Tooltip>
    )
  }
  const unsupported =
    row.balance_status === 'unsupported' || row.balance_supported === false
  if (unsupported) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge
              variant='outline'
              className='border-slate-300 bg-slate-100 text-[12px] font-medium text-slate-600 dark:border-white/15 dark:bg-white/6 dark:text-slate-300'
            />
          }
        >
          不支持自动查余 (N/A)
        </TooltipTrigger>
        <TooltipContent className='max-w-64 text-[12.5px]'>
          {row.balance_message ||
            '该上游渠道不支持自动余额查询接口，请通过上游采购台账手动对账。'}
        </TooltipContent>
      </Tooltip>
    )
  }
  if (row.balance === null) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge variant='warning' className='text-[12px] font-medium' />
          }
        >
          查询失败 (N/A)
        </TooltipTrigger>
        <TooltipContent className='max-w-64 text-[12.5px]'>
          {row.balance_message || '实时余额查询失败，请稍后重试或检查渠道密钥。'}
        </TooltipContent>
      </Tooltip>
    )
  }
  return <span className='font-semibold tabular-nums'>{money(row.balance)}</span>
}

export function LiteAdmin() {
  const currentUser = useAuthStore((state) => state.auth.user)
  if (currentUser && currentUser.role < 100) {
    return (
      <div className='flex min-h-screen items-center justify-center bg-white p-6 dark:bg-[#111317]'>
        <Card
          className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'w-full max-w-md py-6')}
        >
          <CardHeader className='px-6'>
            <CardTitle className='text-[16px] font-semibold text-[#0F172A] dark:text-white'>
              需要管理员账号
            </CardTitle>
          </CardHeader>
          <CardContent className='space-y-4 px-6 text-[14px]'>
            <p className='text-[#475569] dark:text-[#94A3B8]'>
              当前登录的是普通用户「{currentUser.username}
              」。这个后台只对管理员开放。
            </p>
            <Button
              className='h-9 rounded-lg bg-[#0F172A] px-4 text-[13px] font-medium text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
              onClick={() => {
                window.location.href = '/sign-in'
              }}
            >
              换个账号登录
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  return <AdminPanel />
}

function renderUserColumnHeader(
  col: UserColumnDef,
  isActive: boolean,
  userSortOrder: UserSortOrder,
  onToggleSort: (sortKey: UserSortKey) => void
) {
  if (!col.sortKey) {
    return col.label
  }
  const sortKey = col.sortKey
  const buttonClass = `inline-flex items-center justify-center gap-1 transition-colors hover:text-foreground ${
    isActive ? 'text-primary font-semibold' : ''
  }`

  if (col.tooltip) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type='button'
              className={buttonClass}
              onClick={() => onToggleSort(sortKey)}
            />
          }
        >
          <span>{col.label}</span>
          {renderSortIcon(isActive, userSortOrder)}
        </TooltipTrigger>
        <TooltipContent>{col.tooltip}</TooltipContent>
      </Tooltip>
    )
  }

  return (
    <button
      type='button'
      className={buttonClass}
      onClick={() => onToggleSort(sortKey)}
    >
      <span>{col.label}</span>
      {renderSortIcon(isActive, userSortOrder)}
    </button>
  )
}

function AdminPanel() {
  const [tab, setTab] = useState<AdminTab>(() =>
    isUsageTabInSearch(window.location.search) ? 'usage' : 'platform'
  )
  const [usageFilters, setUsageFilters] = useState<UsageStatsFilters>(() =>
    isUsageTabInSearch(window.location.search)
      ? parseUsageFiltersFromSearch(window.location.search)
      : { ...DEFAULT_USAGE_FILTERS }
  )
  const [platform, setPlatform] = useState<PlatformOverview | null>(null)
  const [users, setUsers] = useState<UserRow[]>([])
  const [settings, setSettings] = useState<Settings>({
    new_user_gift: 1,
    group_ratio: 1.5,
    log_chat_content: false,
  })
  const [chatLogs, setChatLogs] = useState<ChatLog[]>([])
  const [logUserId, setLogUserId] = useState<number | null>(null)
  const [logUserName, setLogUserName] = useState('')
  const [detail, setDetail] = useState<UserDetail | null>(null)
  const [payment, setPayment] = useState<PaymentInfo | null>(null)
  const [colWidths, setColWidths] = useState<number[]>([
    130, 190, 90, 95, 95, 90, 110, 95, 145, 135,
  ])
  const [userFilter, setUserFilter] = useState('')
  const [debouncedFilter, setDebouncedFilter] = useState('')
  const [userPage, setUserPage] = useState(1)
  const [userTotal, setUserTotal] = useState(0)
  const [userSortBy, setUserSortBy] = useState<UserSortKey | ''>('')
  const [userSortOrder, setUserSortOrder] = useState<UserSortOrder>('')
  const [identityForm, setIdentityForm] = useState({
    phone: '',
    authing_id: '',
    wechat_unionid: '',
  })
  const [identitySaving, setIdentitySaving] = useState(false)
  const [identityMessage, setIdentityMessage] = useState('')
  const [clearBindingTarget, setClearBindingTarget] =
    useState<IdentityBindingTarget | null>(null)
  const verification = useSecureVerification()
  const [adjustingUser, setAdjustingUser] = useState<UserRow | null>(null)
  const [logColWidths, setLogColWidths] = useState<number[]>([
    190, 120, 150, 90, 520,
  ])
  const [keys, setKeys] = useState<PlatformKey[]>([])
  const [editingKey, setEditingKey] = useState<PlatformKey | 'new' | null>(null)
  const [deletingKey, setDeletingKey] = useState<PlatformKey | null>(null)
  const [keyForm, setKeyForm] = useState({
    name: '',
    base_url: 'https://api.deepseek.com',
    key: '',
    cost_ratio: '1',
  })
  const [keyFormError, setKeyFormError] = useState('')
  const [giftInput, setGiftInput] = useState('1')
  const [ratioInput, setRatioInput] = useState('1.5')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const loadUsers = useCallback(
    async (
      page: number,
      keyword: string,
      sortBy: UserSortKey | '',
      sortOrder: UserSortOrder
    ) => {
      const params = new URLSearchParams()
      params.set('p', String(page))
      params.set('page_size', String(USER_PAGE_SIZE))
      if (keyword.trim()) params.set('keyword', keyword.trim())
      if (sortBy && sortOrder) {
        params.set('sort_by', sortBy)
        params.set('sort_order', sortOrder)
      }
      const fundData = await getJson<{
        data: { users: UserRow[]; total?: number }
      }>(`/api/user/funds/overview?${params.toString()}`)
      const list = fundData?.data?.users ?? []
      setUsers(list)
      setUserTotal(fundData?.data?.total ?? list.length)
    },
    []
  )

  const reload = useCallback(async () => {
    setError('')
    try {
      const [overview, keyData, settingData] = await Promise.all([
        getJson<{ data: PlatformOverview }>('/api/user/platform/overview'),
        getJson<{ data: { items: PlatformKey[] } }>('/api/user/platform/keys'),
        getJson<{ data: Settings }>('/api/user/platform/settings'),
      ])
      setPlatform(overview?.data ?? null)
      setKeys(keyData?.data?.items ?? [])
      if (settingData?.data) {
        setSettings(settingData.data)
        setGiftInput(String(settingData.data.new_user_gift))
        setRatioInput(String(settingData.data.group_ratio))
      }
      const payData = await getJson<{ data: PaymentInfo }>(
        '/api/user/platform/payment'
      ).catch(() => null)
      if (payData?.data) setPayment(payData.data)
      await loadUsers(userPage, debouncedFilter, userSortBy, userSortOrder)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [debouncedFilter, loadUsers, userPage, userSortBy, userSortOrder])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedFilter(userFilter)
      setUserPage(1)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [userFilter])

  const toggleUserSort = (sortKey: UserSortKey) => {
    setUserPage(1)
    if (userSortBy !== sortKey) {
      setUserSortBy(sortKey)
      setUserSortOrder('desc')
      return
    }
    if (userSortOrder === 'desc') {
      setUserSortOrder('asc')
      return
    }
    setUserSortBy('')
    setUserSortOrder('')
  }

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('tab') === 'user-logs') {
      const uid = Number(params.get('user_id') ?? 0)
      if (uid > 0) {
        setLogUserId(uid)
        setLogUserName(params.get('name') ?? '')
        setTab('user-logs')
      }
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (tab !== 'logs' && tab !== 'user-logs') return
    let active = true
    const query = logUserId ? `?limit=50&user_id=${logUserId}` : '?limit=50'
    setChatLogs([])
    getJson<{ data: { items: ChatLog[] } }>(
      `/api/user/platform/chat-logs${query}`
    )
      .then((response) => {
        if (active) setChatLogs(response.data?.items ?? [])
      })
      .catch((err: Error) => {
        if (active) setError(err.message)
      })
    return () => {
      active = false
    }
  }, [tab, logUserId])

  const saveKey = async () => {
    setError('')
    setKeyFormError('')
    const trimmedRatio = keyForm.cost_ratio.trim()
    let parsedCostRatio: number | undefined
    if (trimmedRatio !== '') {
      const value = Number(trimmedRatio)
      if (!Number.isFinite(value) || value < 0 || value > 100) {
        setKeyFormError('成本系数必须是 0 ~ 100 之间的有效数字（0 表示免费渠道）')
        return
      }
      parsedCostRatio = value
    } else if (editingKey === 'new') {
      parsedCostRatio = 1
    }

    try {
      const payload: {
        id: number
        name: string
        base_url: string
        key: string
        status: number
        cost_ratio?: number
      } = {
        id: editingKey && editingKey !== 'new' ? editingKey.id : 0,
        name: keyForm.name,
        base_url: keyForm.base_url,
        key: keyForm.key,
        status: 1,
      }
      if (parsedCostRatio !== undefined) {
        payload.cost_ratio = parsedCostRatio
      }
      const res = await api.post<{ success?: boolean; message?: string }>(
        '/api/user/platform/keys',
        payload,
        { skipErrorHandler: true }
      )
      if (res.data?.success === false) {
        setKeyFormError(res.data.message || '保存 Key 失败')
        return
      }
      setEditingKey(null)
      await reload()
    } catch (err) {
      setKeyFormError(getServerErrorMessage(err, '保存 Key 失败'))
    }
  }

  const confirmRemoveKey = async () => {
    if (!deletingKey) return
    try {
      await api.delete(`/api/user/platform/keys/${deletingKey.id}`)
      setDeletingKey(null)
      await reload()
    } catch (err) {
      setError((err as Error).message)
    }
  }

  const saveSettings = async () => {
    setSaving(true)
    setMessage('')
    setError('')
    try {
      await api.put('/api/user/platform/settings', {
        new_user_gift: Number(giftInput),
        group_ratio: Number(ratioInput),
      })
      setMessage('已保存，立即生效')
      await reload()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const filteredUsers = users.filter((row) => row.role < 100)
  const totalPages = Math.max(1, Math.ceil(userTotal / USER_PAGE_SIZE))
  const giftBalanceOf = (row: UserRow) => {
    if (typeof row.gift_balance === 'number') return row.gift_balance
    if (typeof row.gift === 'number') return row.gift
    return Math.max(0, (row.total ?? 0) - (row.topped_up ?? 0))
  }
  const paidBalanceOf = (row: UserRow) => {
    if (typeof row.paid_balance === 'number') return row.paid_balance
    return Math.max(0, (row.balance ?? 0) - giftBalanceOf(row))
  }

  const loadUserDetail = useCallback(async (userId: number) => {
    const data = await getJson<{ data: UserDetail }>(
      `/api/user/platform/user/${userId}`
    )
    const nextDetail = data?.data ?? null
    setDetail(nextDetail)
    setIdentityMessage('')
    setIdentityForm({
      phone: nextDetail?.phone ?? '',
      authing_id: nextDetail?.authing_id ?? '',
      wechat_unionid: nextDetail?.wechat_unionid ?? '',
    })
    return nextDetail
  }, [])

  const identityChanged = Boolean(
    detail &&
    (identityForm.phone.trim() !== (detail.phone ?? '') ||
      identityForm.authing_id.trim() !== (detail.authing_id ?? '') ||
      identityForm.wechat_unionid.trim() !== (detail.wechat_unionid ?? ''))
  )

  const saveUserIdentities = async () => {
    if (!detail || !identityChanged) return
    setError('')
    setIdentityMessage('')
    setIdentitySaving(true)
    try {
      const proof = await verification.requestVerification({
        scope: 'admin.user.update',
        context: { user_id: detail.id },
        title: '验证管理员身份',
        description: `确认修改用户 ${detail.username} 的绑定标识。`,
      })
      if (!proof) return
      const payload: {
        id: number
        username: string
        display_name: string
        group: string
        phone?: string
        authing_id?: string
        wechat_unionid?: string
      } = {
        id: detail.id,
        username: detail.username,
        display_name: detail.display_name,
        group: detail.group || 'default',
      }
      if (identityForm.phone.trim() !== (detail.phone ?? '')) {
        payload.phone = identityForm.phone.trim()
      }
      if (identityForm.authing_id.trim() !== (detail.authing_id ?? '')) {
        payload.authing_id = identityForm.authing_id.trim()
      }
      if (
        identityForm.wechat_unionid.trim() !== (detail.wechat_unionid ?? '')
      ) {
        payload.wechat_unionid = identityForm.wechat_unionid.trim()
      }
      const res = await updateUser(payload, proof.proof_token)
      if (!res.success) {
        setError(res.message || '更新失败')
        return
      }
      setIdentityMessage('身份标识已更新')
      await Promise.all([loadUserDetail(detail.id), reload()])
    } catch (err) {
      setError(AuthOperationError.from(err).message)
    } finally {
      setIdentitySaving(false)
    }
  }

  const clearUserIdentityBinding = async () => {
    if (!detail || !clearBindingTarget) return
    setError('')
    setIdentityMessage('')
    setIdentitySaving(true)
    try {
      const proof = await verification.requestVerification({
        scope: 'admin.user.binding.clear',
        context: { user_id: detail.id, binding_type: clearBindingTarget.type },
        title: `确认解绑${clearBindingTarget.label}`,
        description: `解绑用户 ${detail.username} 的 ${clearBindingTarget.label}。`,
      })
      if (!proof) return
      const res = await adminClearUserBinding(
        detail.id,
        clearBindingTarget.type,
        proof.proof_token
      )
      if (!res.success) {
        setError(res.message || '解绑失败')
        return
      }
      setIdentityMessage(`已解绑${clearBindingTarget.label}`)
      await Promise.all([loadUserDetail(detail.id), reload()])
    } catch (err) {
      setError(AuthOperationError.from(err).message)
    } finally {
      setIdentitySaving(false)
      setClearBindingTarget(null)
    }
  }

  const handleSidebarTabSelect = useCallback(
    (nextTab: SidebarTab) => {
      if (nextTab === 'usage') {
        setTab('usage')
        syncUsageUrl(usageFilters)
        return
      }
      if (tab === 'usage') {
        clearUsageUrlParams()
      }
      setTab(nextTab)
    },
    [tab, usageFilters]
  )

  const handleUsageFiltersChange = useCallback(
    (nextFilters: UsageStatsFilters) => {
      setUsageFilters(nextFilters)
      syncUsageUrl(nextFilters)
    },
    []
  )

  const jumpToUserUsage = useCallback((userId: number) => {
    const nextFilters: UsageStatsFilters = {
      ...DEFAULT_USAGE_FILTERS,
      range: 'all',
      user_ids: [String(userId)],
      include_system: false,
    }
    setUsageFilters(nextFilters)
    setTab('usage')
    syncUsageUrl(nextFilters)
  }, [])

  return (
    <TooltipProvider>
      <div className="flex min-h-screen bg-white [font-family:'Public_Sans_Variable',-apple-system,BlinkMacSystemFont,'SF_Pro_Text','PingFang_SC','Hiragino_Sans_GB','Microsoft_YaHei',sans-serif] text-[#0F172A] antialiased dark:bg-[#111317] dark:text-[#F4F6FA]">
        <aside className='hidden w-60 shrink-0 flex-col border-r border-[#E5E8F0] bg-[#F7F8FA] p-4 sm:flex dark:border-white/10 dark:bg-[#16181E]'>
          <div className='mb-5 flex items-center gap-2.5 px-2 py-1'>
            <img
              src='/whale-girl.png'
              alt=''
              className='size-7 rounded-lg shadow-2xs ring-1 ring-black/5'
            />
            <span className='text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-white'>
              小虎鲸管理后台
            </span>
          </div>
          <nav className='flex flex-col gap-1' aria-label='后台导航'>
            {SIDEBAR_TABS.map(({ key, label, icon: Icon }) => {
              const isActive =
                tab === key ||
                (key === 'users' &&
                  (tab === 'user-detail' || tab === 'user-logs'))
              return (
                <button
                  key={key}
                  type='button'
                  onClick={() => handleSidebarTabSelect(key)}
                  className={cn(
                    'flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-left text-[14px] transition-all',
                    isActive
                      ? 'bg-white font-semibold text-[#0F172A] shadow-[0_1px_2px_rgba(15,23,42,0.06)] ring-1 ring-[#E2E6EF] dark:bg-[#232732] dark:text-white dark:ring-white/10'
                      : 'font-medium text-[#475569] hover:bg-[#ECEFF4]/80 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/6 dark:hover:text-white'
                  )}
                >
                  <Icon
                    className={cn(
                      'size-4 shrink-0',
                      isActive
                        ? 'text-[#0F172A] dark:text-white'
                        : 'text-[#64748B] dark:text-[#94A3B8]'
                    )}
                    aria-hidden='true'
                  />
                  <span>{label}</span>
                </button>
              )
            })}
          </nav>
        </aside>

        <div className='flex min-w-0 flex-1 flex-col'>
          <header className='sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-[#E6E9F0] bg-white/90 px-4 backdrop-blur-md sm:px-8 dark:border-white/10 dark:bg-[#111317]/90'>
            <img
              src='/whale-girl.png'
              alt=''
              className='size-6 rounded-md sm:hidden'
            />
            <span className='text-[15px] font-semibold sm:hidden'>小虎鲸</span>
            <select
              aria-label='切换管理页面'
              value={
                SIDEBAR_TABS.some((item) => item.key === tab) ? tab : 'users'
              }
              onChange={(event) =>
                handleSidebarTabSelect(event.target.value as SidebarTab)
              }
              className='h-8 rounded-lg border border-[#DCE1EA] bg-white px-2.5 text-[13px] font-medium text-[#0F172A] sm:hidden dark:border-white/15 dark:bg-[#1B1E25] dark:text-white'
            >
              {SIDEBAR_TABS.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <h1 className='hidden text-[16px] font-semibold tracking-tight text-[#0F172A] sm:block dark:text-white'>
              {TAB_TITLES[tab]}
            </h1>
            <div className='ml-auto'>
              <a
                href='/dashboard/overview'
                className='inline-flex h-8 items-center rounded-lg border border-[#DCE1EA] bg-white px-3.5 text-[13px] font-medium text-[#334155] shadow-2xs transition-colors hover:border-[#CBD5E1] hover:bg-[#F5F6F9] hover:text-[#0F172A] dark:border-white/15 dark:bg-[#1B1E25] dark:text-slate-200 dark:hover:bg-[#242832]'
              >
                切换旧版
              </a>
            </div>
          </header>

          <main className='mx-auto w-full max-w-[1360px] min-w-0 flex-1 space-y-6 px-4 py-6 sm:px-8 sm:py-7'>
            {error ? (
              <div className='border-destructive/30 bg-destructive/5 text-destructive rounded-xl border px-4 py-2.5 text-[13px] font-medium'>
                {error}
              </div>
            ) : null}

            {tab === 'usage' ? (
              <UsageStatsPanel
                filters={usageFilters}
                onFiltersChange={handleUsageFiltersChange}
              />
            ) : null}

            {tab === 'platform' ? (
              <div className='space-y-6'>
                <LedgerHealthPanel
                  ledgerHealth={platform?.ledger_health}
                  auditCutoffAt={platform?.audit_cutoff_at}
                  hasEstimatedLegacyLogs={platform?.has_estimated_legacy_logs}
                  estimatedLegacyLogCount={platform?.estimated_legacy_log_count}
                />

                <Card
                  className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
                >
                  <CardHeader className='flex flex-row items-center justify-between border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                    <CardTitle className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                      平台 Key
                    </CardTitle>
                    <Button
                      size='sm'
                      className='h-9 rounded-lg bg-[#0F172A] px-3.5 text-[13px] font-medium text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
                      onClick={() => {
                        setKeyFormError('')
                        setEditingKey('new')
                        setKeyForm({
                          name: '',
                          base_url: 'https://api.deepseek.com',
                          key: '',
                          cost_ratio: '1',
                        })
                      }}
                    >
                      添加 Key
                    </Button>
                  </CardHeader>
                  <CardContent className='p-0'>
                    <Table>
                      <TableHeader className='bg-[#F8F9FB] dark:bg-white/4'>
                        <TableRow className='border-b border-[#E6E9F0] hover:bg-transparent dark:border-white/10'>
                          <TableHead className='h-11 px-6 text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            名称
                          </TableHead>
                          <TableHead className='h-11 text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            接口地址
                          </TableHead>
                          <TableHead className='h-11 text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            Key
                          </TableHead>
                          <TableHead className='h-11 text-right text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            成本系数
                          </TableHead>
                          <TableHead className='h-11 text-right text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            余额
                          </TableHead>
                          <TableHead className='h-11 pr-6 text-right text-[13px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                            操作
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {keys.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={6}
                              className='px-6 py-8 text-center text-[13px] text-[#64748B]'
                            >
                              还没有 Key
                            </TableCell>
                          </TableRow>
                        ) : (
                          keys.map((row) => (
                            <TableRow
                              key={row.id}
                              className='border-[#EDF0F5] dark:border-white/10'
                            >
                              <TableCell className='px-6 font-medium text-[#0F172A] dark:text-white'>
                                {row.name}
                              </TableCell>
                              <TableCell className='text-[13px] text-[#475569] dark:text-slate-300'>
                                {row.base_url}
                              </TableCell>
                              <TableCell className='font-mono text-[13px] text-[#334155] dark:text-slate-300'>
                                {row.key_masked}
                              </TableCell>
                              <TableCell className='text-right font-mono text-[13px] text-[#334155] tabular-nums dark:text-slate-200'>
                                {(row.cost_ratio ?? 1).toFixed(2)}×
                              </TableCell>
                              <TableCell className='text-right'>
                                {renderPlatformKeyBalance(row)}
                              </TableCell>
                              <TableCell className='pr-6 text-right'>
                                <div className='flex justify-end gap-1.5'>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='text-[13px] text-[#334155] hover:bg-[#F1F3F7] hover:text-[#0F172A]'
                                    onClick={() => {
                                      setKeyFormError('')
                                      setEditingKey(row)
                                      setKeyForm({
                                        name: row.name,
                                        base_url: row.base_url,
                                        key: '',
                                        cost_ratio: String(row.cost_ratio ?? 1),
                                      })
                                    }}
                                  >
                                    编辑
                                  </Button>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='text-destructive hover:bg-destructive/10 text-[13px]'
                                    onClick={() => setDeletingKey(row)}
                                  >
                                    删除
                                  </Button>
                                </div>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>

                {(() => {
                  const cashFlow = platform?.cash_flow
                  const pnl = platform?.pnl
                  const liability = platform?.balance_liability
                  const recon = platform?.reconciliation

                  const upstreamActualPaid =
                    cashFlow?.upstream_actual_paid_cny ?? 0
                  const upstreamCreditedFace =
                    cashFlow?.upstream_credited_face_cny ??
                    platform?.upstream_topped_up ??
                    0
                  const liveBalance =
                    recon?.upstream_live_balance_cny ??
                    platform?.upstream_balance ??
                    0
                  const netCashFlow = cashFlow?.net_cash_flow_cny ?? 0
                  const unsupportedChannels = recon?.unsupported_channels ?? []

                  const netUserCashIn =
                    cashFlow?.net_user_cash_in_cny ?? platform?.user_paid ?? 0
                  const businessPaidUsed = pnl?.business_paid_used_cny ?? 0
                  const businessGiftUsed = pnl?.business_gift_used_cny ?? 0
                  const userPaidBalance = liability?.user_paid_balance_cny ?? 0
                  const userGiftBalance =
                    liability?.user_gift_balance_cny ?? platform?.user_gift ?? 0

                  const businessActualCost = pnl?.business_actual_cost_cny ?? 0
                  const internalTotalCost =
                    pnl?.internal_total_actual_cost_cny ?? 0
                  const totalActualCost = businessActualCost + internalTotalCost
                  const realizedNetProfit =
                    pnl?.realized_net_profit_cny ?? platform?.net_profit ?? 0
                  const maxGiftCostExposure =
                    liability?.max_gift_cost_exposure_cny ?? 0

                  return (
                    <>
                      <section
                        className='space-y-4'
                        aria-labelledby='ledger-section-upstream'
                      >
                        <div className='flex flex-wrap items-center justify-between gap-2'>
                          <h2
                            id='ledger-section-upstream'
                            className='text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-white'
                          >
                            ① 上游资金与采购
                          </h2>
                          {recon && recon.unsupported_channel_count > 0 ? (
                            <span className='inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1 text-[12px] font-medium text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'>
                              <AlertTriangle
                                className='size-3.5 shrink-0'
                                aria-hidden='true'
                              />
                              <span>
                                {recon.unsupported_channel_count} 个渠道不支持自动查余（N/A）：
                                {unsupportedChannels
                                  .map((ch) => ch.channel_name)
                                  .join('、') || '见平台 Key 表'}
                              </span>
                            </span>
                          ) : null}
                        </div>
                        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-5'>
                          <StatCard
                            label='上游实际采购打款'
                            value={money(upstreamActualPaid)}
                            hint='按有效采购台账实际打款汇总'
                          />
                          <StatCard
                            label='上游到账面值'
                            value={money(upstreamCreditedFace)}
                            hint='含上游折扣/返点后的面值总额'
                          />
                          <StatCard
                            label='支持查余渠道实时余额'
                            value={
                              recon && !recon.reconciliation_available
                                ? 'N/A'
                                : money(liveBalance)
                            }
                            hint={
                              recon
                                ? `已汇总 ${recon.supported_channel_count} 个支持查余渠道`
                                : '仅汇总支持自动查余的上游渠道'
                            }
                          />
                          <StatCard
                            label='账面对账差异'
                            value={
                              recon && !recon.reconciliation_available
                                ? 'N/A'
                                : money(recon?.reconciliation_diff_cny ?? 0)
                            }
                            hint={
                              recon && !recon.reconciliation_available
                                ? '无支持查余渠道（N/A）'
                                : `理论余额 ${money(recon?.expected_upstream_balance_cny ?? 0)}`
                            }
                            tooltip={
                              <>
                                <div>
                                  公式：支持查余渠道实时余额 −（支持查余渠道到账面值 − 对应面值消耗）
                                </div>
                                {unsupportedChannels.length > 0 ? (
                                  <div className='text-amber-300'>
                                    已自动排除不支持查余渠道（
                                    {unsupportedChannels
                                      .map((ch) => ch.channel_name)
                                      .join('、')}
                                    ），不以 ¥0.00 误算差异。
                                  </div>
                                ) : null}
                              </>
                            }
                          />
                          <StatCard
                            label='平台净现金流'
                            value={money(netCashFlow)}
                            valueClassName={
                              netCashFlow < 0
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-emerald-700 dark:text-emerald-400'
                            }
                            hint='用户净实付充值 − 上游实际打款'
                          />
                        </div>

                        <ProcurementSection
                          channels={keys}
                          onMutated={reload}
                        />
                      </section>

                      <section
                        className='space-y-3'
                        aria-labelledby='ledger-section-user'
                      >
                        <h2
                          id='ledger-section-user'
                          className='text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-white'
                        >
                          ② 用户资金与负债
                        </h2>
                        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-5'>
                          <StatCard
                            label='用户净实付充值'
                            value={money(netUserCashIn)}
                            hint='线上 + 卡密实付 + 线下补单 − 退款'
                            tooltip={
                              <div className='space-y-0.5 tabular-nums'>
                                <div>
                                  线上充值：{money(cashFlow?.user_topup_cny ?? 0)}
                                </div>
                                <div>
                                  卡密实付：
                                  {money(cashFlow?.redemption_paid_cny ?? 0)}
                                </div>
                                <div>
                                  线下补单：
                                  {money(cashFlow?.offline_topup_cny ?? 0)}
                                </div>
                                <div>
                                  现金退款：−
                                  {money(cashFlow?.cash_refund_cny ?? 0)}
                                </div>
                              </div>
                            }
                          />
                          <StatCard
                            label='用户现金消耗'
                            value={money(businessPaidUsed)}
                            hint='来自用户实付钱包的 API 消耗'
                          />
                          <StatCard
                            label='用户赠金消耗'
                            value={money(businessGiftUsed)}
                            hint='来自用户赠金钱包的 API 消耗'
                          />
                          <StatCard
                            label='真实预收款余额'
                            value={money(userPaidBalance)}
                            hint='用户实付钱包尚未消耗的负债'
                          />
                          <StatCard
                            label='未消耗赠金余额'
                            value={money(userGiftBalance)}
                            hint={`累计发放 ${money(liability?.gift_granted_total_cny ?? 0)} · 已过期回收 ${money(liability?.gift_reclaimed_total_cny ?? 0)} · 已人工回收 ${money(liability?.gift_revoked_total_cny ?? 0)}`}
                          />
                        </div>
                      </section>

                      <section
                        className='space-y-3'
                        aria-labelledby='ledger-section-pnl'
                      >
                        <h2
                          id='ledger-section-pnl'
                          className='text-[15px] font-semibold tracking-tight text-[#0F172A] dark:text-white'
                        >
                          ③ 经营损益与风险
                        </h2>
                        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
                          <StatCard
                            label='已确认现金营收'
                            value={money(businessPaidUsed)}
                            hint='仅统计用户现金消耗（不含赠金）'
                          />
                          <StatCard
                            label='上游真实成本'
                            value={money(totalActualCost)}
                            hint={`业务上游成本 ${money(businessActualCost)} + 系统/内部成本 ${money(internalTotalCost)}`}
                            tooltip={
                              <div className='space-y-0.5 tabular-nums'>
                                <div>
                                  业务上游面值成本：
                                  {money(pnl?.business_base_cost_cny ?? 0)}
                                </div>
                                <div>
                                  业务上游实际成本：
                                  {money(businessActualCost)}
                                </div>
                                <div>
                                  管理员内部成本：
                                  {money(pnl?.internal_admin_cost_cny ?? 0)}
                                </div>
                                <div>
                                  系统测速成本：
                                  {money(pnl?.system_test_cost_cny ?? 0)}
                                </div>
                                <div>
                                  系统功能成本：
                                  {money(pnl?.system_feature_cost_cny ?? 0)}
                                </div>
                              </div>
                            }
                          />
                          <StatCard
                            label='已实现净利润'
                            value={money(realizedNetProfit)}
                            valueClassName={
                              realizedNetProfit < 0
                                ? 'text-destructive'
                                : 'text-emerald-700 dark:text-emerald-400'
                            }
                            hint={`经营毛利 ${money(pnl?.gross_profit_cny ?? platform?.gross_profit ?? 0)} · 未消耗/过期赠金不扣利润`}
                            tooltip={
                              <div className='space-y-1'>
                                <div>
                                  公式一：已确认现金营收 − 业务上游成本 − 系统/内部成本
                                </div>
                                <div>
                                  公式二：经营毛利（{money(pnl?.gross_profit_cny ?? 0)}）− 用户赠金消耗（{money(businessGiftUsed)}）− 系统/内部成本（{money(internalTotalCost)}）
                                </div>
                                <div>
                                  说明：未消耗、已过期或已回收的赠金不会产生上游成本，不扣减净利润。
                                </div>
                              </div>
                            }
                          />
                          <StatCard
                            label='赠金最大潜在成本敞口'
                            value={money(maxGiftCostExposure)}
                            hint={`若全部消耗的最大预估成本（按倍率 ${liability?.default_group_ratio ?? settings.group_ratio} 折算）；过期未用则实际成本为 ¥0`}
                            tooltip={
                              <div className='space-y-1'>
                                <div>
                                  计算方式：未消耗赠金余额 ÷ max(默认分组倍率, 1.0)
                                </div>
                                <div>
                                  仅为最大潜在风险敞口提示，不计入当期损益；若赠金过期未用，实际成本为 ¥0。
                                </div>
                              </div>
                            }
                          />
                        </div>
                      </section>
                    </>
                  )
                })()}
              </div>
            ) : null}

            {tab === 'users' ? (
              <Card
                className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
              >
                <div className='flex flex-wrap items-center justify-between gap-3 border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-5 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                  <Input
                    className='h-9 max-w-md border-[#DCE1EA] bg-white text-[13px] shadow-2xs dark:border-white/15 dark:bg-[#232732]'
                    placeholder='按用户名、手机号、Authing ID 或 UnionID 筛选…'
                    value={userFilter}
                    onChange={(event) => setUserFilter(event.target.value)}
                  />
                  <span className='rounded-lg border border-[#E2E6EF] bg-white px-3 py-1 text-[13px] font-medium text-[#475569] tabular-nums dark:border-white/10 dark:bg-[#232732] dark:text-slate-300'>
                    共 {userTotal} 位用户
                  </span>
                </div>
                <CardContent className='p-0'>
                  <div className='overflow-x-auto'>
                    <table
                      className='w-full caption-bottom text-[14px]'
                      style={{ tableLayout: 'fixed' }}
                    >
                      <colgroup>
                        {USER_COLUMNS.map((col, index) => (
                          <col
                            key={col.label}
                            style={{ width: colWidths[index] }}
                          />
                        ))}
                      </colgroup>
                      <TableHeader className='bg-[#F8F9FB] dark:bg-white/4'>
                        <TableRow className='border-b border-[#E6E9F0] hover:bg-transparent dark:border-white/10'>
                          {USER_COLUMNS.map((col, index) => {
                            const isActive =
                              Boolean(col.sortKey) && userSortBy === col.sortKey
                            const ariaSort = getAriaSort(
                              isActive,
                              userSortOrder
                            )
                            return (
                              <TableHead
                                key={col.label}
                                aria-sort={col.sortKey ? ariaSort : undefined}
                                className={
                                  index === 0
                                    ? 'relative h-11 border-r border-[#EAEEF4] text-center text-[13px] font-semibold text-[#475569] dark:border-white/10 dark:text-[#94A3B8]'
                                    : 'relative h-11 border-r border-[#EAEEF4] text-center text-[13px] font-semibold text-[#475569] last:border-r-0 dark:border-white/10 dark:text-[#94A3B8]'
                                }
                              >
                                {renderUserColumnHeader(
                                  col,
                                  isActive,
                                  userSortOrder,
                                  toggleUserSort
                                )}
                                {index < USER_COLUMNS.length - 1 ? (
                                  <span
                                    className='hover:bg-primary absolute top-0 right-0 h-full w-0.5 cursor-col-resize bg-[#E2E6EF] transition-colors select-none dark:bg-white/10'
                                    onMouseDown={(event) => {
                                      event.preventDefault()
                                      const startX = event.clientX
                                      const startWidth = colWidths[index]
                                      const onMove = (
                                        moveEvent: MouseEvent
                                      ) => {
                                        const next = Math.max(
                                          80,
                                          startWidth +
                                            moveEvent.clientX -
                                            startX
                                        )
                                        setColWidths((current) =>
                                          current.map((value, position) =>
                                            position === index ? next : value
                                          )
                                        )
                                      }
                                      const onUp = () => {
                                        window.removeEventListener(
                                          'mousemove',
                                          onMove
                                        )
                                        window.removeEventListener(
                                          'mouseup',
                                          onUp
                                        )
                                      }
                                      window.addEventListener(
                                        'mousemove',
                                        onMove
                                      )
                                      window.addEventListener('mouseup', onUp)
                                    }}
                                  />
                                ) : null}
                              </TableHead>
                            )
                          })}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredUsers.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={USER_COLUMNS.length}
                              className='py-8 text-center text-[13px] text-[#64748B]'
                            >
                              还没有用户
                            </TableCell>
                          </TableRow>
                        ) : (
                          filteredUsers.map((row) => (
                            <TableRow
                              key={row.id}
                              className='border-[#EDF0F5] dark:border-white/10'
                            >
                              <TableCell className='truncate text-center'>
                                <button
                                  type='button'
                                  className='font-medium text-[#0F172A] underline-offset-4 hover:text-[#2563EB] hover:underline dark:text-slate-100'
                                  onClick={async () => {
                                    await loadUserDetail(row.id)
                                    setTab('user-detail')
                                  }}
                                >
                                  {row.username}
                                </button>
                              </TableCell>
                              <TableCell className='text-left text-[13px]'>
                                {row.phone ||
                                row.authing_id ||
                                row.wechat_unionid ? (
                                  <div className='space-y-0.5'>
                                    {row.phone ? (
                                      <div
                                        className='truncate font-mono font-medium text-[#1E293B] dark:text-slate-200'
                                        title={row.phone}
                                      >
                                        {row.phone}
                                      </div>
                                    ) : null}
                                    {row.authing_id ? (
                                      <div
                                        className='truncate text-[#526075] dark:text-[#94A3B8]'
                                        title={row.authing_id}
                                      >
                                        Authing: {row.authing_id}
                                      </div>
                                    ) : null}
                                    {row.wechat_unionid ? (
                                      <div
                                        className='truncate text-[#526075] dark:text-[#94A3B8]'
                                        title={row.wechat_unionid}
                                      >
                                        UnionID: {row.wechat_unionid}
                                      </div>
                                    ) : null}
                                  </div>
                                ) : (
                                  <span className='block text-center text-[#94A3B8]'>
                                    —
                                  </span>
                                )}
                              </TableCell>
                              <TableCell className='text-center tabular-nums'>
                                {money(row.topped_up)}
                              </TableCell>
                              <TableCell className='text-center font-medium text-[#0F172A] tabular-nums dark:text-slate-100'>
                                {money(paidBalanceOf(row))}
                              </TableCell>
                              <TableCell className='text-center text-[#475569] tabular-nums dark:text-slate-300'>
                                {money(giftBalanceOf(row))}
                              </TableCell>
                              <TableCell className='text-center tabular-nums'>
                                {money(row.used)}
                              </TableCell>
                              <TableCell className='text-center tabular-nums'>
                                <button
                                  type='button'
                                  className='cursor-pointer font-semibold text-[#2563EB] underline-offset-4 hover:underline dark:text-blue-400'
                                  onClick={() => jumpToUserUsage(row.id)}
                                >
                                  {formatNumber(
                                    row.api_call_count ?? 0,
                                    'zh-CN'
                                  )}
                                </button>
                              </TableCell>
                              <TableCell className='text-center font-semibold tabular-nums'>
                                {money(row.balance)}
                              </TableCell>
                              <TableCell className='text-center text-[13px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
                                {formatCreatedAt(row.created_at)}
                              </TableCell>
                              <TableCell className='text-center'>
                                <div className='flex items-center justify-center gap-1'>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='h-7 px-2 text-[12.5px] font-medium text-[#2563EB] hover:bg-blue-50 hover:text-[#1D4ED8] dark:text-blue-400 dark:hover:bg-blue-950/40'
                                    onClick={() => setAdjustingUser(row)}
                                  >
                                    调账
                                  </Button>
                                  <Button
                                    size='sm'
                                    variant='ghost'
                                    className='h-7 px-2 text-[12.5px] text-[#334155] hover:bg-[#F1F3F7] hover:text-[#0F172A]'
                                    onClick={() => {
                                      window.location.href = `/lite?tab=user-logs&user_id=${row.id}&name=${encodeURIComponent(row.username)}`
                                    }}
                                  >
                                    聊天记录
                                  </Button>
                                </div>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </table>
                  </div>
                  {totalPages > 1 ? (
                    <div className='flex items-center justify-between border-t border-[#E6E9F0] bg-[#F8F9FB] px-5 py-3 text-[13px] dark:border-white/10 dark:bg-[#1B1E25]/60'>
                      <span className='font-medium text-[#526075] dark:text-[#94A3B8]'>
                        第 {userPage} / {totalPages} 页
                      </span>
                      <div className='flex items-center gap-2'>
                        <Button
                          size='sm'
                          variant='outline'
                          className='h-8 border-[#DCE1EA] bg-white text-[13px]'
                          disabled={userPage <= 1}
                          onClick={() =>
                            setUserPage((current) => Math.max(1, current - 1))
                          }
                        >
                          上一页
                        </Button>
                        <Button
                          size='sm'
                          variant='outline'
                          className='h-8 border-[#DCE1EA] bg-white text-[13px]'
                          disabled={userPage >= totalPages}
                          onClick={() =>
                            setUserPage((current) =>
                              Math.min(totalPages, current + 1)
                            )
                          }
                        >
                          下一页
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            ) : null}

            <Dialog
              open={Boolean(editingKey)}
              onOpenChange={(open) => {
                if (!open) {
                  setEditingKey(null)
                  setKeyFormError('')
                }
              }}
              title={editingKey === 'new' ? '添加 Key' : '编辑 Key'}
              contentClassName='sm:max-w-md'
              footer={
                <>
                  <Button
                    type='button'
                    variant='outline'
                    onClick={() => {
                      setEditingKey(null)
                      setKeyFormError('')
                    }}
                  >
                    取消
                  </Button>
                  <Button type='button' onClick={() => void saveKey()}>
                    保存
                  </Button>
                </>
              }
            >
              <div className='space-y-3.5'>
                <div className='space-y-1.5'>
                  <Label htmlFor='platform-key-name'>名称</Label>
                  <Input
                    id='platform-key-name'
                    placeholder='名称'
                    value={keyForm.name}
                    onChange={(event) =>
                      setKeyForm({ ...keyForm, name: event.target.value })
                    }
                  />
                </div>
                <div className='space-y-1.5'>
                  <Label htmlFor='platform-key-base-url'>接口地址</Label>
                  <Input
                    id='platform-key-base-url'
                    placeholder='接口地址'
                    value={keyForm.base_url}
                    onChange={(event) =>
                      setKeyForm({ ...keyForm, base_url: event.target.value })
                    }
                  />
                </div>
                <div className='space-y-1.5'>
                  <Label htmlFor='platform-key-secret'>Key</Label>
                  <Input
                    id='platform-key-secret'
                    placeholder={
                      editingKey === 'new' ? 'Key（sk-...）' : '留空则不修改'
                    }
                    value={keyForm.key}
                    onChange={(event) =>
                      setKeyForm({ ...keyForm, key: event.target.value })
                    }
                  />
                </div>
                <div className='space-y-1.5'>
                  <Label htmlFor='platform-key-cost-ratio'>
                    成本系数 (cost_ratio)
                  </Label>
                  <Input
                    id='platform-key-cost-ratio'
                    type='number'
                    step='0.01'
                    min='0'
                    max='100'
                    placeholder='默认 1.0，支持 0（免费渠道）'
                    value={keyForm.cost_ratio}
                    onChange={(event) => {
                      setKeyForm({ ...keyForm, cost_ratio: event.target.value })
                      setKeyFormError('')
                    }}
                  />
                  <p className='text-[12px] text-[#64748B]'>
                    实际采购成本 = 上游面值成本 × 成本系数（例如 8 折填 0.8，免费额度填 0）。
                  </p>
                </div>
                {keyFormError ? (
                  <div className='text-destructive text-[13px] font-medium'>
                    {keyFormError}
                  </div>
                ) : null}
              </div>
            </Dialog>

            {tab === 'user-detail' ? (
              <Card
                className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
              >
                <CardHeader className='flex flex-row items-center justify-between border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                  <CardTitle className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                    {detail?.username ?? '用户'} 的资料
                  </CardTitle>
                  <Button
                    size='sm'
                    variant='outline'
                    className='h-8 border-[#DCE1EA] bg-white text-[13px]'
                    onClick={() => setTab('users')}
                  >
                    返回用户列表
                  </Button>
                </CardHeader>
                <CardContent className='space-y-6 p-6'>
                  {detail ? (
                    <>
                      <div className='grid grid-cols-2 gap-3 text-[14px] sm:grid-cols-4'>
                        {[
                          ['用户名', detail.username],
                          ['显示名', detail.display_name || '—'],
                          ['邮箱', detail.email || '—'],
                          ['手机号', detail.phone || '—'],
                          ['Authing ID', detail.authing_id || '—'],
                          ['微信 UnionID', detail.wechat_unionid || '—'],
                          ['微信 OpenID', detail.wechat_id || '—'],
                          ['注册方式', detail.register_type],
                          ['角色', detail.role >= 100 ? '管理员' : '普通用户'],
                          ['状态', detail.status === 1 ? '正常' : '已禁用'],
                          ['分组', detail.group || 'default'],
                          [
                            '注册时间',
                            new Date(detail.created_at * 1000).toLocaleString(
                              'zh-CN'
                            ),
                          ],
                          [
                            '最近登录',
                            detail.last_login_at
                              ? new Date(
                                  detail.last_login_at * 1000
                                ).toLocaleString('zh-CN')
                              : '—',
                          ],
                          ['余额', money(detail.quota)],
                          ['已消耗', money(detail.used)],
                          ['请求次数', String(detail.request_count)],
                        ].map(([label, value]) => (
                          <div
                            key={label}
                            className='rounded-xl border border-[#E5E8F0] bg-[#F5F6F9] px-3.5 py-3 dark:border-white/10 dark:bg-[#1B1E25]'
                          >
                            <div className='text-[12.5px] font-medium text-[#526075] dark:text-[#94A3B8]'>
                              {label}
                            </div>
                            <div className='mt-1 font-medium break-words text-[#0F172A] tabular-nums dark:text-white'>
                              {value}
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className='space-y-3.5 rounded-2xl border border-[#E5E8F0] bg-[#F5F6F9] p-4.5 dark:border-white/10 dark:bg-[#1B1E25]'>
                        <div className='flex items-center justify-between'>
                          <div className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                            身份与绑定管理
                          </div>
                          {identityMessage ? (
                            <span className='text-[13px] font-medium text-emerald-600 dark:text-emerald-400'>
                              {identityMessage}
                            </span>
                          ) : null}
                        </div>
                        <div className='grid gap-3.5 sm:grid-cols-3'>
                          <div className='space-y-1.5'>
                            <div className='flex items-center justify-between text-[13px]'>
                              <span className='font-medium text-[#475569] dark:text-[#94A3B8]'>
                                手机号
                              </span>
                              {detail.phone ? (
                                <button
                                  type='button'
                                  className='text-destructive font-medium hover:underline'
                                  onClick={() =>
                                    setClearBindingTarget({
                                      type: 'phone',
                                      label: '手机号',
                                    })
                                  }
                                >
                                  解绑
                                </button>
                              ) : null}
                            </div>
                            <Input
                              className='h-9 border-[#DCE1EA] bg-white text-[13px] dark:border-white/15 dark:bg-[#232732]'
                              placeholder='例如 +8613800138000（留空可清空）'
                              value={identityForm.phone}
                              onChange={(event) =>
                                setIdentityForm({
                                  ...identityForm,
                                  phone: event.target.value,
                                })
                              }
                            />
                          </div>
                          <div className='space-y-1.5'>
                            <div className='flex items-center justify-between text-[13px]'>
                              <span className='font-medium text-[#475569] dark:text-[#94A3B8]'>
                                Authing ID
                              </span>
                              {detail.authing_id ? (
                                <button
                                  type='button'
                                  className='text-destructive font-medium hover:underline'
                                  onClick={() =>
                                    setClearBindingTarget({
                                      type: 'authing',
                                      label: 'Authing',
                                    })
                                  }
                                >
                                  解绑
                                </button>
                              ) : null}
                            </div>
                            <Input
                              className='h-9 border-[#DCE1EA] bg-white text-[13px] dark:border-white/15 dark:bg-[#232732]'
                              placeholder='Authing sub（留空可清空）'
                              value={identityForm.authing_id}
                              onChange={(event) =>
                                setIdentityForm({
                                  ...identityForm,
                                  authing_id: event.target.value,
                                })
                              }
                            />
                          </div>
                          <div className='space-y-1.5'>
                            <div className='flex items-center justify-between text-[13px]'>
                              <span className='font-medium text-[#475569] dark:text-[#94A3B8]'>
                                微信 UnionID
                              </span>
                              {detail.wechat_unionid ? (
                                <button
                                  type='button'
                                  className='text-destructive font-medium hover:underline'
                                  onClick={() =>
                                    setClearBindingTarget({
                                      type: 'wechat_unionid',
                                      label: '微信 UnionID',
                                    })
                                  }
                                >
                                  解绑
                                </button>
                              ) : null}
                            </div>
                            <Input
                              className='h-9 border-[#DCE1EA] bg-white text-[13px] dark:border-white/15 dark:bg-[#232732]'
                              placeholder='微信 UnionID（留空可清空）'
                              value={identityForm.wechat_unionid}
                              onChange={(event) =>
                                setIdentityForm({
                                  ...identityForm,
                                  wechat_unionid: event.target.value,
                                })
                              }
                            />
                          </div>
                        </div>
                        <div className='flex items-center justify-between gap-2 pt-1'>
                          <span className='text-[13px] text-[#526075] dark:text-[#94A3B8]'>
                            修改或解绑登录标识需要通过管理员安全验证。
                          </span>
                          <Button
                            size='sm'
                            className='h-9 rounded-lg bg-[#0F172A] px-4 text-[13px] font-medium text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
                            disabled={!identityChanged || identitySaving}
                            onClick={() => void saveUserIdentities()}
                          >
                            {identitySaving ? '保存中…' : '保存身份信息'}
                          </Button>
                        </div>
                      </div>
                      <div>
                        <div className='mb-3 text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                          操作记录
                        </div>
                        <div className='max-h-80 space-y-2.5 overflow-y-auto text-[13px]'>
                          {detail.audits.length === 0 ? (
                            <p className='text-[#64748B]'>没有记录</p>
                          ) : (
                            withOccurrenceKeys(
                              detail.audits,
                              (audit) => `${audit.created_at}:${audit.action}`
                            ).map(({ item, key }) => (
                              <div
                                key={key}
                                className='flex gap-3 border-b border-[#EAEEF4] pb-2.5 dark:border-white/10'
                              >
                                <span className='w-44 shrink-0 text-[#526075] tabular-nums dark:text-[#94A3B8]'>
                                  {new Date(
                                    item.created_at * 1000
                                  ).toLocaleString('zh-CN')}
                                </span>
                                <span className='w-44 shrink-0 font-mono text-[#334155] dark:text-slate-300'>
                                  {item.action || '—'}
                                </span>
                                <span className='break-words text-[#0F172A] dark:text-slate-100'>
                                  {item.content || '—'}
                                </span>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </>
                  ) : (
                    <p className='text-[14px] text-[#64748B]'>加载中…</p>
                  )}
                </CardContent>
              </Card>
            ) : null}

            {tab === 'user-logs' ? (
              <Card
                className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
              >
                <CardHeader className='flex flex-row items-center justify-between border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                  <CardTitle className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                    {logUserName || `用户 ${logUserId}`} 的聊天记录
                  </CardTitle>
                  <Button
                    size='sm'
                    variant='outline'
                    className='h-8 border-[#DCE1EA] bg-white text-[13px]'
                    onClick={() => {
                      setLogUserId(null)
                      setLogUserName('')
                      setTab('users')
                    }}
                  >
                    返回用户列表
                  </Button>
                </CardHeader>
                <CardContent className='p-6'>
                  {chatLogs.length === 0 ? (
                    <p className='text-[14px] text-[#64748B]'>
                      没有记录。可能是「记录聊天内容」没开，或这位用户还没有对话。
                    </p>
                  ) : (
                    <div className='space-y-4'>
                      {chatLogs.map((row) => (
                        <div
                          key={row.id}
                          className='rounded-2xl border border-[#E5E8F0] bg-[#F5F6F9] p-4 dark:border-white/10 dark:bg-[#1B1E25]'
                        >
                          <div className='mb-3 flex justify-between text-[13px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
                            <span>
                              {new Date(row.created_at * 1000).toLocaleString(
                                'zh-CN'
                              )}
                            </span>
                            <span className='font-medium'>
                              {row.model_name} · {money(row.cost)}
                            </span>
                          </div>
                          <div className='space-y-2.5 text-[14px] leading-relaxed'>
                            {parseMessages(row.content).map(
                              ({ item: message, key }) => (
                                <div
                                  key={key}
                                  className={
                                    message.role === 'assistant'
                                      ? 'flex items-start gap-2.5'
                                      : 'flex items-start justify-end gap-2.5'
                                  }
                                >
                                  {message.role === 'assistant' ? (
                                    <span className='w-12 shrink-0 pt-2 text-[12.5px] font-medium text-[#526075] dark:text-[#94A3B8]'>
                                      小虎鲸
                                    </span>
                                  ) : null}
                                  <div
                                    className={
                                      message.role === 'assistant'
                                        ? 'max-w-[72%] rounded-xl border border-[#E2E6EF] bg-white px-3.5 py-2.5 break-words whitespace-pre-wrap text-[#0F172A] shadow-2xs dark:border-white/10 dark:bg-[#242832] dark:text-slate-100'
                                        : 'max-w-[72%] rounded-xl bg-[#0F172A] px-3.5 py-2.5 break-words whitespace-pre-wrap text-white dark:bg-blue-600'
                                    }
                                  >
                                    {message.content}
                                  </div>
                                  {message.role === 'assistant' ? null : (
                                    <span className='w-12 shrink-0 pt-2 text-[12.5px] font-medium text-[#526075] dark:text-[#94A3B8]'>
                                      你
                                    </span>
                                  )}
                                </div>
                              )
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            ) : null}

            {tab === 'logs' ? (
              <Card
                className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
              >
                <CardHeader className='flex flex-row items-center justify-between border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                  <CardTitle className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                    最近 50 条对话
                  </CardTitle>
                  <select
                    className='h-9 rounded-lg border border-[#DCE1EA] bg-white px-3 text-[13px] font-medium text-[#1E293B] shadow-2xs dark:border-white/15 dark:bg-[#232732] dark:text-slate-100'
                    value={logUserId ?? ''}
                    onChange={(event) => {
                      const value = event.target.value
                      setLogUserId(value ? Number(value) : null)
                    }}
                  >
                    <option value=''>全部用户</option>
                    {filteredUsers.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.username}
                      </option>
                    ))}
                  </select>
                </CardHeader>
                <CardContent className='p-0'>
                  {settings.log_chat_content ? null : (
                    <p className='border-b border-[#EAEEF4] bg-[#F8F9FB] px-6 py-3 text-[13px] text-[#526075] dark:border-white/10 dark:bg-white/4 dark:text-[#94A3B8]'>
                      当前没有记录聊天内容。到「设置」里打开「记录聊天内容」。
                    </p>
                  )}
                  <div className='overflow-x-auto'>
                    <table
                      className='w-full caption-bottom text-[14px]'
                      style={{ tableLayout: 'fixed' }}
                    >
                      <colgroup>
                        {LOG_COLUMNS.map((label, index) => (
                          <col
                            key={label}
                            style={{ width: logColWidths[index] }}
                          />
                        ))}
                      </colgroup>
                      <TableHeader className='bg-[#F8F9FB] dark:bg-white/4'>
                        <TableRow className='border-b border-[#E6E9F0] hover:bg-transparent dark:border-white/10'>
                          {LOG_COLUMNS.map((label, index) => (
                            <TableHead
                              key={label}
                              className='relative h-11 border-r border-[#EAEEF4] text-[13px] font-semibold text-[#475569] last:border-r-0 dark:border-white/10 dark:text-[#94A3B8]'
                            >
                              {label}
                              {index < LOG_COLUMNS.length - 1 ? (
                                <span
                                  className='hover:bg-primary absolute top-0 right-0 h-full w-0.5 cursor-col-resize bg-[#E2E6EF] transition-colors select-none dark:bg-white/10'
                                  onMouseDown={(event) => {
                                    event.preventDefault()
                                    const startX = event.clientX
                                    const startWidth = logColWidths[index]
                                    const onMove = (moveEvent: MouseEvent) => {
                                      const next = Math.max(
                                        70,
                                        startWidth + moveEvent.clientX - startX
                                      )
                                      setLogColWidths((current) =>
                                        current.map((value, position) =>
                                          position === index ? next : value
                                        )
                                      )
                                    }
                                    const onUp = () => {
                                      window.removeEventListener(
                                        'mousemove',
                                        onMove
                                      )
                                      window.removeEventListener(
                                        'mouseup',
                                        onUp
                                      )
                                    }
                                    window.addEventListener('mousemove', onMove)
                                    window.addEventListener('mouseup', onUp)
                                  }}
                                />
                              ) : null}
                            </TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {chatLogs.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={5}
                              className='py-8 text-center text-[13px] text-[#64748B]'
                            >
                              还没有日志
                            </TableCell>
                          </TableRow>
                        ) : (
                          chatLogs.map((row) => (
                            <TableRow
                              key={row.id}
                              className='border-[#EDF0F5] dark:border-white/10'
                            >
                              <TableCell className='text-[13px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
                                {new Date(row.created_at * 1000).toLocaleString(
                                  'zh-CN'
                                )}
                              </TableCell>
                              <TableCell className='font-medium text-[#0F172A] dark:text-slate-100'>
                                {row.username || row.user_id}
                              </TableCell>
                              <TableCell className='text-[13px] text-[#334155] dark:text-slate-300'>
                                {row.model_name}
                              </TableCell>
                              <TableCell className='text-[13px] font-semibold tabular-nums'>
                                {money(row.cost)}
                              </TableCell>
                              <TableCell className='text-[13px] leading-relaxed'>
                                <div className='space-y-1'>
                                  {parseMessages(row.content).map(
                                    ({ item: message, key }) => (
                                      <div key={key} className='flex gap-1.5'>
                                        <span className='shrink-0 font-medium text-[#526075] dark:text-[#94A3B8]'>
                                          {message.role === 'assistant'
                                            ? '小虎鲸：'
                                            : '你：'}
                                        </span>
                                        <span className='break-words text-[#1E293B] dark:text-slate-200'>
                                          {message.content}
                                        </span>
                                      </div>
                                    )
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </table>
                  </div>
                </CardContent>
              </Card>
            ) : null}

            {tab === 'settings' ? (
              <Card
                className={cn(
                  LITE_ADMIN_ELEVATED_CARD_CLASS,
                  'max-w-2xl gap-0 py-0'
                )}
              >
                <CardHeader className='border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
                  <CardTitle className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                    平台设置
                  </CardTitle>
                </CardHeader>
                <CardContent className='space-y-5 p-6'>
                  <div className='space-y-2'>
                    <div className='text-[14px] font-medium text-[#1E293B] dark:text-slate-200'>
                      新注册用户赠金（元）
                    </div>
                    <Input
                      className='h-10 border-[#DCE1EA] bg-white text-[14px] dark:border-white/15 dark:bg-[#232732]'
                      value={giftInput}
                      inputMode='decimal'
                      onChange={(event) => setGiftInput(event.target.value)}
                    />
                  </div>
                  <div className='space-y-2'>
                    <div className='text-[14px] font-medium text-[#1E293B] dark:text-slate-200'>
                      用户消耗倍率
                    </div>
                    <Input
                      className='h-10 border-[#DCE1EA] bg-white text-[14px] dark:border-white/15 dark:bg-[#232732]'
                      value={ratioInput}
                      inputMode='decimal'
                      onChange={(event) => setRatioInput(event.target.value)}
                    />
                    <div className='text-[13px] text-[#526075] dark:text-[#94A3B8]'>
                      官方成本 1 元，用户扣 {ratioInput || '—'} 元
                    </div>
                  </div>
                  {message ? (
                    <div className='text-[13px] font-medium text-emerald-600 dark:text-emerald-400'>
                      {message}
                    </div>
                  ) : null}
                  <Button
                    className='h-9 rounded-lg bg-[#0F172A] px-5 text-[13px] font-medium text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
                    onClick={saveSettings}
                    disabled={saving}
                  >
                    {saving ? '保存中…' : '保存'}
                  </Button>
                  <div className='space-y-2.5 rounded-2xl border border-[#E5E8F0] bg-[#F5F6F9] p-4.5 text-[14px] dark:border-white/10 dark:bg-[#1B1E25]'>
                    <div className='text-[15px] font-semibold text-[#0F172A] dark:text-white'>
                      充值收款信息
                    </div>
                    {payment ? (
                      <>
                        <div className='flex justify-between gap-4'>
                          <span className='text-[#526075] dark:text-[#94A3B8]'>
                            易支付
                          </span>
                          <span className='font-medium text-[#0F172A] dark:text-white'>
                            {payment.epay.enabled
                              ? `${payment.epay.pay_address || '未填网关'} · 商户 ${payment.epay.merchant_id}`
                              : '未启用'}
                          </span>
                        </div>
                        <div className='flex justify-between gap-4'>
                          <span className='text-[#526075] dark:text-[#94A3B8]'>
                            Stripe
                          </span>
                          <span className='font-medium text-[#0F172A] dark:text-white'>
                            {payment.stripe.enabled
                              ? `已配置${payment.stripe.webhook_secret_set ? '（含回调密钥）' : ''}`
                              : '未启用'}
                          </span>
                        </div>
                        <div className='flex justify-between gap-4'>
                          <span className='text-[#526075] dark:text-[#94A3B8]'>
                            充值单价
                          </span>
                          <span className='font-medium text-[#0F172A] tabular-nums dark:text-white'>
                            ¥{payment.price} / 元额度（参考汇率 1 USD = ¥
                            {payment.usd_rate}）
                          </span>
                        </div>
                        <div className='flex justify-between gap-4'>
                          <span className='text-[#526075] dark:text-[#94A3B8]'>
                            最低充值
                          </span>
                          <span className='font-medium text-[#0F172A] tabular-nums dark:text-white'>
                            ¥{payment.min_top_up}
                          </span>
                        </div>
                        <p className='pt-1 text-[13px] text-[#526075] dark:text-[#94A3B8]'>
                          密钥只显示是否配置。收款账户归谁，取决于开通商户时用的主体。
                        </p>
                      </>
                    ) : (
                      <p className='text-[13px] text-[#64748B]'>读取中…</p>
                    )}
                  </div>

                  <div className='text-[13px] text-[#526075] dark:text-[#94A3B8]'>
                    当前生效值：赠金 {money(settings.new_user_gift)}／倍率{' '}
                    {settings.group_ratio}
                  </div>
                </CardContent>
              </Card>
            ) : null}
          </main>
        </div>
        <WalletAdjustDialog
          open={Boolean(adjustingUser)}
          user={adjustingUser}
          onOpenChange={(open) => {
            if (!open) setAdjustingUser(null)
          }}
          onAdjusted={reload}
        />
        <ConfirmDialog
          open={Boolean(deletingKey)}
          onOpenChange={(open) => {
            if (!open) setDeletingKey(null)
          }}
          title='删除平台 Key'
          desc={`确认删除平台 Key「${deletingKey?.name ?? ''}」吗？`}
          confirmText='确认删除'
          cancelBtnText='取消'
          destructive
          handleConfirm={() => void confirmRemoveKey()}
        />
        <ConfirmDialog
          open={Boolean(clearBindingTarget) && !verification.isActive}
          onOpenChange={(open) => !open && setClearBindingTarget(null)}
          title={`解绑${clearBindingTarget?.label ?? ''}`}
          desc={`确认解除用户「${detail?.username ?? ''}」的 ${clearBindingTarget?.label ?? ''} 绑定吗？`}
          confirmText='确认解绑'
          destructive
          handleConfirm={clearUserIdentityBinding}
          isLoading={identitySaving}
        />
        <SecureVerificationDialog {...verification.dialogProps} />
      </div>
    </TooltipProvider>
  )
}
