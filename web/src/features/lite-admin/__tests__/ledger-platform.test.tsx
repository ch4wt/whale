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
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { LiteAdmin } from '../index'
import { LedgerHealthPanel } from '../LedgerHealthPanel'
import type { PlatformKey, PlatformOverview, UserRow } from '../types'
import { WalletAdjustDialog } from '../WalletAdjustDialog'

function createPlatformOverviewFixture(
  overrides?: Partial<PlatformOverview>
): PlatformOverview {
  return {
    key_count: 2,
    upstream_snapshot_at: 1765790000,
    audit_cutoff_at: 1765700000,
    has_estimated_legacy_logs: false,
    estimated_legacy_log_count: 0,
    upstream_topped_up: 500,
    upstream_balance: 320.5,
    upstream_used: 97,
    user_paid: 200,
    user_used: 150,
    user_balance: 80,
    user_gift: 20,
    gross_profit: 60,
    net_profit: 23,
    cash_flow: {
      user_topup_cny: 180,
      redemption_paid_cny: 10,
      offline_topup_cny: 20,
      cash_refund_cny: 10,
      net_user_cash_in_cny: 200,
      upstream_actual_paid_cny: 450,
      upstream_credited_face_cny: 500,
      net_cash_flow_cny: -250,
    },
    pnl: {
      business_paid_used_cny: 120,
      business_gift_used_cny: 30,
      business_total_used_cny: 150,
      business_base_cost_cny: 100,
      business_actual_cost_cny: 90,
      internal_admin_cost_cny: 5,
      system_test_cost_cny: 1.2,
      system_feature_cost_cny: 0.8,
      internal_total_actual_cost_cny: 7,
      gross_profit_cny: 60,
      realized_net_profit_cny: 23,
    },
    balance_liability: {
      user_paid_balance_cny: 60,
      user_gift_balance_cny: 20,
      user_total_balance_cny: 80,
      default_group_ratio: 1.5,
      max_gift_cost_exposure_cny: 13.33,
      gift_granted_total_cny: 60,
      gift_used_total_cny: 30,
      gift_reclaimed_total_cny: 8,
      gift_revoked_total_cny: 2,
    },
    reconciliation: {
      reconciliation_available: true,
      supported_channel_count: 1,
      unsupported_channel_count: 1,
      upstream_live_balance_cny: 320.5,
      supported_credited_face_cny: 500,
      supported_base_used_cny: 179.5,
      expected_upstream_balance_cny: 320.5,
      reconciliation_diff_cny: 0,
      unsupported_channels: [
        {
          channel_id: 2,
          channel_name: 'mindra',
          reason: 'upstream does not support /user/balance',
        },
      ],
    },
    ledger_health: {
      healthy: true,
      identities: [
        {
          id: 1,
          code: 'wallet_conservation',
          name: '双钱包守恒',
          passed: true,
          actual_quota: 40000000,
          expected_quota: 40000000,
          diff_quota: 0,
          tolerance_quota: 0,
        },
        {
          id: 2,
          code: 'log_integrity',
          name: '消费日志完整性',
          passed: true,
          violation_count: 0,
        },
        {
          id: 3,
          code: 'cash_deferred_revenue',
          name: '实付预收款平账',
          passed: true,
          actual_quota: 30000000,
          expected_quota: 30000000,
          diff_quota: 0,
          tolerance_quota: 1,
        },
        {
          id: 4,
          code: 'gift_liability',
          name: '赠金负债平账',
          passed: true,
          actual_quota: 10000000,
          expected_quota: 10000000,
          diff_quota: 0,
          tolerance_quota: 1,
        },
        {
          id: 5,
          code: 'dual_profit_match',
          name: '双利润公式一致',
          passed: true,
          actual_quota: 11500000,
          expected_quota: 11500000,
          diff_quota: 0,
          tolerance_quota: 0,
        },
      ],
    },
    ...overrides,
  }
}

const SAMPLE_KEYS: PlatformKey[] = [
  {
    id: 1,
    name: 'DeepSeek Official',
    base_url: 'https://api.deepseek.com',
    key_masked: 'sk-ds****1234',
    status: 1,
    balance: 320.5,
    models: 'deepseek-chat',
    cost_ratio: 1,
    balance_supported: true,
    balance_status: 'ok',
  },
  {
    id: 2,
    name: 'mindra',
    base_url: 'https://api.mindra.example',
    key_masked: 'sk-md****5678',
    status: 1,
    balance: null,
    models: 'claude-sonnet',
    cost_ratio: 0.8,
    balance_supported: false,
    balance_status: 'unsupported',
    balance_message: 'upstream does not support /user/balance',
  },
  {
    id: 3,
    name: 'deepseek-err',
    base_url: 'https://api.deepseek.com',
    key_masked: 'sk-er****9999',
    status: 1,
    balance: null,
    models: 'deepseek-chat',
    cost_ratio: 1,
    balance_supported: false,
    balance_status: 'error',
    balance_message: 'dial tcp: lookup api.deepseek.com: no such host',
  },
]

