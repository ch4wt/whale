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
import { Info } from 'lucide-react'

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import { LITE_ADMIN_TONAL_CARD_CLASS } from '../surface'
import type { UsageSummary } from './types'

type UsageSummaryCardsProps = {
  summary: UsageSummary
  includeSystem: boolean
}

function formatRate(rate: number | null): string {
  if (rate === null) return '—'
  return `${(rate * 100).toFixed(1)}%`
}

export function UsageSummaryCards(props: UsageSummaryCardsProps) {
  const modeLabel = props.includeSystem
    ? '上游对账口径（含管理员与系统调用）'
    : '业务营收口径（不含管理员与系统调用）'

  return (
    <div className='grid grid-cols-1 gap-4 md:grid-cols-3'>
      <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-2.5 py-5')}>
        <CardHeader className='px-6 pb-0'>
          <CardTitle className='flex items-center gap-1.5 text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
            <span>消费金额</span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type='button'
                    aria-label='消费金额口径详情'
                    className='inline-flex items-center text-[#64748B] transition-colors hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
                  />
                }
              >
                <Info className='size-4' aria-hidden='true' />
              </TooltipTrigger>
              <TooltipContent className='max-w-72 flex-col items-start gap-1 py-2 text-[13px]'>
                <div>{modeLabel}</div>
                <div className='tabular-nums'>
                  精确金额：¥{props.summary.total_cost_cny_exact.toFixed(6)}
                </div>
              </TooltipContent>
            </Tooltip>
          </CardTitle>
        </CardHeader>
        <CardContent className='px-6'>
          <div className='flex items-baseline gap-2'>
            <span className='text-[30px] leading-tight font-bold tracking-[-0.025em] text-[#0F172A] tabular-nums dark:text-white'>
              ¥{props.summary.total_cost_cny.toFixed(2)}
            </span>
            <span className='text-[14px] font-medium text-[#64748B] dark:text-[#94A3B8]'>
              CNY
            </span>
          </div>
          <div className='mt-2 text-[13px] text-[#526075] dark:text-[#94A3B8]'>
            {modeLabel}
          </div>
        </CardContent>
      </Card>

      <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-2.5 py-5')}>
        <CardHeader className='px-6 pb-0'>
          <CardTitle className='text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
            API 请求次数
          </CardTitle>
        </CardHeader>
        <CardContent className='px-6'>
          <div className='flex items-baseline gap-2'>
            <span className='text-[30px] leading-tight font-bold tracking-[-0.025em] text-[#0F172A] tabular-nums dark:text-white'>
              {formatNumber(props.summary.total_calls, 'zh-CN')}
            </span>
            <span className='text-[14px] font-medium text-[#64748B] dark:text-[#94A3B8]'>
              次
            </span>
          </div>
          <div className='mt-2 text-[13px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
            失败 {formatNumber(props.summary.failed_calls, 'zh-CN')} 次 · 成功率{' '}
            {formatRate(props.summary.success_rate)}
          </div>
        </CardContent>
      </Card>

      <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-2.5 py-5')}>
        <CardHeader className='px-6 pb-0'>
          <CardTitle className='flex items-center gap-1.5 text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
            <span>Tokens(令牌)</span>
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type='button'
                    aria-label='Tokens 明细'
                    className='inline-flex items-center text-[#64748B] transition-colors hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
                  />
                }
              >
                <Info className='size-4' aria-hidden='true' />
              </TooltipTrigger>
              <TooltipContent className='max-w-80 flex-col items-start gap-1 py-2 text-[13px] tabular-nums'>
                <div>
                  输入（命中缓存）：
                  {formatNumber(props.summary.input_cache_hit_tokens, 'zh-CN')}
                </div>
                <div>
                  输入（未命中缓存）：
                  {formatNumber(props.summary.input_cache_miss_tokens, 'zh-CN')}
                  {props.summary.cache_write_tokens > 0
                    ? `（含缓存写入 ${formatNumber(props.summary.cache_write_tokens, 'zh-CN')}）`
                    : ''}
                </div>
                <div>
                  输出：{formatNumber(props.summary.output_tokens, 'zh-CN')}
                  {props.summary.reasoning_tokens > 0
                    ? `（含思考 ${formatNumber(props.summary.reasoning_tokens, 'zh-CN')}）`
                    : ''}
                </div>
              </TooltipContent>
            </Tooltip>
          </CardTitle>
        </CardHeader>
        <CardContent className='px-6'>
          <div className='text-[30px] leading-tight font-bold tracking-[-0.025em] text-[#0F172A] tabular-nums dark:text-white'>
            {formatNumber(props.summary.total_tokens, 'zh-CN')}
          </div>
          <div className='mt-2 text-[13px] text-[#526075] tabular-nums dark:text-[#94A3B8]'>
            缓存命中率 {formatRate(props.summary.cache_hit_rate)}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
