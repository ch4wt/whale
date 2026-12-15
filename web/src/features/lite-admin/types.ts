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

export type PlatformCashFlow = {
  user_topup_cny: number
  redemption_paid_cny: number
  offline_topup_cny: number
  cash_refund_cny: number
  net_user_cash_in_cny: number
  upstream_actual_paid_cny: number
  upstream_credited_face_cny: number
  net_cash_flow_cny: number
}

export type PlatformPnl = {
  business_paid_used_cny: number
  business_gift_used_cny: number
  business_total_used_cny: number
  business_base_cost_cny: number
  business_actual_cost_cny: number
  internal_admin_cost_cny: number
  system_test_cost_cny: number
  system_feature_cost_cny: number
  internal_total_actual_cost_cny: number
  gross_profit_cny: number
  realized_net_profit_cny: number
}

export type PlatformBalanceLiability = {
  user_paid_balance_cny: number
  user_gift_balance_cny: number
  user_total_balance_cny: number
  default_group_ratio: number
  max_gift_cost_exposure_cny: number
  gift_granted_total_cny: number
  gift_used_total_cny: number
  gift_reclaimed_total_cny: number
  gift_revoked_total_cny: number
}

export type UnsupportedChannelInfo = {
  channel_id: number
  channel_name: string
  reason: string
}

export type PlatformReconciliation = {
  reconciliation_available: boolean
  supported_channel_count: number
  unsupported_channel_count: number
  upstream_live_balance_cny: number
  supported_credited_face_cny: number
  supported_base_used_cny: number
  expected_upstream_balance_cny: number
  reconciliation_diff_cny: number
  unsupported_channels?: UnsupportedChannelInfo[]
}

export type UpstreamChannelItem = {
  channel_id: number
  channel_name: string
  base_url: string
  cost_ratio: number
  balance_supported: boolean
  balance_cny: number | null
  status: 'ok' | 'unsupported' | 'error'
  message?: string
}

export type LedgerIdentity = {
  id: number
  code: string
  name: string
  passed: boolean
  actual_quota?: number
  expected_quota?: number
  diff_quota?: number
  tolerance_quota?: number
  violation_count?: number
}

export type LedgerHealth = {
  healthy: boolean
  identities: LedgerIdentity[]
}

export type PlatformOverview = {
  key_count?: number
  key_masked?: string
  base_url?: string
  upstream_snapshot_at?: number
  audit_cutoff_at?: number
  has_estimated_legacy_logs?: boolean
  estimated_legacy_log_count?: number
  upstream_topped_up: number
  upstream_balance: number
  upstream_used: number
  user_paid: number
  user_used: number
  user_balance: number
  user_gift: number
  gross_profit: number
  net_profit: number
  cash_flow?: PlatformCashFlow
  pnl?: PlatformPnl
  balance_liability?: PlatformBalanceLiability
  reconciliation?: PlatformReconciliation
  upstream_channels?: UpstreamChannelItem[]
  ledger_health?: LedgerHealth
}

export type PlatformKey = {
  id: number
  name: string
  base_url: string
  key_masked: string
  status: number
  balance: number | null
  models: string
  cost_ratio?: number
  balance_supported?: boolean
  balance_status?: 'ok' | 'unsupported' | 'error'
  balance_message?: string
}

export type UpstreamProcurement = {
  id: number
  channel_id: number
  provider_name: string
  actual_paid_cny: number
  credited_face_cny: number
  procured_at: number
  invoice_ref: string
  note: string
  status: 'active' | 'voided'
  created_by: number
  voided_by: number
  voided_at: number
  void_reason: string
  created_at: number
  updated_at: number
}

export type ProcurementListResponse = {
  items: UpstreamProcurement[]
  total: number
  summary: {
    active_actual_paid_cny: number
    active_credited_face_cny: number
  }
}

export type WalletAdjustType =
  | 'offline_topup'
  | 'cash_refund'
  | 'manual_gift'
  | 'revoke_gift'
  | 'error_correction'
  | 'internal_grant'

export type WalletTarget = 'paid' | 'gift'

export type WalletAdjustment = {
  id: number
  user_id: number
  operator_id: number
  adjust_type: WalletAdjustType
  wallet_target: WalletTarget
  delta_quota: number
  amount_cny: number
  paid_before: number
  paid_after: number
  gift_before: number
  gift_after: number
  gift_expire_days: number
  gift_record_id: number
  note: string
  request_ip: string
  created_at: number
}

export type UserRow = {
  id: number
  username: string
  role: number
  status: number
  phone?: string
  authing_id?: string
  wechat_unionid?: string
  request_count: number
  api_call_count?: number
  created_at?: number
  topped_up: number
  gift?: number
  paid_balance?: number
  gift_balance?: number
  gift_granted?: number
  paid_total?: number
  balance: number
  used: number
  total: number
}

export const QUOTA_PER_UNIT_CNY = 500_000

export function formatCny(value: number | null | undefined): string {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 0
  const prefix = num < 0 ? '-¥' : '¥'
  return `${prefix}${Math.abs(num).toFixed(2)}`
}

export function formatSignedCny(value: number | null | undefined): string {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 0
  if (num > 0) return `+¥${num.toFixed(2)}`
  if (num < 0) return `-¥${Math.abs(num).toFixed(2)}`
  return '¥0.00'
}

export function formatQuotaAsCny(quota: number | undefined): string {
  if (typeof quota !== 'number' || !Number.isFinite(quota)) return '—'
  const cny = quota / QUOTA_PER_UNIT_CNY
  const prefix = cny < 0 ? '-¥' : '¥'
  return `${prefix}${Math.abs(cny).toFixed(4)}`
}

export function formatDateTimeCn(timestamp?: number): string {
  if (!timestamp || timestamp <= 0) return '—'
  return new Date(timestamp * 1000).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}
