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
import type { UsageCostMode, UsageRange, UsageStatsFilters } from './types'

export const DEFAULT_USAGE_FILTERS: UsageStatsFilters = {
  range: '30d',
  start_date: '',
  end_date: '',
  api_ids: [],
  user_ids: [],
  include_system: false,
  cost_mode: 'pricing',
}

const VALID_RANGES = new Set<UsageRange>([
  'today',
  'yesterday',
  '7d',
  '30d',
  'month',
  'all',
  'custom',
])

const USAGE_PARAM_KEYS = [
  'range',
  'start_date',
  'end_date',
  'api_ids',
  'user_ids',
  'include_system',
  'cost_mode',
] as const

function parseCommaList(raw: string | null): string[] {
  if (!raw) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      result.push(trimmed)
    }
  }
  return result
}

export function isUsageTabInSearch(search: string): boolean {
  const params = new URLSearchParams(search)
  return params.get('tab') === 'usage'
}

export function parseUsageFiltersFromSearch(search: string): UsageStatsFilters {
  const params = new URLSearchParams(search)
  const rawRange = params.get('range') as UsageRange | null
  const range: UsageRange =
    rawRange && VALID_RANGES.has(rawRange) ? rawRange : '30d'
  const costMode: UsageCostMode =
    params.get('cost_mode') === 'cost' ? 'cost' : 'pricing'

  return {
    range,
    start_date: range === 'custom' ? (params.get('start_date') ?? '') : '',
    end_date: range === 'custom' ? (params.get('end_date') ?? '') : '',
    api_ids: parseCommaList(params.get('api_ids')),
    user_ids: parseCommaList(params.get('user_ids')),
    include_system: params.get('include_system') === 'true',
    cost_mode: costMode,
  }
}

export function buildUsageSearchParams(
  filters: UsageStatsFilters,
  existingSearch?: string
): URLSearchParams {
  const params = new URLSearchParams(existingSearch ?? '')
  for (const key of USAGE_PARAM_KEYS) {
    params.delete(key)
  }
  params.set('tab', 'usage')
  if (filters.user_ids.length > 0) {
    params.set('user_ids', filters.user_ids.join(','))
  }
  if (filters.api_ids.length > 0) {
    params.set('api_ids', filters.api_ids.join(','))
  }
  if (filters.range !== '30d') {
    params.set('range', filters.range)
  }
  if (filters.range === 'custom') {
    if (filters.start_date) params.set('start_date', filters.start_date)
    if (filters.end_date) params.set('end_date', filters.end_date)
  }
  if (filters.include_system) {
    params.set('include_system', 'true')
  }
  if (filters.cost_mode === 'cost') {
    params.set('cost_mode', 'cost')
  }
  return params
}

export function syncUsageUrl(filters: UsageStatsFilters): void {
  const params = buildUsageSearchParams(filters, window.location.search)
  const query = params.toString()
  const nextUrl = query
    ? `${window.location.pathname}?${query}`
    : window.location.pathname
  window.history.replaceState(null, '', nextUrl)
}

export function clearUsageUrlParams(): void {
  const params = new URLSearchParams(window.location.search)
  if (params.get('tab') === 'usage') {
    params.delete('tab')
  }
  for (const key of USAGE_PARAM_KEYS) {
    params.delete(key)
  }
  const query = params.toString()
  const nextUrl = query
    ? `${window.location.pathname}?${query}`
    : window.location.pathname
  window.history.replaceState(null, '', nextUrl)
}
