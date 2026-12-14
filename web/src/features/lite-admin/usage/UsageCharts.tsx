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
import { useId } from 'react'
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'

import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { formatCompactNumber, formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  LITE_ADMIN_CHART_AXIS_TICK,
  LITE_ADMIN_CHART_CURSOR,
  LITE_ADMIN_CHART_GRID_STROKE,
  LITE_ADMIN_TONAL_CARD_CLASS,
} from '../surface'
import type { ApiDetailItem, ApiTimeSeriesPoint } from './types'

const COLOR_OUTPUT = '#1D4ED8'
const COLOR_INPUT_MISS = '#3B82F6'
const COLOR_INPUT_HIT = '#93C5FD'

type ChartTooltipEntry = {
  payload?: ApiTimeSeriesPoint
}

type CallsTooltipProps = {
  active?: boolean
  label?: string
  payload?: ChartTooltipEntry[]
}

function CallsTooltip(props: CallsTooltipProps) {
  if (!props.active || !props.payload || props.payload.length === 0) {
    return null
  }
  const point = props.payload[0]?.payload
  if (!point) return null

  return (
    <div className='min-w-48 rounded-xl border border-[#DCE2EC] bg-white/95 p-3 text-[13px] text-[#0F172A] shadow-lg backdrop-blur-xs dark:border-white/15 dark:bg-[#1E222B]/95 dark:text-slate-100'>
      <div className='mb-1.5 border-b border-[#EAEEF4] pb-1.5 font-semibold dark:border-white/10'>
        {props.label}
      </div>
      <div className='space-y-1 tabular-nums'>
        <div className='flex items-center justify-between gap-4'>
          <span className='text-[#475569] dark:text-[#94A3B8]'>成功次数</span>
          <span className='font-semibold'>
            {formatNumber(point.calls, 'zh-CN')}
          </span>
        </div>
        <div className='flex items-center justify-between gap-4'>
          <span className='text-[#475569] dark:text-[#94A3B8]'>失败次数</span>
          <span className='font-semibold'>
            {formatNumber(point.failed_calls, 'zh-CN')}
          </span>
        </div>
      </div>
    </div>
  )
}

type TokensTooltipProps = {
  active?: boolean
  label?: string
  payload?: ChartTooltipEntry[]
}

function TokensTooltip(props: TokensTooltipProps) {
  if (!props.active || !props.payload || props.payload.length === 0) {
    return null
  }
  const point = props.payload[0]?.payload
  if (!point) return null

  return (
    <div className='min-w-68 rounded-xl border border-[#DCE2EC] bg-white/95 p-3.5 text-[13px] text-[#0F172A] shadow-lg backdrop-blur-xs dark:border-white/15 dark:bg-[#1E222B]/95 dark:text-slate-100'>
      <div className='mb-2 flex items-center justify-between gap-4 border-b border-[#EAEEF4] pb-2 dark:border-white/10'>
        <span className='font-semibold'>{props.label}</span>
        <span className='font-semibold tabular-nums'>
          {formatNumber(point.total_tokens, 'zh-CN')}
        </span>
      </div>
      <div className='space-y-1.5 tabular-nums'>
        <div className='flex items-center justify-between gap-3'>
          <span className='flex items-center gap-2'>
            <span
              className='size-2.5 shrink-0 rounded-[3px]'
              style={{ backgroundColor: COLOR_INPUT_HIT }}
            />
            <span className='text-[#475569] dark:text-[#94A3B8]'>
              输入（命中缓存）
            </span>
          </span>
          <span className='font-semibold'>
            {formatNumber(point.input_cache_hit_tokens, 'zh-CN')}
          </span>
        </div>
        <div className='flex items-center justify-between gap-3'>
          <span className='flex items-center gap-2'>
            <span
              className='size-2.5 shrink-0 rounded-[3px]'
              style={{ backgroundColor: COLOR_INPUT_MISS }}
            />
            <span className='text-[#475569] dark:text-[#94A3B8]'>
              输入（未命中缓存）
              {point.cache_write_tokens > 0
                ? `（含缓存写入 ${formatNumber(point.cache_write_tokens, 'zh-CN')}）`
                : ''}
            </span>
          </span>
          <span className='font-semibold'>
            {formatNumber(point.input_cache_miss_tokens, 'zh-CN')}
          </span>
        </div>
        <div className='flex items-center justify-between gap-3'>
          <span className='flex items-center gap-2'>
            <span
              className='size-2.5 shrink-0 rounded-[3px]'
              style={{ backgroundColor: COLOR_OUTPUT }}
            />
            <span className='text-[#475569] dark:text-[#94A3B8]'>
              输出
              {point.reasoning_tokens > 0
                ? `（含思考 ${formatNumber(point.reasoning_tokens, 'zh-CN')}）`
                : ''}
            </span>
          </span>
          <span className='font-semibold'>
            {formatNumber(point.output_tokens, 'zh-CN')}
          </span>
        </div>
      </div>
    </div>
  )
}