const SAMPLE_USER: UserRow = {
  id: 12,
  username: 'alice',
  role: 1,
  status: 1,
  request_count: 10,
  api_call_count: 8,
  topped_up: 100,
  paid_balance: 60,
  gift_balance: 20,
  gift: 20,
  balance: 80,
  used: 40,
  total: 120,
  created_at: 1765700000,
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('LiteAdmin 3-layer ledger, N/A balance, cost_ratio, and procurements', () => {
  it('renders healthy 5/5 badge, N/A balance for mindra, 3-layer ledger cards, and saves explicit cost_ratio=0', async () => {
    const auth = useAuthStore.getState().auth
    const previousUser = auth.user
    const previousHref = window.location.href
    window.history.replaceState(null, '', '/lite')

    const overview = createPlatformOverviewFixture()
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/api/user/platform/overview') {
        return { data: { success: true, data: overview } }
      }
      if (url === '/api/user/platform/keys') {
        return { data: { success: true, data: { items: SAMPLE_KEYS } } }
      }
      if (url === '/api/user/platform/settings') {
        return {
          data: {
            data: { new_user_gift: 1, group_ratio: 1.5, log_chat_content: false },
          },
        }
      }
      if (url.startsWith('/api/user/platform/procurements')) {
        return {
          data: {
            success: true,
            data: {
              items: [
                {
                  id: 101,
                  channel_id: 1,
                  provider_name: 'DeepSeek',
                  actual_paid_cny: 450,
                  credited_face_cny: 500,
                  procured_at: 1765790000,
                  invoice_ref: 'INV-001',
                  note: '8折充值',
                  status: 'active',
                  created_by: 1,
                  voided_by: 0,
                  voided_at: 0,
                  void_reason: '',
                  created_at: 1765790000,
                  updated_at: 1765790000,
                },
              ],
              total: 1,
              summary: {
                active_actual_paid_cny: 450,
                active_credited_face_cny: 500,
              },
            },
          },
        }
      }
      if (url.startsWith('/api/user/funds/overview')) {
        return {
          data: { data: { users: [SAMPLE_USER], total: 1 } },
        }
      }
      return { data: { data: null } }
    })

    const postSpy = vi
      .spyOn(api, 'post')
      .mockResolvedValue({ data: { success: true } })

    try {
      auth.setUser({ id: 1, username: 'admin', role: 100 })
      render(<LiteAdmin />)

      // Ledger health badge
      expect(await screen.findByText('账本配平 (5/5)')).toBeVisible()

      // Platform keys table: cost_ratio + N/A badge for mindra (never ¥0.00)
      expect(
        screen.getAllByText('DeepSeek Official').length
      ).toBeGreaterThanOrEqual(1)
      expect(screen.getByText('0.80×')).toBeVisible()
      expect(screen.getByText('不支持自动查余 (N/A)')).toBeVisible()
      expect(screen.getByText('查询失败 (N/A)')).toBeVisible()

      // 3-layer headings and key figures
      expect(
        screen.getByRole('heading', { level: 2, name: '① 上游资金与采购' })
      ).toBeVisible()
      expect(
        screen.getByRole('heading', { level: 2, name: '② 用户资金与负债' })
      ).toBeVisible()
      expect(
        screen.getByRole('heading', { level: 2, name: '③ 经营损益与风险' })
      ).toBeVisible()

      expect(screen.getByText('-¥250.00')).toBeVisible()
      expect(screen.getByText('¥97.00')).toBeVisible()
      expect(screen.getByText('¥23.00')).toBeVisible()
      expect(screen.getByText('¥13.33')).toBeVisible()
      expect(screen.getByText(/1 个渠道不支持自动查余（N\/A）：mindra/)).toBeVisible()

      // Procurement table loaded
      expect(await screen.findByText('INV-001')).toBeVisible()

      // Edit mindra key and set explicit cost_ratio = 0
      const mindraRow = screen.getByText('mindra').closest('tr')
      expect(mindraRow).not.toBeNull()
      fireEvent.click(
        within(mindraRow as HTMLElement).getByRole('button', { name: '编辑' })
      )

      const costRatioInput = await screen.findByLabelText(/成本系数/)
      fireEvent.change(costRatioInput, { target: { value: '0' } })
      fireEvent.click(screen.getByRole('button', { name: '保存' }))

      await vi.waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith(
          '/api/user/platform/keys',
          expect.objectContaining({
            id: 2,
            name: 'mindra',
            cost_ratio: 0,
          }),
          { skipErrorHandler: true }
        )
      })
    } finally {
      auth.setUser(previousUser)
      window.history.replaceState(null, '', previousHref)
    }
  })

  it('shows unhealthy warning expanded by default and legacy estimated logs callout in LedgerHealthPanel', () => {
    const overview = createPlatformOverviewFixture({
      has_estimated_legacy_logs: true,
      estimated_legacy_log_count: 42,
      ledger_health: {
        healthy: false,
        identities: [
          {
            id: 1,
            code: 'wallet_conservation',
            name: '双钱包守恒',
            passed: false,
            actual_quota: 40000500,
            expected_quota: 40000000,
            diff_quota: 500,
            tolerance_quota: 0,
          },
          {
            id: 2,
            code: 'log_integrity',
            name: '消费日志完整性',
            passed: true,
            violation_count: 0,
          },
        ],
      },
    })

    render(
      <LedgerHealthPanel
        ledgerHealth={overview.ledger_health}
        auditCutoffAt={overview.audit_cutoff_at}
        hasEstimatedLegacyLogs={overview.has_estimated_legacy_logs}
        estimatedLegacyLogCount={overview.estimated_legacy_log_count}
      />
    )

    expect(screen.getByText('账本异常 (1/2)')).toBeVisible()
    expect(screen.getByText(/#1 双钱包守恒/)).toBeVisible()
    expect(screen.getByText(/500 quota/)).toBeVisible()
    expect(screen.getByText('历史日志估算口径提示')).toBeVisible()
    expect(screen.getByText('42')).toBeVisible()
  })
})

