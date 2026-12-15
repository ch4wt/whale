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
import { useMemo, useState } from 'react'
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

import {
  LITE_ADMIN_CHART_AXIS_TICK,
  LITE_ADMIN_CHART_CURSOR,
  LITE_ADMIN_CHART_GRID_STROKE,
  LITE_ADMIN_TONAL_CARD_CLASS,
} from '../surface'
import type { CostSeriesItem, CostTrend, UsageCostMode } from './types'

const SERIES_PALETTE = [
  '#2563EB',
  '#F97316',
  '#10B981',
  '#7C3AED',
  '#0891B2',
  '#E11D48',
  '#D97706',
  '#4F46E5',
  '#14B8A6',
] as const

const OTHERS_COLOR = '#94A3B8'

function getSeriesColor(series: CostSeriesItem, index: number): string {
  if (series.is_others) return OTHERS_COLOR
  return SERIES_PALETTE[index % SERIES_PALETTE.length]
}

function formatCnyValue(value: number): string {
  if (value === 0) return '¥0.00'
  if (value > 0 && value < 0.01) return `¥${value.toFixed(4)}`
  return `¥${value.toFixed(2)}`
}

type TooltipPayloadEntry = {
  dataKey?: string | number
  color?: string
  value?: number
  payload?: Record<string, unknown>
}

type CostTrendTooltipProps = {
  active?: boolean
  label?: string
  payload?: TooltipPayloadEntry[]
  series: CostSeriesItem[]
}