type MeteredTooltipProps = {
  active?: boolean
  label?: string
  payload?: ChartTooltipEntry[]
  metricLabel: string
  metricUnit: string
}

function MeteredTooltip(props: MeteredTooltipProps) {
  if (!props.active || !props.payload || props.payload.length === 0) {
    return null
  }
  const point = props.payload[0]?.payload
  if (!point) return null

  return (
    <div className='min-w-48 rounded-xl border border-[#DCE2EC] bg-white/95 p-3 text-[13px] text-[#0F172A] shadow-lg backdrop-blur-xs dark:border-white/15 dark:bg-[#1E222B]/95 dark:text-slate-100'>
      <div className='mb-1.5 border-b border-[#EAEEF4] pb-1.5 font-semibold dark:border-white/10'>
        {props.label}
      </div>
      <div className='flex items-center justify-between gap-4 tabular-nums'>
        <span className='text-[#475569] dark:text-[#94A3B8]'>
          {props.metricLabel}
        </span>
        <span className='font-semibold'>
          {formatNumber(point.secondary_value, 'zh-CN')} {props.metricUnit}
        </span>
      </div>
    </div>
  )
}

type CallsAreaChartCardProps = {
  title?: string
  subtitle?: string
  totalCalls: number
  timeSeries: ApiTimeSeriesPoint[]
}

export function CallsAreaChartCard(props: CallsAreaChartCardProps) {
  const rawId = useId()
  const gradientId = `calls-area-${rawId.replaceAll(':', '')}`
  const cardTitle = props.title ?? 'API 请求次数'

  return (
    <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-3 py-5')}>
      <CardHeader className='flex flex-row items-start justify-between gap-3 px-6 pb-0'>
        <div className='space-y-0.5'>
          <CardTitle
            className={
              props.subtitle
                ? 'text-[15px] font-semibold text-[#0F172A] dark:text-white'
                : 'text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'
            }
          >
            {cardTitle}
          </CardTitle>
          {props.subtitle ? (
            <div className='text-[13px] text-[#526075] dark:text-[#94A3B8]'>
              {props.subtitle}
            </div>
          ) : null}
        </div>
        <span className='text-2xl font-bold tracking-tight text-[#0F172A] tabular-nums dark:text-white'>
          {formatNumber(props.totalCalls, 'zh-CN')}
        </span>
      </CardHeader>
      <CardContent className='px-6'>
        <div className='h-56 w-full'>
          <ResponsiveContainer
            width='100%'
            height='100%'
            initialDimension={{ width: 420, height: 224 }}
          >
            <AreaChart
              data={props.timeSeries}
              margin={{ top: 10, right: 10, left: 0, bottom: 4 }}
            >
              <defs>
                <linearGradient id={gradientId} x1='0' y1='0' x2='0' y2='1'>
                  <stop offset='5%' stopColor='#2563EB' stopOpacity={0.28} />
                  <stop offset='95%' stopColor='#2563EB' stopOpacity={0.03} />
                </linearGradient>
              </defs>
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
                tickFormatter={(value: number) =>
                  formatCompactNumber(value, 'zh-CN')
                }
                tick={LITE_ADMIN_CHART_AXIS_TICK}
                tickMargin={6}
                axisLine={false}
                tickLine={false}
                width={48}
              />
              <Tooltip content={<CallsTooltip />} />
              <Area
                type='monotone'
                dataKey='calls'
                stroke='#2563EB'
                strokeWidth={2.2}
                fill={`url(#${gradientId})`}
                activeDot={{
                  r: 4.5,
                  fill: '#2563EB',
                  stroke: '#FFFFFF',
                  strokeWidth: 2,
                }}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  )
}

type TokensStackedChartCardProps = {
  item: ApiDetailItem
}