describe('WalletAdjustDialog', () => {
  it('validates mandatory note, blocks excessive cash_refund, disables internal_grant for normal users, and posts to /api/user/wallet/adjust', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({
      data: { success: true, data: { items: [], total: 0 } },
    })
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: {
          paid_balance_cny: 85,
          gift_balance_cny: 20,
          total_balance_cny: 105,
        },
      },
    })
    const onAdjusted = vi.fn()
    const onOpenChange = vi.fn()

    render(
      <WalletAdjustDialog
        open
        user={SAMPLE_USER}
        onOpenChange={onOpenChange}
        onAdjusted={onAdjusted}
      />
    )

    // internal_grant option is disabled for normal user (role = 1)
    const typeSelect = screen.getByLabelText('调账类型') as HTMLSelectElement
    const internalOption = within(typeSelect).getByRole('option', {
      name: /管理员内部拨款/,
    }) as HTMLOptionElement
    expect(internalOption.disabled).toBe(true)

    // Cash refund exceeding paid_balance (60) is rejected client-side
    fireEvent.change(typeSelect, { target: { value: 'cash_refund' } })
    fireEvent.change(screen.getByLabelText(/调账金额/), {
      target: { value: '80' },
    })
    fireEvent.change(screen.getByLabelText(/调账原因/), {
      target: { value: '退款测试' },
    })
    fireEvent.click(screen.getByRole('button', { name: '确认调账' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /退款金额不能超过当前充值余额/
    )
    expect(postSpy).not.toHaveBeenCalled()

    // Error correction exposes wallet_target buttons and allows signed delta
    fireEvent.change(typeSelect, { target: { value: 'error_correction' } })
    fireEvent.click(screen.getByRole('button', { name: '赠金余额 (gift)' }))
    fireEvent.change(screen.getByLabelText(/调账金额/), {
      target: { value: '15' },
    })
    fireEvent.change(screen.getByLabelText(/赠金有效期/), {
      target: { value: '30' },
    })
    fireEvent.change(screen.getByLabelText(/调账原因/), {
      target: { value: '  ' },
    })
    fireEvent.click(screen.getByRole('button', { name: '确认调账' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/请填写调账原因/)
    expect(postSpy).not.toHaveBeenCalled()

    // Fill valid note and submit
    fireEvent.change(screen.getByLabelText(/调账原因/), {
      target: { value: '工单 #1024 赠金冲正' },
    })
    fireEvent.click(screen.getByRole('button', { name: '确认调账' }))

    await vi.waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/api/user/wallet/adjust',
        {
          user_id: 12,
          adjust_type: 'error_correction',
          wallet_target: 'gift',
          amount_cny: 15,
          gift_expire_days: 30,
          note: '工单 #1024 赠金冲正',
        },
        { skipErrorHandler: true }
      )
    })
    await vi.waitFor(() => {
      expect(onAdjusted).toHaveBeenCalledTimes(1)
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
  })
})
