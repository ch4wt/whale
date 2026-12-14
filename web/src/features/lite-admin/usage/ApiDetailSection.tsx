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

import { EmptyState } from '@/components/empty-state'
import { Switch } from '@/components/ui/switch'

import type { ApiDetailItem } from './types'
import {
  CallsAreaChartCard,
  MeteredAreaChartCard,
  TokensStackedChartCard,
} from './UsageCharts'

type LayoutSegment =
  | { kind: 'single'; item: ApiDetailItem }
  | { kind: 'request-group'; key: string; items: ApiDetailItem[] }

function groupApiDetailsForLayout(items: ApiDetailItem[]): LayoutSegment[] {
  const segments: LayoutSegment[] = []
  let pendingRequests: ApiDetailItem[] = []

  const flushRequests = () => {
    if (pendingRequests.length === 0) return
    segments.push({
      kind: 'request-group',
      key: `req-${pendingRequests.map((entry) => entry.api_id).join(',')}`,
      items: pendingRequests,
    })
    pendingRequests = []
  }

  for (const item of items) {
    if (item.billing_unit_type === 'request') {
      pendingRequests.push(item)
      continue
    }
    flushRequests()
    segments.push({ kind: 'single', item })
  }
  flushRequests()
  return segments
}

type ApiDetailSectionProps = {
  apiDetails: ApiDetailItem[]
}

export function ApiDetailSection(props: ApiDetailSectionProps) {
  const [showEmptyApis, setShowEmptyApis] = useState(false)

  const visibleItems = useMemo(() => {
    if (showEmptyApis) return props.apiDetails
    return props.apiDetails.filter(
      (item) => item.total_calls > 0 || item.failed_calls > 0
    )
  }, [props.apiDetails, showEmptyApis])

  const layoutSegments = useMemo(
    () => groupApiDetailsForLayout(visibleItems),
    [visibleItems]
  )

  return (
    <section className='space-y-5 pt-1'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <h2 className='text-lg font-semibold tracking-tight text-[#0F172A] dark:text-white'>
          API 调用明细
        </h2>
        <div className='flex items-center gap-2'>
          <Switch
            id='usage-show-empty-apis'
            size='sm'
            checked={showEmptyApis}
            onCheckedChange={setShowEmptyApis}
            aria-label='显示无调用 API'
          />
          <label
            htmlFor='usage-show-empty-apis'
            className='cursor-pointer text-[13px] font-medium text-[#475569] select-none dark:text-[#94A3B8]'
          >
            显示无调用 API
          </label>
        </div>
      </div>

      {layoutSegments.length === 0 ? (
        <EmptyState
          bordered
          className='min-h-52 rounded-2xl border-[#E5E8F0] bg-[#F5F6F9] dark:border-white/10 dark:bg-[#1B1E25]'
          title='暂无 API 调用数据'
          description='当前筛选条件下没有产生调用记录，可调整时间范围或开启「显示无调用 API」。'
        />
      ) : (
        <div className='space-y-7'>
          {layoutSegments.map((segment) => {
            if (segment.kind === 'request-group') {
              return (
                <div
                  key={segment.key}
                  data-slot='request-card-grid'
                  className='grid grid-cols-1 gap-4 lg:grid-cols-2'
                >
                  {segment.items.map((item) => (
                    <div
                      key={item.api_id}
                      data-api-id={item.api_id}
                      data-template='request'
                    >
                      <CallsAreaChartCard
                        title={item.display_name}
                        subtitle='API 请求次数'
                        totalCalls={item.total_calls}
                        timeSeries={item.time_series}
                      />
                    </div>
                  ))}
                </div>
              )
            }

            const item = segment.item
            if (item.billing_unit_type === 'metered') {
              return (
                <div
                  key={item.api_id}
                  data-api-id={item.api_id}
                  data-template='metered'
                  className='space-y-3'
                >
                  <h3 className='text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-white'>
                    {item.display_name}
                  </h3>
                  <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
                    <CallsAreaChartCard
                      totalCalls={item.total_calls}
                      timeSeries={item.time_series}
                    />
                    <MeteredAreaChartCard item={item} />
                  </div>
                </div>
              )
            }

            return (
              <div
                key={item.api_id}
                data-api-id={item.api_id}
                data-template='token'
                className='space-y-3'
              >
                <h3 className='text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-white'>
                  {item.display_name}
                </h3>
                <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
                  <CallsAreaChartCard
                    totalCalls={item.total_calls}
                    timeSeries={item.time_series}
                  />
                  <TokensStackedChartCard item={item} />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}