export function TokensStackedChartCard(props: TokensStackedChartCardProps) {
  const cacheRateText =
    props.item.cache_hit_rate === null
      ? '缓存命中 —'
      : `缓存命中 ${(props.item.cache_hit_rate * 100).toFixed(1)}%`

  return (
    <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-3 py-5')}>
      <CardHeader className='flex flex-row items-center justify-between gap-3 px-6 pb-0'>
        <div className='flex items-baseline gap-2.5'>
          <CardTitle className='text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
            Tokens(令牌)
          </CardTitle>
          <span className='text-2xl font-bold tracking-tight text-[#0F172A] tabular-nums dark:text-white'>
            {formatNumber(props.item.total_tokens, 'zh-CN')}
          </span>
        </div>
        <Badge
          variant='secondary'
          className='h-auto rounded-full border border-[#DCE2EC] bg-white px-2.5 py-1 text-[12px] font-medium text-[#1D4ED8] tabular-nums shadow-2xs dark:border-white/10 dark:bg-[#252A36] dark:text-blue-300'
        >
          {cacheRateText}
        </Badge>
      </CardHeader>
      <CardContent className='space-y-3 px-6'>
        <div className='h-56 w-full'>
          <ResponsiveContainer
            width='100%'
            height='100%'
            initialDimension={{ width: 420, height: 224 }}
          >
            <BarChart
              data={props.item.time_series}
              margin={{ top: 10, right: 10, left: 0, bottom: 4 }}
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
                tickFormatter={(value: number) =>
                  formatCompactNumber(value, 'zh-CN')
                }
                tick={LITE_ADMIN_CHART_AXIS_TICK}
                tickMargin={6}
                axisLine={false}
                tickLine={false}
                width={52}
              />
              <Tooltip
                cursor={LITE_ADMIN_CHART_CURSOR}
                content={<TokensTooltip />}
              />
              <Bar
                dataKey='output_tokens'
                name='输出'
                stackId='tokens'
                fill={COLOR_OUTPUT}
                maxBarSize={30}
              />
              <Bar
                dataKey='input_cache_miss_tokens'
                name='输入（未命中缓存）'
                stackId='tokens'
                fill={COLOR_INPUT_MISS}
                maxBarSize={30}
              />
              <Bar
                dataKey='input_cache_hit_tokens'
                name='输入（命中缓存）'
                stackId='tokens'
                fill={COLOR_INPUT_HIT}
                radius={[4, 4, 0, 0]}
                maxBarSize={30}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div className='flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-[#526075] dark:text-[#94A3B8]'>
          <span className='inline-flex items-center gap-1.5'>
            <span
              className='size-2.5 rounded-[3px]'
              style={{ backgroundColor: COLOR_OUTPUT }}
            />
            <span>输出</span>
          </span>
          <span className='inline-flex items-center gap-1.5'>
            <span
              className='size-2.5 rounded-[3px]'
              style={{ backgroundColor: COLOR_INPUT_MISS }}
            />
            <span>未命中缓存</span>
          </span>
          <span className='inline-flex items-center gap-1.5'>
            <span
              className='size-2.5 rounded-[3px]'
              style={{ backgroundColor: COLOR_INPUT_HIT }}
            />
            <span>命中缓存</span>
          </span>
        </div>
      </CardContent>
    </Card>
  )
}

type MeteredAreaChartCardProps = {
  item: ApiDetailItem
}

export function MeteredAreaChartCard(props: MeteredAreaChartCardProps) {
  const rawId = useId()
  const gradientId = `metered-area-${rawId.replaceAll(':', '')}`
  const metricLabel = props.item.secondary_metric_label || '用量'
  const metricUnit = props.item.secondary_metric_unit || ''
  const titleText = metricUnit ? `${metricLabel}（${metricUnit}）` : metricLabel

  return (
    <Card className={cn(LITE_ADMIN_TONAL_CARD_CLASS, 'gap-3 py-5')}>
      <CardHeader className='flex flex-row items-center justify-between gap-3 px-6 pb-0'>
        <CardTitle className='text-[14px] font-medium text-[#475569] dark:text-[#94A3B8]'>
          {titleText}
        </CardTitle>
        <span className='text-2xl font-bold tracking-tight text-[#0F172A] tabular-nums dark:text-white'>
          {formatNumber(props.item.secondary_total, 'zh-CN')}
        </span>
      </CardHeader>
      <CardContent className='px-6'>
        <div className='h-56 w-full'>
          <ResponsiveContainer
            width='100%'
            height='100%'
            initialDimension={{ width: 420, height: 224 }}
          >
            <AreaChart
              data={props.item.time_series}
              margin={{ top: 10, right: 10, left: 0, bottom: 4 }}
            >
              <defs>
                <linearGradient id={gradientId} x1='0' y1='0' x2='0' y2='1'>
                  <stop offset='5%' stopColor='#2563EB' stopOpacity={0.28} />
                  <stop offset='95%' stopColor='#2563EB' stopOpacity={0.03} />
                </linearGradient>
              </defs>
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
                tickFormatter={(value: number) =>
                  formatCompactNumber(value, 'zh-CN')
                }
                tick={LITE_ADMIN_CHART_AXIS_TICK}
                tickMargin={6}
                axisLine={false}
                tickLine={false}
                width={48}
              />
              <Tooltip
                content={
                  <MeteredTooltip
                    metricLabel={metricLabel}
                    metricUnit={metricUnit}
                  />
                }
              />
              <Area
                type='monotone'
                dataKey='secondary_value'
                stroke='#2563EB'
                strokeWidth={2.2}
                fill={`url(#${gradientId})`}
                activeDot={{
                  r: 4.5,
                  fill: '#2563EB',
                  stroke: '#FFFFFF',
                  strokeWidth: 2,
                }}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </CardContent>
    </Card>
  )
}
