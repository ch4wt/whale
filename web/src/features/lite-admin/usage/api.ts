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
import { api } from '@/lib/api'
import dayjs from '@/lib/dayjs'

import type { UsageStatsFilters, UsageStatsResponse } from './types'

export function buildUsageApiQueryParams(
  filters: UsageStatsFilters
): URLSearchParams {
  const params = new URLSearchParams()
  params.set('range', filters.range)
  if (filters.range === 'custom') {
    if (filters.start_date) params.set('start_date', filters.start_date)
    if (filters.end_date) params.set('end_date', filters.end_date)
  }
  if (filters.api_ids.length > 0) {
    params.set('api_ids', filters.api_ids.join(','))
  }
  if (filters.user_ids.length > 0) {
    params.set('user_ids', filters.user_ids.join(','))
  }
  params.set('include_system', filters.include_system ? 'true' : 'false')
  params.set('cost_mode', filters.cost_mode)
  return params
}

export async function fetchUsageStats(
  filters: UsageStatsFilters,
  signal?: AbortSignal
): Promise<UsageStatsResponse> {
  const params = buildUsageApiQueryParams(filters)
  const response = await api.get<{
    success?: boolean
    message?: string
    data?: UsageStatsResponse
  }>(`/api/user/platform/usage/stats?${params.toString()}`, {
    skipErrorHandler: true,
    signal,
  })
  const payload = response.data
  if (payload?.success === false) {
    throw new Error(payload.message || '获取 API 用量统计失败')
  }
  if (!payload?.data) {
    throw new Error('用量统计返回数据为空')
  }
  return payload.data
}

export async function exportUsageStatsCsv(
  filters: UsageStatsFilters
): Promise<void> {
  const params = buildUsageApiQueryParams(filters)
  const response = await api.get<Blob>(
    `/api/user/platform/usage/export?${params.toString()}`,
    {
      responseType: 'blob',
      skipErrorHandler: true,
    }
  )
  const blob =
    response.data instanceof Blob
      ? response.data
      : new Blob([String(response.data ?? '')], {
          type: 'text/csv;charset=utf-8;',
        })
  const objectUrl = URL.createObjectURL(blob)
  const filename = `api-usage-${dayjs().format('YYYYMMDD-HHmmss')}.csv`
  try {
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = filename
    anchor.style.display = 'none'
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
