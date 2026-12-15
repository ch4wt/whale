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
import { useCallback, useEffect, useState } from 'react'

import { Dialog } from '@/components/dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { api } from '@/lib/api'
import { getServerErrorMessage } from '@/lib/server-error-message'
import { cn } from '@/lib/utils'

import {
  formatCny,
  formatDateTimeCn,
  formatSignedCny,
  type UserRow,
  type WalletAdjustment,
  type WalletAdjustType,
  type WalletTarget,
} from './types'

type AdjustTypeOption = {
  value: WalletAdjustType
  label: string
  hint: string
  allowsNegative: boolean
  adminOnly?: boolean
}

const ADJUST_TYPE_OPTIONS: readonly AdjustTypeOption[] = [
  {
    value: 'offline_topup',
    label: '线下补单 (+充值余额)',
    hint: '微信/支付宝/对公转账后手动补录实付充值，计入平台净现金流入',
    allowsNegative: false,
  },
  {
    value: 'cash_refund',
    label: '现金退款 (-充值余额)',
    hint: '向用户原路退回现金，扣减充值余额（不可超过当前充值余额）',
    allowsNegative: false,
  },
  {
    value: 'manual_gift',
    label: '人工赠金 (+赠金余额)',
    hint: '发放营销/补偿赠金，按批次记录有效期，不影响用户现金流入',
    allowsNegative: false,
  },
  {
    value: 'revoke_gift',
    label: '人工回收赠金 (-赠金余额)',
    hint: '收回未消耗的赠金余额（按 FEFO 顺序扣减，不可超过当前赠金余额）',
    allowsNegative: false,
  },
  {
    value: 'error_correction',
    label: '错账冲正 (±充值/赠金)',
    hint: '系统错账修正，可输入正数或负数，并显式指定冲正钱包',
    allowsNegative: true,
  },
  {
    value: 'internal_grant',
    label: '管理员内部拨款 (±充值余额)',
    hint: '仅限管理员/超管账号使用的内部测试拨款，不计入业务现金流',
    allowsNegative: true,
    adminOnly: true,
  },
]

const ADJUST_TYPE_LABELS: Record<WalletAdjustType, string> = {
  offline_topup: '线下补单',
  cash_refund: '现金退款',
  manual_gift: '人工赠金',
  revoke_gift: '回收赠金',
  error_correction: '错账冲正',
  internal_grant: '内部拨款',
}

type WalletAdjustDialogProps = {
  open: boolean
  user: UserRow | null
  onOpenChange: (open: boolean) => void
  onAdjusted: () => void | Promise<void>
}

