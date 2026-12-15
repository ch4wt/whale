/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import {
  Calendar as CalendarIcon,
  ChevronDown,
  Download,
  Info,
  RotateCcw,
  Search,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { DateRange } from 'react-day-picker'
import { zhCN } from 'react-day-picker/locale'

import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import dayjs from '@/lib/dayjs'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import { LITE_ADMIN_TONAL_CARD_CLASS } from '../surface'
import type {
  ApiFilterOption,
  UsageCostMode,
  UsageFilterOptions,
  UsageMeta,
  UsageRange,
  UsageStatsFilters,
  UserFilterOption,
} from './types'
import { DEFAULT_USAGE_FILTERS } from './url-state'

const PRESET_RANGES: readonly {
  value: Exclude<UsageRange, 'custom'>
  label: string
}[] = [
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'month', label: '本月' },
  { value: 'all', label: '全部' },
]

function formatUserOptionTags(user: UserFilterOption): string[] {
  const tags: string[] = []
  if (user.is_deleted) tags.push('（已删除）')
  if (user.is_disabled) tags.push('（已禁用）')
  if (user.role >= 100) tags.push('（管理员）')
  return tags
}

function getUserSecondaryText(user: UserFilterOption): string {
  if (user.phone && user.authing_id) {
    return `${user.phone} · ${user.authing_id}`
  }
  if (user.phone) return user.phone
  if (user.authing_id) return user.authing_id
  return ''
}

function parseYmdDate(value: string): Date | undefined {
  if (!value) return undefined
  const parsed = dayjs(value, 'YYYY-MM-DD', true)
  if (!parsed.isValid()) return undefined
  return parsed.toDate()
}

function getApiTriggerLabel(
  selectedIds: string[],
  apis: ApiFilterOption[]
): string {
  if (selectedIds.length === 0) return '调用类型：全部'
  if (selectedIds.length === 1) {
    const target = apis.find((item) => item.api_id === selectedIds[0])
    return `调用类型：${target?.display_name ?? selectedIds[0]}`
  }
  return `调用类型：已选 ${selectedIds.length} 项`
}

function formatUserPrimaryName(user: UserFilterOption): string {
  if (user.is_system) {
    return user.label || user.username
  }
  return user.username || user.label
}

function getUserTriggerLabel(
  selectedKeys: string[],
  users: UserFilterOption[]
): string {
  if (selectedKeys.length === 0) return '用户：全部'
  if (selectedKeys.length === 1) {
    const key = selectedKeys[0]
    const target = users.find((item) => item.key === key)
    const displayName = target ? formatUserPrimaryName(target) : `#${key}`
    return `用户：${displayName}`
  }
  return `用户：已选 ${selectedKeys.length} 位`
}

type UsageFilterBarProps = {
  filters: UsageStatsFilters
  filterOptions: UsageFilterOptions
  meta?: UsageMeta
  exporting: boolean
  onChange: (next: UsageStatsFilters) => void
  onExport: () => void
}

