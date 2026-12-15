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
import { Plus, ReceiptText } from 'lucide-react'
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
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api'
import dayjs from '@/lib/dayjs'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

import { LITE_ADMIN_ELEVATED_CARD_CLASS } from './surface'
import {
  formatCny,
  formatDateTimeCn,
  type PlatformKey,
  type ProcurementListResponse,
  type UpstreamProcurement,
} from './types'

type ProcurementFilterStatus = 'all' | 'active' | 'voided'

type ProcurementSectionProps = {
  channels: PlatformKey[]
  onMutated: () => void | Promise<void>
}

type ProcurementFormState = {
  channel_id: string
  provider_name: string
  actual_paid_cny: string
  credited_face_cny: string
  procured_at: string
  invoice_ref: string
  note: string
}

function createDefaultForm(channels: PlatformKey[]): ProcurementFormState {
  const firstChannel = channels[0]
  return {
    channel_id: firstChannel ? String(firstChannel.id) : '0',
    provider_name: firstChannel?.name ?? '',
    actual_paid_cny: '',
    credited_face_cny: '',
    procured_at: dayjs().format('YYYY-MM-DDTHH:mm'),
    invoice_ref: '',
    note: '',
  }
}

function procurementToForm(item: UpstreamProcurement): ProcurementFormState {
  return {
    channel_id: String(item.channel_id ?? 0),
    provider_name: item.provider_name ?? '',
    actual_paid_cny: String(item.actual_paid_cny ?? 0),
    credited_face_cny: String(item.credited_face_cny ?? 0),
    procured_at: item.procured_at
      ? dayjs(item.procured_at * 1000).format('YYYY-MM-DDTHH:mm')
      : dayjs().format('YYYY-MM-DDTHH:mm'),
    invoice_ref: item.invoice_ref ?? '',
    note: item.note ?? '',
  }
}

const STATUS_TABS: readonly { value: ProcurementFilterStatus; label: string }[] =
  [
    { value: 'active', label: '有效流水' },
    { value: 'all', label: '全部流水' },
    { value: 'voided', label: '已作废' },
  ]