export function CostTrendTooltip(props: CostTrendTooltipProps) {
  if (!props.active || !props.payload || props.payload.length === 0) {
    return null
  }
  const rowPayload = props.payload[0]?.payload
  const totalCost =
    typeof rowPayload?.total_cost_cny_exact === 'number'
      ? rowPayload.total_cost_cny_exact
      : props.payload.reduce((sum, entry) => sum + Number(entry.value ?? 0), 0)

  const seriesByKey = new Map(props.series.map((item) => [item.key, item]))
  const nonZeroEntries = props.payload.filter(
    (entry) => Number(entry.value ?? 0) > 0
  )

  return (
    <div className='min-w-60 rounded-xl border border-[#DCE2EC] bg-white/95 p-3.5 text-[13px] text-[#0F172A] shadow-lg backdrop-blur-xs dark:border-white/15 dark:bg-[#1E222B]/95 dark:text-slate-100'>
      <div className='mb-2 flex items-center justify-between gap-4 border-b border-[#EAEEF4] pb-2 font-medium dark:border-white/10'>
        <span className='text-[#334155] dark:text-slate-200'>
          {props.label}
        </span>
        <span className='font-semibold tabular-nums'>
          {formatCnyValue(totalCost)}
        </span>
      </div>
      {nonZeroEntries.length === 0 ? (
        <div className='text-[#64748B] dark:text-[#94A3B8]'>无消费记录</div>
      ) : (
        <div className='space-y-1.5'>
          {nonZeroEntries.map((entry) => {
            const key = String(entry.dataKey ?? '')
            const amount = Number(entry.value ?? 0)
            const share = totalCost > 0 ? (amount / totalCost) * 100 : 0
            const seriesItem = seriesByKey.get(key)
            return (
              <div
                key={key}
                className='flex items-center justify-between gap-3 tabular-nums'
              >
                <span className='flex min-w-0 items-center gap-2'>
                  <span
                    className='size-2.5 shrink-0 rounded-[3px]'
                    style={{ backgroundColor: entry.color }}
                  />
                  <span className='truncate text-[#334155] dark:text-slate-200'>
                    {seriesItem?.label ?? key}
                  </span>
                </span>
                <span className='shrink-0 text-[#64748B] dark:text-[#94A3B8]'>
                  <strong className='font-semibold text-[#0F172A] dark:text-white'>
                    {formatCnyValue(amount)}
                  </strong>{' '}
                  ({share.toFixed(1)}%)
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

type CostTrendChartProps = {
  costTrend: CostTrend
  totalCostCny: number
  costMode?: UsageCostMode
}

export function CostTrendChart(props: CostTrendChartProps) {
  const [groupBy, setGroupBy] = useState<'api' | 'user'>('api')

  const activeGroup =
    groupBy === 'api' ? props.costTrend.by_api : props.costTrend.by_user

  const chartData = useMemo(() => {
    return activeGroup.points.map((point) => {
      const row: Record<string, string | number> = {
        bucket: point.bucket,
        total_cost_cny: point.total_cost_cny,
        total_cost_cny_exact: point.total_cost_cny_exact,
      }
      for (const item of activeGroup.series) {
        row[item.key] = point.breakdown[item.key] ?? 0
      }
      return row
    })
  }, [activeGroup.points, activeGroup.series])

  return (
    <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-4 py-5')}>
      <CardHeader className='flex flex-row flex-wrap items-center justify-between gap-3 px-6 pb-0'>
        <div className='flex items-baseline gap-2.5'>
          <CardTitle className='text-[15px] font-semibold text-[#334155] dark:text-slate-200'>
            {props.costMode === 'cost'
              ? '上游真实成本（CNY）'
              : '消费金额（平台售价 · CNY）'}
          </CardTitle>
          <span className='text-2xl font-bold tracking-tight text-[#0F172A] tabular-nums dark:text-white'>
            ¥{props.totalCostCny.toFixed(2)}
          </span>
        </div>
        <div
          role='group'
          aria-label='消费趋势分组维度'
          className='inline-flex rounded-xl bg-[#E7EBF2] p-1 dark:bg-white/10'
        >
          <button
            type='button'
            aria-pressed={groupBy === 'api'}
            onClick={() => setGroupBy('api')}
            className={cn(
              'rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-all',
              groupBy === 'api'
                ? 'bg-white font-semibold text-[#0F172A] shadow-2xs dark:bg-[#2B303C] dark:text-white'
                : 'text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
            )}
          >
            调用类型
          </button>
          <button
            type='button'
            aria-pressed={groupBy === 'user'}
            onClick={() => setGroupBy('user')}
            className={cn(
              'rounded-lg px-3.5 py-1.5 text-[13px] font-medium transition-all',
              groupBy === 'user'
                ? 'bg-white font-semibold text-[#0F172A] shadow-2xs dark:bg-[#2B303C] dark:text-white'
                : 'text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-white'
            )}
          >
            用户
          </button>
        </div>
      </CardHeader>
      <CardContent className='space-y-4 px-6'>
        {chartData.length === 0 ? (
          <div className='flex h-64 items-center justify-center text-[13px] text-[#64748B] dark:text-[#94A3B8]'>
            当前时间范围内暂无消费趋势数据
          </div>
        ) : (
          <div className='h-72 w-full'>
            <ResponsiveContainer
              width='100%'
              height='100%'
              initialDimension={{ width: 640, height: 288 }}
            >
              <BarChart
                data={chartData}
                margin={{ top: 10, right: 12, left: 4, bottom: 4 }}
              >
                <CartesianGrid
                  vertical={false}
                  strokeDasharray='3 3'
                  stroke={LITE_ADMIN_CHART_GRID_STROKE}
                />
                <XAxis
                  dataKey='bucket'
                  tick={LITE_ADMIN_CHART_AXIS_TICK}
                  tickMargin={8}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={(value: number) => `¥${value}`}
                  tick={LITE_ADMIN_CHART_AXIS_TICK}
                  tickMargin={6}
                  axisLine={false}
                  tickLine={false}
                  width={60}
                />
                <Tooltip
                  cursor={LITE_ADMIN_CHART_CURSOR}
                  content={<CostTrendTooltip series={activeGroup.series} />}
                />
                {activeGroup.series.map((seriesItem, index) => {
                  const isTop = index === activeGroup.series.length - 1
                  return (
                    <Bar
                      key={seriesItem.key}
                      dataKey={seriesItem.key}
                      name={seriesItem.label}
                      stackId='cost'
                      fill={getSeriesColor(seriesItem, index)}
                      radius={isTop ? [4, 4, 0, 0] : [0, 0, 0, 0]}
                      maxBarSize={36}
                    />
                  )
                })}
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {activeGroup.series.length > 0 ? (
          <div className='flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-[#E6E9F0] pt-3.5 text-[13px] dark:border-white/10'>
            {activeGroup.series.map((seriesItem, index) => (
              <div
                key={seriesItem.key}
                className='flex items-center gap-2 tabular-nums'
              >
                <span
                  className='size-2.5 shrink-0 rounded-[3px]'
                  style={{ backgroundColor: getSeriesColor(seriesItem, index) }}
                />
                <span className='text-[#475569] dark:text-[#94A3B8]'>
                  {seriesItem.label}
                </span>
                <span className='font-semibold text-[#0F172A] dark:text-white'>
                  {formatCnyValue(seriesItem.total_cost_cny_exact)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
