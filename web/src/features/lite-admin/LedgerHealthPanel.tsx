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
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  XCircle,
} from 'lucide-react'
import { useState } from 'react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  formatDateTimeCn,
  formatQuotaAsCny,
  type LedgerHealth,
  type LedgerIdentity,
} from './types'

type LedgerHealthPanelProps = {
  ledgerHealth?: LedgerHealth
  auditCutoffAt?: number
  hasEstimatedLegacyLogs?: boolean
  estimatedLegacyLogCount?: number
}

function renderIdentityDetail(identity: LedgerIdentity) {
  if (typeof identity.violation_count === 'number') {
    return (
      <span className='tabular-nums'>
        违规记录：{formatNumber(identity.violation_count, 'zh-CN')} 条
      </span>
    )
  }
  const actual = formatQuotaAsCny(identity.actual_quota)
  const expected = formatQuotaAsCny(identity.expected_quota)
  const diff = formatQuotaAsCny(identity.diff_quota)
  return (
    <span className='tabular-nums'>
      实际 {actual} / 理论 {expected} / 差异 {diff}
      {typeof identity.diff_quota === 'number'
        ? ` (${formatNumber(identity.diff_quota, 'zh-CN')} quota)`
        : ''}
    </span>
  )
}

export function LedgerHealthPanel(props: LedgerHealthPanelProps) {
  const health = props.ledgerHealth
  const identities = health?.identities ?? []
  const passedCount = identities.filter((item) => item.passed).length
  const totalCount = identities.length || 5
  const isHealthy = health ? health.healthy : true
  const [expanded, setExpanded] = useState(!isHealthy)

  if (!health && !props.hasEstimatedLegacyLogs && !props.auditCutoffAt) {
    return null
  }

  return (
    <div className='space-y-3' data-slot='ledger-health-panel'>
      {health ? (
        <Alert
          variant={isHealthy ? 'default' : 'destructive'}
          className={cn(
            'rounded-2xl border px-4 py-3.5',
            isHealthy
              ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-100'
              : 'border-amber-300 bg-amber-50/80 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-100'
          )}
        >
          {isHealthy ? (
            <CheckCircle2
              className='size-4 text-emerald-600 dark:text-emerald-400'
              aria-hidden='true'
            />
          ) : (
            <AlertTriangle
              className='size-4 text-amber-600 dark:text-amber-400'
              aria-hidden='true'
            />
          )}
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <div className='flex flex-wrap items-center gap-2'>
              <AlertTitle className='text-[14px] font-semibold'>
                财务账本自检
              </AlertTitle>
              <Badge
                variant={isHealthy ? 'secondary' : 'destructive'}
                className={cn(
                  'h-6 px-2.5 text-[12px] font-semibold tabular-nums',
                  isHealthy
                    ? 'bg-emerald-600/15 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200'
                    : 'bg-amber-600/20 text-amber-900 dark:bg-amber-500/25 dark:text-amber-200'
                )}
              >
                {isHealthy
                  ? `账本配平 (${passedCount}/${totalCount})`
                  : `账本异常 (${passedCount}/${totalCount})`}
              </Badge>
              {props.auditCutoffAt && props.auditCutoffAt > 0 ? (
                <span className='text-[12.5px] opacity-80 tabular-nums'>
                  审计起算点：{formatDateTimeCn(props.auditCutoffAt)}
                </span>
              ) : null}
            </div>
            <Button
              type='button'
              size='sm'
              variant='ghost'
              aria-expanded={expanded}
              className='h-7 gap-1 px-2.5 text-[12.5px] font-medium'
              onClick={() => setExpanded((current) => !current)}
            >
              <span>{expanded ? '收起恒等式明细' : '查看 5 项恒等式明细'}</span>
              {expanded ? (
                <ChevronUp className='size-3.5' aria-hidden='true' />
              ) : (
                <ChevronDown className='size-3.5' aria-hidden='true' />
              )}
            </Button>
          </div>
          {!isHealthy ? (
            <AlertDescription className='mt-1 text-[13px] text-amber-900/90 dark:text-amber-200/90'>
              检测到部分财务恒等式未配平，请展开查看差异明细并核对异常流水或历史数据。
            </AlertDescription>
          ) : null}

          {expanded && identities.length > 0 ? (
            <div className='mt-3 overflow-x-auto rounded-xl border border-black/8 bg-white/90 dark:border-white/10 dark:bg-[#161920]/90'>
              <Table>
                <TableHeader>
                  <TableRow className='border-b border-[#E6E9F0] hover:bg-transparent dark:border-white/10'>
                    <TableHead className='h-9 px-3 text-[12px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                      恒等式
                    </TableHead>
                    <TableHead className='h-9 text-[12px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                      状态
                    </TableHead>
                    <TableHead className='h-9 px-3 text-[12px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                      核对数值
                    </TableHead>
                    <TableHead className='h-9 pr-3 text-right text-[12px] font-semibold text-[#475569] dark:text-[#94A3B8]'>
                      容差 (quota)
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {identities.map((identity) => (
                    <TableRow
                      key={identity.code}
                      className='border-[#EDF0F5] text-[12.5px] dark:border-white/10'
                    >
                      <TableCell className='px-3 font-medium text-[#0F172A] dark:text-slate-100'>
                        <span>
                          #{identity.id} {identity.name}
                        </span>
                        <span className='ml-1.5 font-mono text-[11.5px] text-[#64748B]'>
                          ({identity.code})
                        </span>
                      </TableCell>
                      <TableCell>
                        {identity.passed ? (
                          <span className='inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400'>
                            <CheckCircle2
                              className='size-3.5'
                              aria-hidden='true'
                            />
                            通过
                          </span>
                        ) : (
                          <span className='text-destructive inline-flex items-center gap-1 font-semibold'>
                            <XCircle className='size-3.5' aria-hidden='true' />
                            异常
                          </span>
                        )}
                      </TableCell>
                      <TableCell className='px-3 text-[#334155] dark:text-slate-300'>
                        {renderIdentityDetail(identity)}
                      </TableCell>
                      <TableCell className='pr-3 text-right text-[#64748B] tabular-nums'>
                        {typeof identity.tolerance_quota === 'number'
                          ? formatNumber(identity.tolerance_quota, 'zh-CN')
                          : '0'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}
        </Alert>
      ) : null}

      {props.hasEstimatedLegacyLogs ? (
        <Alert className='rounded-2xl border-blue-200 bg-blue-50/70 px-4 py-3 text-blue-950 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-100'>
          <Info
            className='size-4 text-blue-600 dark:text-blue-400'
            aria-hidden='true'
          />
          <AlertTitle className='text-[13px] font-semibold'>
            历史日志估算口径提示
          </AlertTitle>
          <AlertDescription className='text-[12.5px] text-blue-900/90 dark:text-blue-200/90'>
            升级前共有{' '}
            <strong className='tabular-nums'>
              {formatNumber(props.estimatedLegacyLogCount ?? 0, 'zh-CN')}
            </strong>{' '}
            条历史消费日志缺少当时的倍率快照，已按默认分组倍率反推估算上游成本；
            {props.auditCutoffAt && props.auditCutoffAt > 0
              ? `自审计起算点（${formatDateTimeCn(props.auditCutoffAt)}）起的所有新流水均按实时精确双钱包与成本快照入账。`
              : '所有新流水均按实时精确双钱包与成本快照入账。'}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