export function ProcurementSection(props: ProcurementSectionProps) {
  const [statusFilter, setStatusFilter] =
    useState<ProcurementFilterStatus>('all')
  const [items, setItems] = useState<UpstreamProcurement[]>([])
  const [summary, setSummary] = useState({
    active_actual_paid_cny: 0,
    active_credited_face_cny: 0,
  })
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')

  const [editing, setEditing] = useState<UpstreamProcurement | 'new' | null>(
    null
  )
  const [form, setForm] = useState<ProcurementFormState>(() =>
    createDefaultForm(props.channels)
  )
  const [formError, setFormError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const [voidTarget, setVoidTarget] = useState<UpstreamProcurement | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidError, setVoidError] = useState('')
  const [voiding, setVoiding] = useState(false)

  const loadProcurements = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const params = new URLSearchParams({
        status: statusFilter,
        p: '1',
        page_size: '50',
      })
      const res = await api.get<{
        success?: boolean
        message?: string
        data?: ProcurementListResponse
      }>(`/api/user/platform/procurements?${params.toString()}`, {
        skipErrorHandler: true,
      })
      if (res.data?.success === false) {
        setLoadError(res.data.message || '加载采购流水失败')
        return
      }
      setItems(res.data?.data?.items ?? [])
      setSummary(
        res.data?.data?.summary ?? {
          active_actual_paid_cny: 0,
          active_credited_face_cny: 0,
        }
      )
    } catch (err) {
      setLoadError(getServerErrorMessage(err, '加载采购流水失败'))
    } finally {
      setLoading(false)
    }
  }, [statusFilter])

  useEffect(() => {
    void loadProcurements()
  }, [loadProcurements])

  const openCreateModal = () => {
    setFormError('')
    setForm(createDefaultForm(props.channels))
    setEditing('new')
  }

  const openEditModal = (item: UpstreamProcurement) => {
    setFormError('')
    setForm(procurementToForm(item))
    setEditing(item)
  }

  const handleChannelChange = (channelIdStr: string) => {
    const channelId = Number(channelIdStr)
    const matched = props.channels.find((ch) => ch.id === channelId)
    setForm((current) => ({
      ...current,
      channel_id: channelIdStr,
      provider_name:
        matched &&
        (!current.provider_name.trim() ||
          props.channels.some((ch) => ch.name === current.provider_name))
          ? matched.name
          : current.provider_name,
    }))
  }

  const handleSave = async () => {
    setFormError('')
    const actualPaid = Number(form.actual_paid_cny)
    const creditedFace = Number(form.credited_face_cny)
    const channelId = Number(form.channel_id) || 0
    const providerName = form.provider_name.trim()

    if (!Number.isFinite(actualPaid) || actualPaid < 0) {
      setFormError('实际打款金额必须为大于等于 0 的有效数字')
      return
    }
    if (!Number.isFinite(creditedFace) || creditedFace <= 0) {
      setFormError('上游到账面值必须大于 0')
      return
    }
    if (!providerName && channelId <= 0) {
      setFormError('请填写供应商名称或选择关联渠道')
      return
    }

    const parsedDate = form.procured_at ? new Date(form.procured_at) : null
    const procuredAt =
      parsedDate && Number.isFinite(parsedDate.getTime())
        ? Math.floor(parsedDate.getTime() / 1000)
        : Math.floor(Date.now() / 1000)

    const payload = {
      channel_id: channelId,
      provider_name: providerName,
      actual_paid_cny: actualPaid,
      credited_face_cny: creditedFace,
      procured_at: procuredAt,
      invoice_ref: form.invoice_ref.trim(),
      note: form.note.trim(),
    }

    setSubmitting(true)
    try {
      const res =
        editing === 'new'
          ? await api.post<{ success?: boolean; message?: string }>(
              '/api/user/platform/procurements',
              payload,
              { skipErrorHandler: true }
            )
          : await api.put<{ success?: boolean; message?: string }>(
              `/api/user/platform/procurements/${(editing as UpstreamProcurement).id}`,
              payload,
              { skipErrorHandler: true }
            )
      if (res.data?.success === false) {
        setFormError(res.data.message || '保存采购记录失败')
        return
      }
      setEditing(null)
      await Promise.all([loadProcurements(), props.onMutated()])
    } catch (err) {
      setFormError(getServerErrorMessage(err, '保存采购记录失败'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirmVoid = async () => {
    if (!voidTarget) return
    const trimmedReason = voidReason.trim()
    if (!trimmedReason) {
      setVoidError('作废原因不能为空')
      return
    }
    setVoiding(true)
    setVoidError('')
    try {
      const res = await api.post<{ success?: boolean; message?: string }>(
        `/api/user/platform/procurements/${voidTarget.id}/void`,
        { reason: trimmedReason },
        { skipErrorHandler: true }
      )
      if (res.data?.success === false) {
        setVoidError(res.data.message || '作废失败')
        return
      }
      setVoidTarget(null)
      setVoidReason('')
      await Promise.all([loadProcurements(), props.onMutated()])
    } catch (err) {
      setVoidError(getServerErrorMessage(err, '作废失败'))
    } finally {
      setVoiding(false)
    }
  }

  const channelNameMap = new Map(props.channels.map((ch) => [ch.id, ch.name]))

  const renderProcurementRows = () => {
    if (loading && items.length === 0) {
      return (
        <TableRow>
          <TableCell
            colSpan={7}
            className='px-6 py-8 text-center text-[13px] text-[#64748B]'
          >
            加载采购流水中…
          </TableCell>
        </TableRow>
      )
    }
    if (items.length === 0) {
      return (
        <TableRow>
          <TableCell
            colSpan={7}
            className='px-6 py-8 text-center text-[13px] text-[#64748B]'
          >
            暂无上游采购记录，点击右上角「新增采购」录入每笔实付打款与到账面值。
          </TableCell>
        </TableRow>
      )
    }
    return items.map((item) => {
      const isVoided = item.status === 'voided'
      const channelLabel =
        item.channel_id > 0
          ? channelNameMap.get(item.channel_id) || `渠道 #${item.channel_id}`
          : '未绑定渠道'
      return (
        <TableRow
          key={item.id}
          className={cn(
            'border-[#EDF0F5] dark:border-white/10',
            isVoided && 'opacity-60'
          )}
        >
          <TableCell className='px-6 text-[13px] text-[#475569] tabular-nums dark:text-slate-300'>
            {formatDateTimeCn(item.procured_at)}
          </TableCell>
          <TableCell className='text-[13px]'>
            <div className='font-medium text-[#0F172A] dark:text-white'>
              {item.provider_name || channelLabel}
            </div>
            {item.channel_id > 0 ? (
              <div className='text-[12px] text-[#64748B]'>{channelLabel}</div>
            ) : null}
          </TableCell>
          <TableCell
            className={cn(
              'text-right font-semibold tabular-nums',
              isVoided && 'line-through'
            )}
          >
            {formatCny(item.actual_paid_cny)}
          </TableCell>
          <TableCell
            className={cn(
              'text-right font-semibold tabular-nums',
              isVoided && 'line-through'
            )}
          >
            {formatCny(item.credited_face_cny)}
          </TableCell>
          <TableCell className='max-w-60 text-[12.5px] text-[#475569] dark:text-slate-300'>
            {item.invoice_ref ? (
              <div className='truncate font-mono text-[12px] text-[#0F172A] dark:text-slate-200'>
                {item.invoice_ref}
              </div>
            ) : null}
            <div className='truncate'>
              {isVoided && item.void_reason
                ? `作废原因：${item.void_reason}`
                : item.note || '—'}
            </div>
          </TableCell>
          <TableCell>
            {isVoided ? (
              <Badge variant='outline' className='text-[#64748B]'>
                已作废
              </Badge>
            ) : (
              <Badge
                variant='secondary'
                className='bg-emerald-600/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
              >
                有效
              </Badge>
            )}
          </TableCell>
          <TableCell className='pr-6 text-right'>
            {isVoided ? (
              <span className='text-[12px] text-[#94A3B8]'>—</span>
            ) : (
              <div className='flex justify-end gap-1'>
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='h-7 px-2 text-[12.5px]'
                  onClick={() => openEditModal(item)}
                >
                  编辑
                </Button>
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='text-destructive hover:bg-destructive/10 h-7 px-2 text-[12.5px]'
                  onClick={() => {
                    setVoidTarget(item)
                    setVoidReason('')
                    setVoidError('')
                  }}
                >
                  作废
                </Button>
              </div>
            )}
          </TableCell>
        </TableRow>
      )
    })
  }

  return (
    <>
      <Card
        className={cn(LITE_ADMIN_ELEVATED_CARD_CLASS, 'gap-0 py-0')}
        data-slot='procurement-section'
      >
        <CardHeader className='flex flex-row flex-wrap items-center justify-between gap-3 border-b border-[#E6E9F0] bg-[#F5F6F9]/80 px-6 py-4 dark:border-white/10 dark:bg-[#1B1E25]/80'>
          <div className='flex flex-wrap items-center gap-3'>
            <CardTitle className='flex items-center gap-2 text-[15px] font-semibold text-[#0F172A] dark:text-white'>
              <ReceiptText className='size-4 text-[#475569]' aria-hidden='true' />
              <span>上游采购流水台账</span>
            </CardTitle>
            <span className='text-[12.5px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
              有效实付 {formatCny(summary.active_actual_paid_cny)} · 有效面值{' '}
              {formatCny(summary.active_credited_face_cny)}
            </span>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            <div
              role='group'
              aria-label='采购流水状态筛选'
              className='inline-flex rounded-lg bg-[#E7EBF2] p-0.5 dark:bg-white/10'
            >
              {STATUS_TABS.map((item) => {
                const active = statusFilter === item.value
                return (
                  <button
                    key={item.value}
                    type='button'
                    aria-pressed={active}
                    onClick={() => setStatusFilter(item.value)}
                    className={cn(
                      'rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
                      active
                        ? 'bg-white text-[#0F172A] shadow-2xs dark:bg-[#2B303C] dark:text-white'
                        : 'text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8]'
                    )}
                  >
                    {item.label}
                  </button>
                )
              })}
            </div>
            <Button
              type='button'
              size='sm'
              className='h-8 gap-1 rounded-lg bg-[#0F172A] px-3 text-[12.5px] font-medium text-white hover:bg-[#1E293B] dark:bg-white dark:text-[#0F172A]'
              onClick={openCreateModal}
            >
              <Plus className='size-3.5' aria-hidden='true' />
              <span>新增采购</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className='p-0'>
          {loadError ? (
            <div className='text-destructive border-b border-[#EDF0F5] px-6 py-3 text-[13px]'>
              {loadError}
            </div>
          ) : null}
          <div className='overflow-x-auto'>
            <Table>
              <TableHeader className='bg-[#F8F9FB] dark:bg-white/4'>
                <TableRow className='border-b border-[#E6E9F0] hover:bg-transparent dark:border-white/10'>
                  <TableHead className='h-10 px-6 text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    采购时间
                  </TableHead>
                  <TableHead className='h-10 text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    供应商 / 渠道
                  </TableHead>
                  <TableHead className='h-10 text-right text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    实付打款
                  </TableHead>
                  <TableHead className='h-10 text-right text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    到账面值
                  </TableHead>
                  <TableHead className='h-10 text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    凭证 / 备注
                  </TableHead>
                  <TableHead className='h-10 text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    状态
                  </TableHead>
                  <TableHead className='h-10 pr-6 text-right text-[12.5px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                    操作
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>{renderProcurementRows()}</TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={Boolean(editing)}
        onOpenChange={(open) => {
          if (!open) setEditing(null)
        }}
        title={editing === 'new' ? '新增上游采购记录' : '编辑上游采购记录'}
        description='准确录入实付打款金额与上游到账面值（如优惠充值实付 ¥450 得面值 ¥500），用于对账与现金流核算。'
        contentClassName='sm:max-w-lg'
        footer={
          <>
            <Button
              type='button'
              variant='outline'
              disabled={submitting}
              onClick={() => setEditing(null)}
            >
              取消
            </Button>
            <Button
              type='button'
              disabled={submitting}
              onClick={() => void handleSave()}
            >
              {submitting ? '保存中…' : '保存采购记录'}
            </Button>
          </>
        }
      >
        <div className='space-y-4'>
          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-channel'>关联平台渠道</Label>
              <select
                id='procurement-channel'
                value={form.channel_id}
                onChange={(event) => handleChannelChange(event.target.value)}
                className='border-input bg-background h-9 w-full rounded-lg border px-2.5 text-sm'
              >
                <option value='0'>不绑定具体渠道</option>
                {props.channels.map((channel) => (
                  <option key={channel.id} value={String(channel.id)}>
                    {channel.name} (#{channel.id})
                  </option>
                ))}
              </select>
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-provider'>供应商名称</Label>
              <Input
                id='procurement-provider'
                placeholder='例如 DeepSeek / Mindra'
                value={form.provider_name}
                onChange={(event) =>
                  setForm({ ...form, provider_name: event.target.value })
                }
              />
            </div>
          </div>

          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-actual-paid'>实际打款金额 (CNY)</Label>
              <Input
                id='procurement-actual-paid'
                type='number'
                step='0.01'
                min='0'
                placeholder='例如 450.00'
                value={form.actual_paid_cny}
                onChange={(event) =>
                  setForm({ ...form, actual_paid_cny: event.target.value })
                }
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-credited-face'>上游到账面值 (CNY)</Label>
              <Input
                id='procurement-credited-face'
                type='number'
                step='0.01'
                min='0.01'
                placeholder='例如 500.00'
                value={form.credited_face_cny}
                onChange={(event) =>
                  setForm({ ...form, credited_face_cny: event.target.value })
                }
              />
            </div>
          </div>

          <div className='grid gap-3 sm:grid-cols-2'>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-date'>采购时间</Label>
              <Input
                id='procurement-date'
                type='datetime-local'
                value={form.procured_at}
                onChange={(event) =>
                  setForm({ ...form, procured_at: event.target.value })
                }
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='procurement-invoice'>发票 / 流水号</Label>
              <Input
                id='procurement-invoice'
                placeholder='可选，如 INV-2026-001'
                value={form.invoice_ref}
                onChange={(event) =>
                  setForm({ ...form, invoice_ref: event.target.value })
                }
              />
            </div>
          </div>

          <div className='space-y-1.5'>
            <Label htmlFor='procurement-note'>备注</Label>
            <Textarea
              id='procurement-note'
              rows={2}
              placeholder='可选，例如 8折活动充值 / 对公转账'
              value={form.note}
              onChange={(event) =>
                setForm({ ...form, note: event.target.value })
              }
            />
          </div>

          {formError ? (
            <div className='text-destructive text-[13px] font-medium'>
              {formError}
            </div>
          ) : null}
        </div>
      </Dialog>

      <ConfirmDialog
        open={Boolean(voidTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setVoidTarget(null)
            setVoidReason('')
            setVoidError('')
          }
        }}
        title='作废上游采购记录'
        desc={
          voidTarget
            ? `确认作废「${voidTarget.provider_name || `记录 #${voidTarget.id}`}」（实付 ${formatCny(voidTarget.actual_paid_cny)} / 面值 ${formatCny(voidTarget.credited_face_cny)}）吗？记录将保留审计留痕，不再计入有效采购统计。`
            : ''
        }
        confirmText={voiding ? '作废中…' : '确认作废'}
        cancelBtnText='取消'
        destructive
        disabled={!voidReason.trim()}
        isLoading={voiding}
        handleConfirm={() => void handleConfirmVoid()}
      >
        <div className='space-y-2 py-2'>
          <Label htmlFor='procurement-void-reason'>作废原因（必填）</Label>
          <Textarea
            id='procurement-void-reason'
            rows={2}
            placeholder='请输入作废原因，例如：录错金额 / 重复入账'
            value={voidReason}
            onChange={(event) => setVoidReason(event.target.value)}
          />
          {voidError ? (
            <div className='text-destructive text-[13px] font-medium'>
              {voidError}
            </div>
          ) : null}
        </div>
      </ConfirmDialog>
    </>
  )
}
