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

export type UsageRange =
  | 'today'
  | 'yesterday'
  | '7d'
  | '30d'
  | 'month'
  | 'all'
  | 'custom'

export type UsageCostMode = 'pricing' | 'cost'

export type UsageStatsFilters = {
  range: UsageRange
  start_date: string
  end_date: string
  api_ids: string[]
  user_ids: string[]
  include_system: boolean
  cost_mode: UsageCostMode
}

export type UsageMeta = {
  timezone: string
  timezone_label: string
  range: string
  start_date: string
  end_date: string
  granularity: 'hour' | 'day'
  include_system: boolean
  cost_mode?: UsageCostMode
  currency: string
}

export type UsageSummary = {
  total_cost_cny: number
  total_cost_cny_exact: number
  total_quota: number
  total_calls: number
  failed_calls: number
  success_rate: number | null
  total_tokens: number
  input_cache_hit_tokens: number
  input_cache_miss_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  cache_hit_rate: number | null
  pricing_total_cny?: number
  pricing_total_cny_exact?: number
  actual_cost_total_cny?: number
  actual_cost_total_cny_exact?: number
  base_cost_total_cny?: number
  paid_used_cny?: number
  gift_used_cny?: number
  business_actual_cost_cny?: number
  internal_actual_cost_cny?: number
}

export type CostSeriesItem = {
  key: string
  label: string
  user_id?: number
  is_others?: boolean
  total_cost_cny: number
  total_cost_cny_exact: number
}

export type CostTrendPoint = {
  bucket: string
  total_cost_cny: number
  total_cost_cny_exact: number
  breakdown: Record<string, number>
}

export type CostTrendGroup = {
  series: CostSeriesItem[]
  points: CostTrendPoint[]
}

export type CostTrend = {
  buckets: string[]
  by_api: CostTrendGroup
  by_user: CostTrendGroup
}

export type BillingUnitType = 'token' | 'metered' | 'request'

export type ApiTimeSeriesPoint = {
  bucket: string
  calls: number
  failed_calls: number
  cost_cny: number
  secondary_value: number
  total_tokens: number
  input_cache_hit_tokens: number
  input_cache_miss_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
}

export type ApiDetailItem = {
  api_id: string
  display_name: string
  category: string
  billing_unit_type: BillingUnitType
  secondary_metric_label: string
  secondary_metric_unit: string
  total_calls: number
  failed_calls: number
  total_cost_cny: number
  total_cost_cny_exact: number
  secondary_total: number
  total_tokens: number
  input_cache_hit_tokens: number
  input_cache_miss_tokens: number
  cache_write_tokens: number
  output_tokens: number
  reasoning_tokens: number
  cache_hit_rate: number | null
  time_series: ApiTimeSeriesPoint[]
}

export type ApiFilterOption = {
  api_id: string
  display_name: string
  category: string
  billing_unit_type: BillingUnitType
  total_calls: number
}

export type UserFilterOption = {
  id: number
  key: string
  username: string
  phone: string
  authing_id: string
  role: number
  status: number
  is_deleted: boolean
  is_disabled: boolean
  is_system: boolean
  label: string
}

export type UsageFilterOptions = {
  apis: ApiFilterOption[]
  users: UserFilterOption[]
}

export type UsageStatsResponse = {
  meta: UsageMeta
  summary: UsageSummary
  cost_trend: CostTrend
  api_details: ApiDetailItem[]
  filter_options: UsageFilterOptions
}
