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

import { ErrorState } from '@/components/error-state'
import { Skeleton } from '@/components/ui/skeleton'

import { exportUsageStatsCsv, fetchUsageStats } from './api'
import { ApiDetailSection } from './ApiDetailSection'
import { CostTrendChart } from './CostTrendChart'
import type { UsageStatsFilters, UsageStatsResponse } from './types'
import { UsageFilterBar } from './UsageFilterBar'
import { UsageSummaryCards } from './UsageSummaryCards'

const EMPTY_FILTER_OPTIONS = {
  apis: [],
  users: [],
}

type UsageStatsPanelProps = {
  filters: UsageStatsFilters
  onFiltersChange: (next: UsageStatsFilters) => void
}

export function UsageStatsPanel(props: UsageStatsPanelProps) {
  const [data, setData] = useState<UsageStatsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [reloadToken, setReloadToken] = useState(0)

  const handleRetry = useCallback(() => {
    setReloadToken((current) => current + 1)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')

    fetchUsageStats(props.filters, controller.signal)
      .then((nextData) => {
        if (!controller.signal.aborted) {
          setData(nextData)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return
        const message =
          err instanceof Error ? err.message : '获取 API 用量统计失败'
        setError(message)
        setLoading(false)
      })

    return () => {
      controller.abort()
    }
  }, [props.filters, reloadToken])

  const handleExport = useCallback(async () => {
    setExportError('')
    setExporting(true)
    try {
      await exportUsageStatsCsv(props.filters)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '导出 CSV 失败'
      setExportError(message)
    } finally {
      setExporting(false)
    }
  }, [props.filters])

  return (
    <div className='space-y-6'>
      <UsageFilterBar
        filters={props.filters}
        filterOptions={data?.filter_options ?? EMPTY_FILTER_OPTIONS}
        meta={data?.meta}
        exporting={exporting}
        onChange={props.onFiltersChange}
        onExport={() => {
          void handleExport()
        }}
      />

      {exportError ? (
        <div className='text-destructive text-[13px] font-medium'>
          {exportError}
        </div>
      ) : null}

      {error && !data ? (
        <ErrorState
          title='加载用量统计失败'
          description={error}
          onRetry={handleRetry}
        />
      ) : null}

      {error && data ? (
        <div className='border-destructive/30 bg-destructive/5 text-destructive flex items-center justify-between rounded-xl border px-4 py-2.5 text-[13px]'>
          <span>刷新数据失败：{error}</span>
          <button
            type='button'
            onClick={handleRetry}
            className='font-medium underline underline-offset-4'
          >
            重试
          </button>
        </div>
      ) : null}

      {loading && !data ? (
        <div className='space-y-6'>
          <div className='grid grid-cols-1 gap-4 md:grid-cols-3'>
            <Skeleton className='h-32 rounded-2xl' />
            <Skeleton className='h-32 rounded-2xl' />
            <Skeleton className='h-32 rounded-2xl' />
          </div>
          <Skeleton className='h-96 rounded-2xl' />
          <div className='grid grid-cols-1 gap-4 lg:grid-cols-2'>
            <Skeleton className='h-72 rounded-2xl' />
            <Skeleton className='h-72 rounded-2xl' />
          </div>
        </div>
      ) : null}

      {data ? (
        <div
          className={
            loading
              ? 'space-y-6 opacity-75 transition-opacity'
              : 'space-y-6 transition-opacity'
          }
        >
          <UsageSummaryCards
            summary={data.summary}
            includeSystem={props.filters.include_system}
            costMode={data.meta?.cost_mode ?? props.filters.cost_mode}
          />
          <CostTrendChart
            costTrend={data.cost_trend}
            totalCostCny={data.summary.total_cost_cny}
            costMode={data.meta?.cost_mode ?? props.filters.cost_mode}
          />
          <ApiDetailSection apiDetails={data.api_details} />
        </div>
      ) : null}
    </div>
  )
}