export function UsageFilterBar(props: UsageFilterBarProps) {
  const [customOpen, setCustomOpen] = useState(false)
  const [draftStart, setDraftStart] = useState('')
  const [draftEnd, setDraftEnd] = useState('')
  const [apiSearch, setApiSearch] = useState('')
  const [userSearch, setUserSearch] = useState('')

  const visibleApis = useMemo(() => {
    const query = apiSearch.trim().toLowerCase()
    if (!query) return props.filterOptions.apis
    return props.filterOptions.apis.filter(
      (item) =>
        item.display_name.toLowerCase().includes(query) ||
        item.api_id.toLowerCase().includes(query)
    )
  }, [apiSearch, props.filterOptions.apis])

  const availableUsers = useMemo(() => {
    if (props.filters.include_system) {
      return props.filterOptions.users
    }
    return props.filterOptions.users.filter(
      (user) => !user.is_system && user.role < 100
    )
  }, [props.filterOptions.users, props.filters.include_system])

  const visibleUsers = useMemo(() => {
    const query = userSearch.trim().toLowerCase()
    if (!query) return availableUsers
    return availableUsers.filter((user) => {
      const haystacks = [
        user.username,
        user.phone,
        user.authing_id,
        user.label,
        user.key,
      ]
      return haystacks.some((val) => val.toLowerCase().includes(query))
    })
  }, [availableUsers, userSearch])

  const selectedDateRange: DateRange | undefined = useMemo(() => {
    const from = parseYmdDate(draftStart)
    const to = parseYmdDate(draftEnd)
    if (!from && !to) return undefined
    return { from, to }
  }, [draftEnd, draftStart])

  const handleOpenCustom = (open: boolean) => {
    if (open) {
      setDraftStart(
        props.filters.start_date ||
          props.meta?.start_date ||
          dayjs().subtract(6, 'day').format('YYYY-MM-DD')
      )
      setDraftEnd(
        props.filters.end_date ||
          props.meta?.end_date ||
          dayjs().format('YYYY-MM-DD')
      )
    }
    setCustomOpen(open)
  }

  const applyCustomDates = () => {
    const effectiveStart = draftStart || draftEnd
    const effectiveEnd = draftEnd || draftStart
    if (!effectiveStart || !effectiveEnd) return
    const nextStart =
      effectiveStart <= effectiveEnd ? effectiveStart : effectiveEnd
    const nextEnd =
      effectiveStart <= effectiveEnd ? effectiveEnd : effectiveStart
    props.onChange({
      ...props.filters,
      range: 'custom',
      start_date: nextStart,
      end_date: nextEnd,
    })
    setCustomOpen(false)
  }

  const toggleApiSelection = (apiId: string) => {
    const current = props.filters.api_ids
    const exists = current.includes(apiId)
    const next = exists
      ? current.filter((id) => id !== apiId)
      : [...current, apiId]
    const totalCount = props.filterOptions.apis.length
    const collapsed = totalCount > 1 && next.length >= totalCount ? [] : next
    props.onChange({
      ...props.filters,
      api_ids: collapsed,
    })
  }

  const toggleUserSelection = (userKey: string) => {
    const current = props.filters.user_ids
    const exists = current.includes(userKey)
    const next = exists
      ? current.filter((key) => key !== userKey)
      : [...current, userKey]
    const totalCount = availableUsers.length
    const collapsed = totalCount > 1 && next.length >= totalCount ? [] : next
    props.onChange({
      ...props.filters,
      user_ids: collapsed,
    })
  }

  const handleIncludeSystemChange = (checked: boolean) => {
    let nextUserIds = props.filters.user_ids
    if (!checked) {
      const hiddenKeys = new Set(
        props.filterOptions.users
          .filter((user) => user.is_system || user.role >= 100)
          .map((user) => user.key)
      )
      hiddenKeys.add('system')
      nextUserIds = props.filters.user_ids.filter((key) => !hiddenKeys.has(key))
    }
    props.onChange({
      ...props.filters,
      include_system: checked,
      user_ids: nextUserIds,
    })
  }

  const handleReset = () => {
    setApiSearch('')
    setUserSearch('')
    props.onChange({ ...DEFAULT_USAGE_FILTERS })
  }

  const hasActiveFilters =
    props.filters.range !== '30d' ||
    props.filters.api_ids.length > 0 ||
    props.filters.user_ids.length > 0 ||
    props.filters.include_system ||
    props.filters.cost_mode !== 'pricing'

  const handleCostModeChange = (nextMode: UsageCostMode) => {
    if (props.filters.cost_mode === nextMode) return
    props.onChange({
      ...props.filters,
      cost_mode: nextMode,
    })
  }

  const customButtonLabel =
    props.filters.range === 'custom' &&
    props.filters.start_date &&
    props.filters.end_date
      ? `${props.filters.start_date} ~ ${props.filters.end_date}`
      : '自定义日期范围'

  return (
    <div className='space-y-3.5'>
      <div className='flex flex-wrap items-center justify-between gap-2 text-[13px] text-[#475569] dark:text-[#94A3B8]'>
        <span>
          统计时区：东八区 Asia/Shanghai (UTC+8) · 单日按小时聚合，多日按天聚合
        </span>
        {props.meta?.start_date && props.meta?.end_date ? (
          <span className='inline-flex items-center rounded-lg border border-[#E5E8F0] bg-[#F5F6F9] px-2.5 py-1 text-[13px] font-medium text-[#1E293B] tabular-nums dark:border-white/10 dark:bg-[#1B1E25] dark:text-slate-200'>
            当前区间：{props.meta.start_date} ~ {props.meta.end_date}
          </span>
        ) : null}
      </div>

      <div
        className={cn(
          LITE_ADMIN_TONAL_CARD_CLASS,
          'flex flex-col gap-3.5 p-4 sm:p-4.5'
        )}
      >
        <div className='flex flex-wrap items-center justify-between gap-2.5'>
          <div
            className='flex flex-wrap items-center gap-2'
            role='group'
            aria-label='时间维度'
          >
            {PRESET_RANGES.map((preset) => {
              const active = props.filters.range === preset.value
              return (
                <Button
                  key={preset.value}
                  type='button'
                  size='sm'
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className={cn(
                    'h-9 rounded-full px-3.5 text-[13px] font-medium transition-colors',
                    active
                      ? 'border-transparent bg-[#0F172A] text-white shadow-2xs hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A] dark:hover:bg-slate-200'
                      : 'border-[#DCE1EA] bg-white text-[#334155] hover:border-[#CBD5E1] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:border-white/10 dark:bg-[#242832] dark:text-slate-200 dark:hover:bg-[#2C313D]'
                  )}
                  onClick={() =>
                    props.onChange({
                      ...props.filters,
                      range: preset.value,
                      start_date: '',
                      end_date: '',
                    })
                  }
                >
                  {preset.label}
                </Button>
              )
            })}

            <Popover open={customOpen} onOpenChange={handleOpenCustom}>
              <PopoverTrigger
                render={
                  <Button
                    type='button'
                    size='sm'
                    variant={
                      props.filters.range === 'custom' ? 'default' : 'outline'
                    }
                    aria-pressed={props.filters.range === 'custom'}
                    className={cn(
                      'h-9 rounded-full px-3.5 text-[13px] font-medium transition-colors',
                      props.filters.range === 'custom'
                        ? 'border-transparent bg-[#0F172A] text-white shadow-2xs hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A] dark:hover:bg-slate-200'
                        : 'border-[#DCE1EA] bg-white text-[#334155] hover:border-[#CBD5E1] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:border-white/10 dark:bg-[#242832] dark:text-slate-200 dark:hover:bg-[#2C313D]'
                    )}
                  />
                }
              >
                <CalendarIcon className='size-4' aria-hidden='true' />
                <span>{customButtonLabel}</span>
              </PopoverTrigger>
              <PopoverContent
                align='start'
                className='w-auto rounded-xl border-[#DCE2EC] p-3.5 shadow-lg dark:border-white/10'
              >
                <div className='space-y-3'>
                  <Calendar
                    mode='range'
                    resetOnSelect
                    selected={selectedDateRange}
                    onSelect={(range) => {
                      setDraftStart(
                        range?.from
                          ? dayjs(range.from).format('YYYY-MM-DD')
                          : ''
                      )
                      setDraftEnd(
                        range?.to ? dayjs(range.to).format('YYYY-MM-DD') : ''
                      )
                    }}
                    locale={zhCN}
                    disabled={(date: Date) => date > new Date()}
                  />
                  <div className='grid grid-cols-2 gap-2.5'>
                    <div className='space-y-1'>
                      <label
                        htmlFor='usage-custom-start-date'
                        className='text-[13px] font-medium text-[#475569] dark:text-[#94A3B8]'
                      >
                        开始日期
                      </label>
                      <Input
                        id='usage-custom-start-date'
                        type='date'
                        className='h-9 text-[13px]'
                        value={draftStart}
                        onChange={(event) => setDraftStart(event.target.value)}
                      />
                    </div>
                    <div className='space-y-1'>
                      <label
                        htmlFor='usage-custom-end-date'
                        className='text-[13px] font-medium text-[#475569] dark:text-[#94A3B8]'
                      >
                        结束日期
                      </label>
                      <Input
                        id='usage-custom-end-date'
                        type='date'
                        className='h-9 text-[13px]'
                        value={draftEnd}
                        onChange={(event) => setDraftEnd(event.target.value)}
                      />
                    </div>
                  </div>
                  <div className='flex justify-end gap-2'>
                    <Button
                      type='button'
                      size='sm'
                      variant='outline'
                      className='h-8 text-[13px]'
                      onClick={() => setCustomOpen(false)}
                    >
                      取消
                    </Button>
                    <Button
                      type='button'
                      size='sm'
                      className='h-8 bg-[#0F172A] text-[13px] text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
                      disabled={!draftStart && !draftEnd}
                      onClick={applyCustomDates}
                    >
                      应用
                    </Button>
                  </div>
                </div>
              </PopoverContent>
            </Popover>
          </div>

          <Button
            type='button'
            size='sm'
            disabled={props.exporting}
            onClick={props.onExport}
            className='h-9 rounded-lg bg-[#0F172A] px-4 text-[13px] font-medium text-white shadow-2xs hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A] dark:hover:bg-slate-200'
          >
            <Download className='size-4' aria-hidden='true' />
            <span>{props.exporting ? '导出中…' : '导出 CSV'}</span>
          </Button>
        </div>

        <div className='flex flex-wrap items-center gap-3 border-t border-[#E6E9F0] pt-3 dark:border-white/10'>
          <Popover>
            <PopoverTrigger
              render={
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  className='h-9 max-w-68 justify-between gap-2 rounded-lg border-[#DCE1EA] bg-white px-3.5 text-[13px] font-medium text-[#1E293B] shadow-2xs hover:border-[#CBD5E1] hover:bg-[#F8FAFC] dark:border-white/10 dark:bg-[#242832] dark:text-slate-100'
                />
              }
            >
              <span className='truncate'>
                {getApiTriggerLabel(
                  props.filters.api_ids,
                  props.filterOptions.apis
                )}
              </span>
              <ChevronDown
                className='size-4 shrink-0 text-[#64748B]'
                aria-hidden='true'
              />
            </PopoverTrigger>
            <PopoverContent
              align='start'
              className='w-76 rounded-xl border-[#DCE2EC] p-3 shadow-lg dark:border-white/10'
            >
              <div className='relative'>
                <Search
                  className='text-muted-foreground absolute top-2.5 left-2.5 size-4'
                  aria-hidden='true'
                />
                <Input
                  value={apiSearch}
                  onChange={(event) => setApiSearch(event.target.value)}
                  placeholder='搜索调用类型…'
                  className='h-9 pl-9 text-[13px]'
                />
              </div>
              <div className='max-h-64 space-y-1 overflow-y-auto pt-2'>
                <button
                  type='button'
                  aria-pressed={props.filters.api_ids.length === 0}
                  className='hover:bg-accent flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium'
                  onClick={() =>
                    props.onChange({
                      ...props.filters,
                      api_ids: [],
                    })
                  }
                >
                  <Checkbox
                    checked={props.filters.api_ids.length === 0}
                    aria-hidden='true'
                    tabIndex={-1}
                    className='pointer-events-none after:hidden'
                  />
                  <span>全部</span>
                </button>
                {visibleApis.length === 0 ? (
                  <div className='text-muted-foreground py-5 text-center text-[13px]'>
                    无匹配调用类型
                  </div>
                ) : (
                  visibleApis.map((item) => {
                    const checked = props.filters.api_ids.includes(item.api_id)
                    return (
                      <button
                        key={item.api_id}
                        type='button'
                        aria-pressed={checked}
                        className='hover:bg-accent flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px]'
                        onClick={() => toggleApiSelection(item.api_id)}
                      >
                        <span className='flex min-w-0 items-center gap-2.5'>
                          <Checkbox
                            checked={checked}
                            aria-hidden='true'
                            tabIndex={-1}
                            className='pointer-events-none after:hidden'
                          />
                          <span className='truncate font-medium'>
                            {item.display_name}
                          </span>
                        </span>
                        <span className='text-muted-foreground shrink-0 tabular-nums'>
                          {formatNumber(item.total_calls, 'zh-CN')}
                        </span>
                      </button>
                    )
                  })
                )}
              </div>
            </PopoverContent>
          </Popover>

          <Popover>
            <PopoverTrigger
              render={
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  className='h-9 max-w-68 justify-between gap-2 rounded-lg border-[#DCE1EA] bg-white px-3.5 text-[13px] font-medium text-[#1E293B] shadow-2xs hover:border-[#CBD5E1] hover:bg-[#F8FAFC] dark:border-white/10 dark:bg-[#242832] dark:text-slate-100'
                />
              }
            >
              <span className='truncate'>
                {getUserTriggerLabel(props.filters.user_ids, availableUsers)}
              </span>
              <ChevronDown
                className='size-4 shrink-0 text-[#64748B]'
                aria-hidden='true'
              />
            </PopoverTrigger>
            <PopoverContent
              align='start'
              className='w-84 rounded-xl border-[#DCE2EC] p-3 shadow-lg dark:border-white/10'
            >
              <div className='relative'>
                <Search
                  className='text-muted-foreground absolute top-2.5 left-2.5 size-4'
                  aria-hidden='true'
                />
                <Input
                  value={userSearch}
                  onChange={(event) => setUserSearch(event.target.value)}
                  placeholder='搜索用户名、手机号或 Authing ID…'
                  className='h-9 pl-9 text-[13px]'
                />
              </div>
              <div className='max-h-68 space-y-1 overflow-y-auto pt-2'>
                <button
                  type='button'
                  aria-pressed={props.filters.user_ids.length === 0}
                  className='hover:bg-accent flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium'
                  onClick={() =>
                    props.onChange({
                      ...props.filters,
                      user_ids: [],
                    })
                  }
                >
                  <Checkbox
                    checked={props.filters.user_ids.length === 0}
                    aria-hidden='true'
                    tabIndex={-1}
                    className='pointer-events-none after:hidden'
                  />
                  <span>全部</span>
                </button>
                {visibleUsers.length === 0 ? (
                  <div className='text-muted-foreground py-5 text-center text-[13px]'>
                    无匹配用户
                  </div>
                ) : (
                  visibleUsers.map((user) => {
                    const checked = props.filters.user_ids.includes(user.key)
                    const tags = formatUserOptionTags(user)
                    const secondary = getUserSecondaryText(user)
                    const primaryLabel = formatUserPrimaryName(user)
                    return (
                      <button
                        key={user.key}
                        type='button'
                        aria-pressed={checked}
                        className='hover:bg-accent flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px]'
                        onClick={() => toggleUserSelection(user.key)}
                      >
                        <Checkbox
                          checked={checked}
                          aria-hidden='true'
                          tabIndex={-1}
                          className='pointer-events-none mt-0.5 after:hidden'
                        />
                        <div className='min-w-0 flex-1'>
                          <div className='flex flex-wrap items-center gap-1'>
                            <span className='truncate font-medium'>
                              {primaryLabel}
                            </span>
                            {tags.map((tag) => (
                              <span
                                key={tag}
                                className='text-muted-foreground text-xs'
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                          {secondary ? (
                            <div className='text-muted-foreground truncate text-xs'>
                              {secondary}
                            </div>
                          ) : null}
                        </div>
                      </button>
                    )
                  })
                )}
              </div>
            </PopoverContent>
          </Popover>

          <div
            role='group'
            aria-label='金额统计口径'
            className='inline-flex rounded-xl bg-[#E7EBF2] p-1 dark:bg-white/10'
          >
            <button
              type='button'
              aria-pressed={props.filters.cost_mode === 'pricing'}
              onClick={() => handleCostModeChange('pricing')}
              className={cn(
                'rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-all',
                props.filters.cost_mode === 'pricing'
                  ? 'bg-white font-semibold text-[#0F172A] shadow-2xs dark:bg-[#2B303C] dark:text-white'
                  : 'text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
              )}
            >
              平台售价口径（向用户计费）
            </button>
            <button
              type='button'
              aria-pressed={props.filters.cost_mode === 'cost'}
              onClick={() => handleCostModeChange('cost')}
              className={cn(
                'rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-all',
                props.filters.cost_mode === 'cost'
                  ? 'bg-white font-semibold text-[#0F172A] shadow-2xs dark:bg-[#2B303C] dark:text-white'
                  : 'text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
              )}
            >
              上游成本口径（真实对账）
            </button>
          </div>

          <div className='flex items-center gap-2 px-1'>
            <Switch
              id='usage-include-system'
              size='sm'
              checked={props.filters.include_system}
              onCheckedChange={handleIncludeSystemChange}
              aria-label='包含管理员与系统调用'
            />
            <label
              htmlFor='usage-include-system'
              className='cursor-pointer text-[13px] font-medium text-[#334155] select-none dark:text-slate-200'
            >
              包含管理员与系统调用
            </label>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type='button'
                    aria-label='统计口径说明'
                    className='inline-flex items-center text-[#64748B] transition-colors hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
                  />
                }
              >
                <Info className='size-4' aria-hidden='true' />
              </TooltipTrigger>
              <TooltipContent className='max-w-76 text-[13px] leading-relaxed'>
                关闭时仅统计普通用户调用；开启后同时计入管理员内部调用、渠道测速与系统自动标题等内部调用。可配合左侧「平台售价 / 上游成本」口径独立切换。
              </TooltipContent>
            </Tooltip>
          </div>

          {hasActiveFilters ? (
            <Button
              type='button'
              size='sm'
              variant='ghost'
              className='ml-auto h-9 gap-1.5 rounded-lg px-3 text-[13px] font-medium text-[#475569] hover:bg-white hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/10 dark:hover:text-white'
              onClick={handleReset}
            >
              <RotateCcw className='size-3.5' aria-hidden='true' />
              <span>清除筛选条件</span>
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