export function WalletAdjustDialog(props: WalletAdjustDialogProps) {
  const user = props.user
  const isAdminTarget = (user?.role ?? 0) >= 100
  const paidBalance = user?.paid_balance ?? Math.max(0, (user?.balance ?? 0) - (user?.gift_balance ?? user?.gift ?? 0))
  const giftBalance = user?.gift_balance ?? user?.gift ?? 0

  const [adjustType, setAdjustType] =
    useState<WalletAdjustType>('offline_topup')
  const [walletTarget, setWalletTarget] = useState<WalletTarget>('paid')
  const [amountInput, setAmountInput] = useState('')
  const [giftExpireDaysInput, setGiftExpireDaysInput] = useState('7')
  const [note, setNote] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState('')

  const [history, setHistory] = useState<WalletAdjustment[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  const loadHistory = useCallback(async (userId: number) => {
    setHistoryLoading(true)
    try {
      const res = await api.get<{
        success?: boolean
        data?: { items?: WalletAdjustment[] }
      }>(`/api/user/wallet/adjustments?user_id=${userId}&p=1&page_size=10`, {
        skipErrorHandler: true,
      })
      setHistory(res.data?.data?.items ?? [])
    } catch {
      setHistory([])
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!props.open || !user) return
    setAdjustType('offline_topup')
    setWalletTarget('paid')
    setAmountInput('')
    setGiftExpireDaysInput('7')
    setNote('')
    setFormError('')
    void loadHistory(user.id)
  }, [props.open, user, loadHistory])

  const selectedOption =
    ADJUST_TYPE_OPTIONS.find((item) => item.value === adjustType) ??
    ADJUST_TYPE_OPTIONS[0]

  const parsedAmount = Number(amountInput)
  const hasValidAmount =
    amountInput.trim() !== '' &&
    Number.isFinite(parsedAmount) &&
    parsedAmount !== 0

  const showWalletTarget = adjustType === 'error_correction'
  const showGiftExpireDays =
    adjustType === 'manual_gift' ||
    (adjustType === 'error_correction' &&
      walletTarget === 'gift' &&
      (!hasValidAmount || parsedAmount > 0))

  const effectiveTarget: WalletTarget = (() => {
    if (adjustType === 'manual_gift' || adjustType === 'revoke_gift') {
      return 'gift'
    }
    if (adjustType === 'error_correction') {
      return walletTarget
    }
    return 'paid'
  })()

  const previewDelta = (() => {
    if (!hasValidAmount) return 0
    if (adjustType === 'cash_refund' || adjustType === 'revoke_gift') {
      return -Math.abs(parsedAmount)
    }
    if (adjustType === 'offline_topup' || adjustType === 'manual_gift') {
      return Math.abs(parsedAmount)
    }
    return parsedAmount
  })()

  const nextPaidPreview =
    effectiveTarget === 'paid' ? paidBalance + previewDelta : paidBalance
  const nextGiftPreview =
    effectiveTarget === 'gift' ? giftBalance + previewDelta : giftBalance

  const validateForm = (): string | null => {
    if (!user) return '未选择目标用户'
    if (adjustType === 'internal_grant' && !isAdminTarget) {
      return '管理员内部拨款仅允许对管理员/超管账号执行'
    }
    if (!hasValidAmount) {
      return '请输入非 0 的有效金额'
    }
    if (!selectedOption.allowsNegative && parsedAmount <= 0) {
      return '该调账类型仅需输入正数金额（系统自动按类型加减）'
    }
    if (adjustType === 'cash_refund' && parsedAmount > paidBalance + 1e-6) {
      return `退款金额不能超过当前充值余额（${formatCny(paidBalance)}）`
    }
    if (adjustType === 'revoke_gift' && parsedAmount > giftBalance + 1e-6) {
      return `回收金额不能超过当前赠金余额（${formatCny(giftBalance)}）`
    }
    if (
      adjustType === 'error_correction' &&
      walletTarget === 'gift' &&
      parsedAmount < 0 &&
      Math.abs(parsedAmount) > giftBalance + 1e-6
    ) {
      return `赠金负向冲正不能超过当前赠金余额（${formatCny(giftBalance)}）`
    }
    if (showGiftExpireDays && giftExpireDaysInput.trim() !== '') {
      const expireDays = Number(giftExpireDaysInput)
      if (
        !Number.isInteger(expireDays) ||
        expireDays < 0 ||
        expireDays > 3650
      ) {
        return '赠金有效期必须为 0 ~ 3650 的整数（0 表示永不过期）'
      }
    }
    const trimmedNote = note.trim()
    if (!trimmedNote) {
      return '请填写调账原因/备注（必填，用于财务审计留痕）'
    }
    if (trimmedNote.length > 500) {
      return '备注长度不能超过 500 个字符'
    }
    return null
  }

  const handleSubmit = async () => {
    const validationErr = validateForm()
    if (validationErr) {
      setFormError(validationErr)
      return
    }
    if (!user) return

    setSubmitting(true)
    setFormError('')
    try {
      const payload: {
        user_id: number
        adjust_type: WalletAdjustType
        wallet_target?: WalletTarget
        amount_cny: number
        gift_expire_days?: number
        note: string
      } = {
        user_id: user.id,
        adjust_type: adjustType,
        amount_cny: parsedAmount,
        note: note.trim(),
      }
      if (showWalletTarget) {
        payload.wallet_target = walletTarget
      }
      if (showGiftExpireDays && giftExpireDaysInput.trim() !== '') {
        payload.gift_expire_days = Number(giftExpireDaysInput)
      }

      const res = await api.post<{ success?: boolean; message?: string }>(
        '/api/user/wallet/adjust',
        payload,
        { skipErrorHandler: true }
      )
      if (res.data?.success === false) {
        setFormError(res.data.message || '钱包调账失败')
        return
      }
      await props.onAdjusted()
      props.onOpenChange(false)
    } catch (err) {
      setFormError(getServerErrorMessage(err, '钱包调账失败'))
    } finally {
      setSubmitting(false)
    }
  }

  const renderHistoryContent = () => {
    if (historyLoading) {
      return (
        <div className='text-[12.5px] text-[#64748B]'>加载调账记录中…</div>
      )
    }
    if (history.length === 0) {
      return <div className='text-[12.5px] text-[#64748B]'>暂无调账记录</div>
    }
    return (
      <div className='max-h-40 space-y-1.5 overflow-y-auto pr-1 text-[12px]'>
        {history.map((item) => (
          <div
            key={item.id}
            className='flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#EAEEF4] bg-[#F8F9FB] px-2.5 py-1.5 dark:border-white/10 dark:bg-white/4'
          >
            <div className='flex min-w-0 items-center gap-2'>
              <Badge variant='outline' className='text-[11px]'>
                {ADJUST_TYPE_LABELS[item.adjust_type] ?? item.adjust_type}
              </Badge>
              <span
                className={cn(
                  'font-semibold tabular-nums',
                  item.amount_cny >= 0
                    ? 'text-emerald-700 dark:text-emerald-400'
                    : 'text-destructive'
                )}
              >
                {formatSignedCny(item.amount_cny)}
              </span>
              <span className='truncate text-[#475569] dark:text-slate-300'>
                {item.note}
              </span>
            </div>
            <span className='shrink-0 text-[#64748B] tabular-nums'>
              {formatDateTimeCn(item.created_at)}
            </span>
          </div>
        ))}
      </div>
    )
  }

  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={user ? `钱包调账 · ${user.username}` : '钱包调账'}
      description='所有余额调整均通过双钱包审计流水入账，区分实付充值余额与赠金余额。'
      contentClassName='sm:max-w-xl'
      footer={
        <>
          <Button
            type='button'
            variant='outline'
            disabled={submitting}
            onClick={() => props.onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type='button'
            disabled={submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? '提交中…' : '确认调账'}
          </Button>
        </>
      }
    >
      <div className='space-y-4'>
        <div className='grid grid-cols-3 gap-2.5 rounded-xl border border-[#E5E8F0] bg-[#F5F6F9] p-3 text-[13px] dark:border-white/10 dark:bg-[#1B1E25]'>
          <div>
            <div className='text-[12px] text-[#64748B]'>当前充值余额</div>
            <div className='mt-0.5 font-semibold text-[#0F172A] tabular-nums dark:text-white'>
              {formatCny(paidBalance)}
            </div>
            {hasValidAmount && effectiveTarget === 'paid' ? (
              <div className='text-[11.5px] text-blue-600 tabular-nums dark:text-blue-400'>
                调后 {formatCny(nextPaidPreview)}
              </div>
            ) : null}
          </div>
          <div>
            <div className='text-[12px] text-[#64748B]'>当前赠金余额</div>
            <div className='mt-0.5 font-semibold text-[#0F172A] tabular-nums dark:text-white'>
              {formatCny(giftBalance)}
            </div>
            {hasValidAmount && effectiveTarget === 'gift' ? (
              <div className='text-[11.5px] text-blue-600 tabular-nums dark:text-blue-400'>
                调后 {formatCny(nextGiftPreview)}
              </div>
            ) : null}
          </div>
          <div>
            <div className='text-[12px] text-[#64748B]'>当前总余额</div>
            <div className='mt-0.5 font-semibold text-[#0F172A] tabular-nums dark:text-white'>
              {formatCny(user?.balance ?? paidBalance + giftBalance)}
            </div>
            {hasValidAmount ? (
              <div className='text-[11.5px] text-blue-600 tabular-nums dark:text-blue-400'>
                调后 {formatCny(nextPaidPreview + nextGiftPreview)}
              </div>
            ) : null}
          </div>
        </div>

        <div className='space-y-1.5'>
          <Label htmlFor='wallet-adjust-type'>调账类型</Label>
          <select
            id='wallet-adjust-type'
            value={adjustType}
            onChange={(event) => {
              setAdjustType(event.target.value as WalletAdjustType)
              setFormError('')
            }}
            className='border-input bg-background h-9 w-full rounded-lg border px-2.5 text-sm'
          >
            {ADJUST_TYPE_OPTIONS.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={option.adminOnly && !isAdminTarget}
              >
                {option.label}
                {option.adminOnly && !isAdminTarget ? '（仅限管理员）' : ''}
              </option>
            ))}
          </select>
          <p className='text-[12px] text-[#64748B]'>{selectedOption.hint}</p>
        </div>

        {showWalletTarget ? (
          <div className='space-y-1.5'>
            <Label htmlFor='wallet-adjust-target'>冲正目标钱包</Label>
            <div
              id='wallet-adjust-target'
              role='group'
              aria-label='冲正目标钱包'
              className='flex gap-2'
            >
              <Button
                type='button'
                size='sm'
                variant={walletTarget === 'paid' ? 'default' : 'outline'}
                aria-pressed={walletTarget === 'paid'}
                onClick={() => setWalletTarget('paid')}
              >
                充值余额 (paid)
              </Button>
              <Button
                type='button'
                size='sm'
                variant={walletTarget === 'gift' ? 'default' : 'outline'}
                aria-pressed={walletTarget === 'gift'}
                onClick={() => setWalletTarget('gift')}
              >
                赠金余额 (gift)
              </Button>
            </div>
          </div>
        ) : null}

        <div className='grid gap-3 sm:grid-cols-2'>
          <div className='space-y-1.5'>
            <Label htmlFor='wallet-adjust-amount'>
              调账金额 (CNY){selectedOption.allowsNegative ? '（支持正负）' : ''}
            </Label>
            <Input
              id='wallet-adjust-amount'
              type='number'
              step='0.01'
              min={selectedOption.allowsNegative ? undefined : '0.01'}
              placeholder={
                selectedOption.allowsNegative
                  ? '正数增加，负数扣减，如 -10.00'
                  : '请输入正数金额，如 10.00'
              }
              value={amountInput}
              onChange={(event) => {
                setAmountInput(event.target.value)
                setFormError('')
              }}
            />
          </div>

          {showGiftExpireDays ? (
            <div className='space-y-1.5'>
              <Label htmlFor='wallet-adjust-expire-days'>
                赠金有效期（天，0 表示永不过期）
              </Label>
              <Input
                id='wallet-adjust-expire-days'
                type='number'
                step='1'
                min='0'
                max='3650'
                placeholder='默认 7 天'
                value={giftExpireDaysInput}
                onChange={(event) => {
                  setGiftExpireDaysInput(event.target.value)
                  setFormError('')
                }}
              />
            </div>
          ) : null}
        </div>

        <div className='space-y-1.5'>
          <Label htmlFor='wallet-adjust-note'>调账原因 / 审计备注（必填）</Label>
          <Textarea
            id='wallet-adjust-note'
            rows={2}
            placeholder='例如：线下微信转账补单 #20261215 / 工单补偿'
            value={note}
            onChange={(event) => {
              setNote(event.target.value)
              setFormError('')
            }}
          />
        </div>

        {formError ? (
          <div
            role='alert'
            className='text-destructive text-[13px] font-medium'
          >
            {formError}
          </div>
        ) : null}

        <div className='space-y-2 border-t border-[#E6E9F0] pt-3 dark:border-white/10'>
          <div className='text-[13px] font-semibold text-[#334155] dark:text-slate-200'>
            最近调账记录
          </div>
          {renderHistoryContent()}
        </div>
      </div>
    </Dialog>
  )
}
