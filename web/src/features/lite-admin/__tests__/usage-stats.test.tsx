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
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { LiteAdmin } from '../index'
import { CostTrendChart, CostTrendTooltip } from '../usage/CostTrendChart'
import type { ApiDetailItem, UsageStatsResponse } from '../usage/types'

function createBaseUsageResponse(
  overrides?: Partial<UsageStatsResponse>
): UsageStatsResponse {
  const defaultDetails: ApiDetailItem[] = [
    {
      api_id: 'chat_completions',
      display_name: '对话补全 (Chat Completions)',
      category: 'llm',
      billing_unit_type: 'token',
      secondary_metric_label: '',
      secondary_metric_unit: '',
      total_calls: 120,
      failed_calls: 3,
      total_cost_cny: 42.5,
      total_cost_cny_exact: 42.501234,
      secondary_total: 0,
      total_tokens: 150000,
      input_cache_hit_tokens: 75000,
      input_cache_miss_tokens: 45000,
      cache_write_tokens: 5000,
      output_tokens: 30000,
      reasoning_tokens: 8000,
      cache_hit_rate: 0.625,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 60,
          failed_calls: 1,
          cost_cny: 20.5,
          secondary_value: 0,
          total_tokens: 70000,
          input_cache_hit_tokens: 35000,
          input_cache_miss_tokens: 20000,
          cache_write_tokens: 2000,
          output_tokens: 15000,
          reasoning_tokens: 3000,
        },
        {
          bucket: '2026-12-02',
          calls: 60,
          failed_calls: 2,
          cost_cny: 22.0,
          secondary_value: 0,
          total_tokens: 80000,
          input_cache_hit_tokens: 40000,
          input_cache_miss_tokens: 25000,
          cache_write_tokens: 3000,
          output_tokens: 15000,
          reasoning_tokens: 5000,
        },
      ],
    },
    {
      api_id: 'video_generation',
      display_name: '视频生成',
      category: 'multimodal',
      billing_unit_type: 'metered',
      secondary_metric_label: '生成视频时长',
      secondary_metric_unit: '秒',
      total_calls: 15,
      failed_calls: 0,
      total_cost_cny: 18.0,
      total_cost_cny_exact: 18.0,
      secondary_total: 150,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 7,
          failed_calls: 0,
          cost_cny: 8.0,
          secondary_value: 70,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
        {
          bucket: '2026-12-02',
          calls: 8,
          failed_calls: 0,
          cost_cny: 10.0,
          secondary_value: 80,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
      ],
    },
    {
      api_id: 'web_search',
      display_name: '联网搜索',
      category: 'server_tool',
      billing_unit_type: 'request',
      secondary_metric_label: '',
      secondary_metric_unit: '',
      total_calls: 45,
      failed_calls: 1,
      total_cost_cny: 4.5,
      total_cost_cny_exact: 4.5,
      secondary_total: 0,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 20,
          failed_calls: 0,
          cost_cny: 2.0,
          secondary_value: 0,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
        {
          bucket: '2026-12-02',
          calls: 25,
          failed_calls: 1,
          cost_cny: 2.5,
          secondary_value: 0,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
      ],
    },
    {
      api_id: 'code_interpreter',
      display_name: '代码沙箱',
      category: 'tool',
      billing_unit_type: 'request',
      secondary_metric_label: '',
      secondary_metric_unit: '',
      total_calls: 12,
      failed_calls: 0,
      total_cost_cny: 1.2,
      total_cost_cny_exact: 1.2,
      secondary_total: 0,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 5,
          failed_calls: 0,
          cost_cny: 0.5,
          secondary_value: 0,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
        {
          bucket: '2026-12-02',
          calls: 7,
          failed_calls: 0,
          cost_cny: 0.7,
          secondary_value: 0,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
      ],
    },
    {
      api_id: 'unused_embedding',
      display_name: '向量嵌入 (未使用)',
      category: 'llm',
      billing_unit_type: 'token',
      secondary_metric_label: '',
      secondary_metric_unit: '',
      total_calls: 0,
      failed_calls: 0,
      total_cost_cny: 0,
      total_cost_cny_exact: 0,
      secondary_total: 0,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [],
    },
  ]

  return {
    meta: {
      timezone: 'Asia/Shanghai',
      timezone_label: '东八区 Asia/Shanghai (UTC+8)',
      range: '30d',
      start_date: '2026-11-15',
      end_date: '2026-12-14',
      granularity: 'day',
      include_system: false,
      cost_mode: 'pricing',
      currency: 'CNY',
    },
    summary: {
      total_cost_cny: 66.2,
      total_cost_cny_exact: 66.201234,
      total_quota: 33100000,
      total_calls: 192,
      failed_calls: 4,
      success_rate: 0.9795,
      total_tokens: 150000,
      input_cache_hit_tokens: 75000,
      input_cache_miss_tokens: 45000,
      cache_write_tokens: 5000,
      output_tokens: 30000,
      reasoning_tokens: 8000,
      cache_hit_rate: 0.625,
      pricing_total_cny: 66.2,
      pricing_total_cny_exact: 66.201234,
      actual_cost_total_cny: 44.13,
      actual_cost_total_cny_exact: 44.134156,
      base_cost_total_cny: 48.0,
      paid_used_cny: 50.0,
      gift_used_cny: 16.2,
      business_actual_cost_cny: 40.13,
      internal_actual_cost_cny: 4.0,
    },
    cost_trend: {
      buckets: ['2026-12-01', '2026-12-02'],
      by_api: {
        series: [
          {
            key: 'chat_completions',
            label: '对话补全 (Chat Completions)',
            total_cost_cny: 42.5,
            total_cost_cny_exact: 42.501234,
          },
          {
            key: 'video_generation',
            label: '视频生成',
            total_cost_cny: 18.0,
            total_cost_cny_exact: 18.0,
          },
        ],
        points: [
          {
            bucket: '2026-12-01',
            total_cost_cny: 31.0,
            total_cost_cny_exact: 31.0,
            breakdown: { chat_completions: 20.5, video_generation: 8.0 },
          },
          {
            bucket: '2026-12-02',
            total_cost_cny: 35.2,
            total_cost_cny_exact: 35.2,
            breakdown: { chat_completions: 22.0, video_generation: 10.0 },
          },
        ],
      },
      by_user: {
        series: [
          {
            key: '9',
            label: 'authing_user',
            user_id: 9,
            total_cost_cny: 50.0,
            total_cost_cny_exact: 50.0,
          },
          {
            key: 'others',
            label: '其他用户',
            is_others: true,
            total_cost_cny: 16.2,
            total_cost_cny_exact: 16.2,
          },
        ],
        points: [
          {
            bucket: '2026-12-01',
            total_cost_cny: 31.0,
            total_cost_cny_exact: 31.0,
            breakdown: { '9': 25.0, others: 6.0 },
          },
          {
            bucket: '2026-12-02',
            total_cost_cny: 35.2,
            total_cost_cny_exact: 35.2,
            breakdown: { '9': 25.0, others: 10.2 },
          },
        ],
      },
    },
    api_details: defaultDetails,
    filter_options: {
      apis: defaultDetails.map((item) => ({
        api_id: item.api_id,
        display_name: item.display_name,
        category: item.category,
        billing_unit_type: item.billing_unit_type,
        total_calls: item.total_calls,
      })),
      users: [
        {
          id: 9,
          key: '9',
          username: 'authing_user',
          phone: '+8613800138000',
          authing_id: 'auth-sub-9',
          role: 1,
          status: 1,
          is_deleted: false,
          is_disabled: false,
          is_system: false,
          label: 'authing_user',
        },
        {
          id: 10,
          key: '10',
          username: 'disabled_user',
          phone: '+8613900139000',
          authing_id: '',
          role: 1,
          status: 2,
          is_deleted: false,
          is_disabled: true,
          is_system: false,
          label: 'disabled_user',
        },
        {
          id: 11,
          key: '11',
          username: 'deleted_admin',
          phone: '',
          authing_id: 'auth-del-11',
          role: 100,
          status: 1,
          is_deleted: true,
          is_disabled: false,
          is_system: false,
          label: 'deleted_admin',
        },
        {
          id: 0,
          key: 'system',
          username: 'system',
          phone: '',
          authing_id: '',
          role: 100,
          status: 1,
          is_deleted: false,
          is_disabled: false,
          is_system: true,
          label: '系统内部调用',
        },
      ],
    },
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('navigates to API用量统计 via sidebar, renders 3 KPI cards, and toggles cost trend between 调用类型 and 用户', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite')

  const usageResponse = createBaseUsageResponse()
  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    const usageNavBtn = screen.getByRole('button', { name: 'API用量统计' })
    fireEvent.click(usageNavBtn)

    expect(
      await screen.findByText(/统计时区：东八区 Asia\/Shanghai \(UTC\+8\)/)
    ).toBeVisible()
    expect(screen.getAllByText('¥66.20').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('192')).toBeVisible()
    expect(screen.getByText(/失败 4 次 · 成功率 98.0%/)).toBeVisible()
    expect(screen.getAllByText('150,000').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/缓存命中率 62.5%/)).toBeVisible()

    // Cost trend initially groups by 调用类型
    const trendGroup = screen.getByRole('group', { name: '消费趋势分组维度' })
    const apiToggle = within(trendGroup).getByRole('button', {
      name: '调用类型',
    })
    const userToggle = within(trendGroup).getByRole('button', { name: '用户' })
    expect(apiToggle).toHaveAttribute('aria-pressed', 'true')
    expect(userToggle).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('¥42.50')).toBeVisible()

    // Switch cost trend to 用户
    fireEvent.click(userToggle)
    expect(userToggle).toHaveAttribute('aria-pressed', 'true')
    expect(apiToggle).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('authing_user')).toBeVisible()
    expect(screen.getByText('其他用户')).toBeVisible()
    expect(screen.getByText('¥50.00')).toBeVisible()

    // Initial query uses range=30d and omits user_ids/api_ids
    const statsCalls = getSpy.mock.calls
      .map(([url]) => url)
      .filter(
        (url): url is string =>
          typeof url === 'string' &&
          url.startsWith('/api/user/platform/usage/stats')
      )
    expect(statsCalls.length).toBeGreaterThanOrEqual(1)
    const initialUrl = new URL(statsCalls[0], 'http://localhost')
    expect(initialUrl.searchParams.get('range')).toBe('30d')
    expect(initialUrl.searchParams.has('user_ids')).toBe(false)
    expect(initialUrl.searchParams.has('api_ids')).toBe(false)
    expect(initialUrl.searchParams.get('include_system')).toBe('false')
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('sorts Users by API调用次数, jumps to API用量统计 on click, and restores filter state from URL on remount', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite')

  const usageResponse = createBaseUsageResponse({
    meta: {
      timezone: 'Asia/Shanghai',
      timezone_label: '东八区 Asia/Shanghai (UTC+8)',
      range: 'all',
      start_date: '2026-01-01',
      end_date: '2026-12-14',
      granularity: 'day',
      include_system: false,
      currency: 'CNY',
    },
  })

  const mockUsers = [
    {
      id: 9,
      username: 'authing_user',
      role: 1,
      status: 1,
      phone: '+8613800138000',
      authing_id: 'auth-sub-9',
      wechat_unionid: '',
      request_count: 1500,
      api_call_count: 1234,
      topped_up: 100,
      gift: 10,
      balance: 80,
      used: 30,
      total: 110,
      created_at: 1700000000,
    },
  ]

  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/funds/overview')) {
      return {
        data: {
          data: {
            base_currency: 'CNY',
            total: mockUsers.length,
            p: 1,
            page_size: 20,
            users: mockUsers,
          },
        },
      }
    }
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    const { unmount } = render(<LiteAdmin />)

    fireEvent.click(screen.getByRole('button', { name: '用户' }))
    const apiCallBtn = await screen.findByRole('button', { name: '1,234' })
    expect(apiCallBtn).toBeVisible()

    // Click column header to sort by api_calls
    const sortHeaderBtn = screen.getByRole('button', { name: /API调用次数/ })
    fireEvent.click(sortHeaderBtn)
    await vi.waitFor(() => {
      expect(
        getSpy.mock.calls.some(
          ([url]) =>
            typeof url === 'string' &&
            url.includes('/api/user/funds/overview') &&
            url.includes('sort_by=api_calls') &&
            url.includes('sort_order=desc')
        )
      ).toBe(true)
    })

    // Click the user's API call count to jump to API用量统计
    fireEvent.click(apiCallBtn)

    await vi.waitFor(() => {
      expect(window.location.search).toBe('?tab=usage&user_ids=9&range=all')
    })

    expect(
      await screen.findByRole('button', { name: /用户：authing_user/ })
    ).toBeVisible()
    expect(screen.getByRole('button', { name: '全部' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    // Verify backend request carried user_ids=9 and range=all
    await vi.waitFor(() => {
      expect(
        getSpy.mock.calls.some(([url]) => {
          if (
            typeof url !== 'string' ||
            !url.startsWith('/api/user/platform/usage/stats')
          ) {
            return false
          }
          const parsed = new URL(url, 'http://localhost')
          return (
            parsed.searchParams.get('user_ids') === '9' &&
            parsed.searchParams.get('range') === 'all'
          )
        })
      ).toBe(true)
    })

    // Simulate page refresh (remount with the persisted URL)
    unmount()
    getSpy.mockClear()
    render(<LiteAdmin />)

    expect(
      await screen.findByRole('button', { name: /用户：authing_user/ })
    ).toBeVisible()
    expect(screen.getByRole('button', { name: '全部' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    await vi.waitFor(() => {
      expect(
        getSpy.mock.calls.some(([url]) => {
          if (
            typeof url !== 'string' ||
            !url.startsWith('/api/user/platform/usage/stats')
          ) {
            return false
          }
          const parsed = new URL(url, 'http://localhost')
          return (
            parsed.searchParams.get('user_ids') === '9' &&
            parsed.searchParams.get('range') === 'all'
          )
        })
      ).toBe(true)
    })
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('renders Template A/B/C strictly from schema without hardcoding and toggles zero-call APIs', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite?tab=usage')

  // Include brand-new arbitrary API/tool items to prove zero hardcoding
  const base = createBaseUsageResponse()
  const customDetails: ApiDetailItem[] = [
    ...base.api_details,
    {
      api_id: 'custom_quantum_synthesizer',
      display_name: '量子合成器',
      category: 'multimodal',
      billing_unit_type: 'metered',
      secondary_metric_label: '合成帧数',
      secondary_metric_unit: '帧',
      total_calls: 22,
      failed_calls: 0,
      total_cost_cny: 11.0,
      total_cost_cny_exact: 11.0,
      secondary_total: 880,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 22,
          failed_calls: 0,
          cost_cny: 11.0,
          secondary_value: 880,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
      ],
    },
    {
      api_id: 'custom_web_fetch',
      display_name: '自定义抓取',
      category: 'tool',
      billing_unit_type: 'request',
      secondary_metric_label: '',
      secondary_metric_unit: '',
      total_calls: 9,
      failed_calls: 0,
      total_cost_cny: 0.9,
      total_cost_cny_exact: 0.9,
      secondary_total: 0,
      total_tokens: 0,
      input_cache_hit_tokens: 0,
      input_cache_miss_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_rate: null,
      time_series: [
        {
          bucket: '2026-12-01',
          calls: 9,
          failed_calls: 0,
          cost_cny: 0.9,
          secondary_value: 0,
          total_tokens: 0,
          input_cache_hit_tokens: 0,
          input_cache_miss_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 0,
          reasoning_tokens: 0,
        },
      ],
    },
  ]

  const usageResponse = createBaseUsageResponse({ api_details: customDetails })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    const { container } = render(<LiteAdmin />)

    // Template A: token
    expect(
      await screen.findByRole('heading', {
        level: 3,
        name: '对话补全 (Chat Completions)',
      })
    ).toBeVisible()
    expect(screen.getByText('缓存命中 62.5%')).toBeVisible()

    // Template B: metered (including brand-new arbitrary item)
    expect(
      screen.getByRole('heading', { level: 3, name: '视频生成' })
    ).toBeVisible()
    expect(screen.getByText('生成视频时长（秒）')).toBeVisible()
    expect(
      screen.getByRole('heading', { level: 3, name: '量子合成器' })
    ).toBeVisible()
    expect(screen.getByText('合成帧数（帧）')).toBeVisible()
    expect(screen.getByText('880')).toBeVisible()

    // Template C: consecutive request items grouped in 2-col grids
    const webSearchCard = container.querySelector('[data-api-id="web_search"]')
    const codeInterpCard = container.querySelector(
      '[data-api-id="code_interpreter"]'
    )
    expect(webSearchCard?.getAttribute('data-template')).toBe('request')
    expect(codeInterpCard?.getAttribute('data-template')).toBe('request')
    expect(webSearchCard?.parentElement).toBe(codeInterpCard?.parentElement)
    expect(webSearchCard?.parentElement?.getAttribute('data-slot')).toBe(
      'request-card-grid'
    )

    const customFetchCard = container.querySelector(
      '[data-api-id="custom_web_fetch"]'
    )
    expect(customFetchCard?.getAttribute('data-template')).toBe('request')
    expect(screen.getByText('自定义抓取')).toBeVisible()

    // Zero-call API hidden by default, shown when toggle is turned on
    expect(screen.queryByText('向量嵌入 (未使用)')).not.toBeInTheDocument()
    const showEmptySwitch = screen.getByRole('switch', {
      name: '显示无调用 API',
    })
    fireEvent.click(showEmptySwitch)
    expect(await screen.findByText('向量嵌入 (未使用)')).toBeVisible()
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('supports include_system switch and searchable user dropdown while omitting user_ids when all selected', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite?tab=usage')

  const usageResponse = createBaseUsageResponse()
  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      const parsed = new URL(url, 'http://localhost')
      const includeSys = parsed.searchParams.get('include_system') === 'true'
      return {
        data: {
          success: true,
          data: {
            ...usageResponse,
            meta: {
              ...usageResponse.meta,
              include_system: includeSys,
            },
          },
        },
      }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    expect(
      await screen.findByText('消费金额（平台售价）')
    ).toBeVisible()
    expect(screen.getByText('现金消耗 ¥50.00 · 赠金消耗 ¥16.20')).toBeVisible()
    expect(screen.getByText('仅普通用户调用')).toBeVisible()

    // Toggle include_system switch
    const includeSystemSwitch = screen.getByRole('switch', {
      name: '包含管理员与系统调用',
    })
    fireEvent.click(includeSystemSwitch)

    expect(
      await screen.findByText('含管理员与系统调用')
    ).toBeVisible()
    await vi.waitFor(() => {
      expect(
        getSpy.mock.calls.some(([url]) => {
          if (
            typeof url !== 'string' ||
            !url.startsWith('/api/user/platform/usage/stats')
          ) {
            return false
          }
          return (
            new URL(url, 'http://localhost').searchParams.get(
              'include_system'
            ) === 'true'
          )
        })
      ).toBe(true)
    })

    // Open User dropdown and search by authing_id / phone
    fireEvent.click(screen.getByRole('button', { name: /用户：全部/ }))
    const userSearchInput = await screen.findByPlaceholderText(
      '搜索用户名、手机号或 Authing ID…'
    )
    expect(screen.getByText('系统内部调用')).toBeVisible()
    expect(screen.getByText('（已禁用）')).toBeVisible()
    expect(screen.getByText('（已删除）')).toBeVisible()
    expect(screen.getAllByText('（管理员）').length).toBeGreaterThanOrEqual(1)

    fireEvent.change(userSearchInput, { target: { value: 'auth-sub-9' } })
    expect(screen.getByText('authing_user')).toBeVisible()
    expect(screen.queryByText('disabled_user')).not.toBeInTheDocument()

    // Select single user -> sends user_ids=9
    fireEvent.click(screen.getByText('authing_user'))
    await vi.waitFor(() => {
      expect(
        getSpy.mock.calls.some(([url]) => {
          if (
            typeof url !== 'string' ||
            !url.startsWith('/api/user/platform/usage/stats')
          ) {
            return false
          }
          return (
            new URL(url, 'http://localhost').searchParams.get('user_ids') ===
            '9'
          )
        })
      ).toBe(true)
    })

    // Click "全部" inside dropdown -> clears back to empty and omits user_ids
    getSpy.mockClear()
    const popover = userSearchInput.closest('[data-slot="popover-content"]')
    expect(popover).not.toBeNull()
    const allOptionBtn = within(popover as HTMLElement).getByRole('button', {
      name: /全部/,
    })
    fireEvent.click(allOptionBtn)

    await vi.waitFor(() => {
      const statsCall = getSpy.mock.calls.find(
        ([url]) =>
          typeof url === 'string' &&
          url.startsWith('/api/user/platform/usage/stats')
      )
      expect(statsCall).toBeDefined()
      const parsed = new URL(statsCall?.[0] as string, 'http://localhost')
      expect(parsed.searchParams.has('user_ids')).toBe(false)
    })
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('clears selected admin and system user_ids when include_system is turned off', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(
    null,
    '',
    '/lite?tab=usage&user_ids=11,system,9&include_system=true'
  )

  const usageResponse = createBaseUsageResponse({
    meta: {
      timezone: 'Asia/Shanghai',
      timezone_label: '东八区 Asia/Shanghai (UTC+8)',
      range: '30d',
      start_date: '2026-11-15',
      end_date: '2026-12-14',
      granularity: 'day',
      include_system: true,
      currency: 'CNY',
    },
  })

  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    expect(
      await screen.findByRole('button', { name: /用户：已选 3 位/ })
    ).toBeVisible()

    getSpy.mockClear()
    const includeSystemSwitch = screen.getByRole('switch', {
      name: '包含管理员与系统调用',
    })
    fireEvent.click(includeSystemSwitch)

    await vi.waitFor(() => {
      const call = getSpy.mock.calls.find(
        ([url]) =>
          typeof url === 'string' &&
          url.startsWith('/api/user/platform/usage/stats')
      )
      expect(call).toBeDefined()
      const parsed = new URL(call?.[0] as string, 'http://localhost')
      expect(parsed.searchParams.get('include_system')).toBe('false')
      expect(parsed.searchParams.get('user_ids')).toBe('9')
    })

    // Admin user is also excluded from dropdown when include_system is off
    fireEvent.click(screen.getByRole('button', { name: /用户：authing_user/ }))
    await screen.findByPlaceholderText('搜索用户名、手机号或 Authing ID…')
    expect(screen.queryByText('deleted_admin')).not.toBeInTheDocument()
    expect(screen.queryByText('系统内部调用')).not.toBeInTheDocument()
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('allows picking an earlier single day or new range in the custom Calendar popover', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite?tab=usage')

  const usageResponse = createBaseUsageResponse({
    meta: {
      timezone: 'Asia/Shanghai',
      timezone_label: '东八区 Asia/Shanghai (UTC+8)',
      range: '30d',
      start_date: '2026-11-15',
      end_date: '2026-12-14',
      granularity: 'day',
      include_system: false,
      currency: 'CNY',
    },
  })

  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    const customBtn = await screen.findByRole('button', {
      name: /自定义日期范围/,
    })
    fireEvent.click(customBtn)

    const startInput = (await screen.findByLabelText(
      '开始日期'
    )) as HTMLInputElement
    const endInput = screen.getByLabelText('结束日期') as HTMLInputElement
    expect(startInput.value).toBe('2026-11-15')
    expect(endInput.value).toBe('2026-12-14')

    // Click an earlier day (2026-12-03) on the calendar: first click clears old draftEnd
    const day3Btn = document.querySelector(
      'button[data-day="2026/12/3"], button[data-day="2026-12-03"], button[data-day="12/3/2026"]'
    ) as HTMLButtonElement | null
    expect(day3Btn).not.toBeNull()
    fireEvent.click(day3Btn as HTMLButtonElement)
    expect(startInput.value).toBe('2026-12-03')
    expect(endInput.value).toBe('')

    getSpy.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '应用' }))

    await vi.waitFor(() => {
      const call = getSpy.mock.calls.find(
        ([url]) =>
          typeof url === 'string' &&
          url.startsWith('/api/user/platform/usage/stats')
      )
      expect(call).toBeDefined()
      const parsed = new URL(call?.[0] as string, 'http://localhost')
      expect(parsed.searchParams.get('range')).toBe('custom')
      expect(parsed.searchParams.get('start_date')).toBe('2026-12-03')
      expect(parsed.searchParams.get('end_date')).toBe('2026-12-03')
    })
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('uses total_cost_cny_exact in CostTrendChart legend and CostTrendTooltip for sub-cent accuracy', () => {
  const series = [
    {
      key: 'cheap_api',
      label: '低价模型',
      total_cost_cny: 0,
      total_cost_cny_exact: 0.0049,
    },
    {
      key: 'main_api',
      label: '主力模型',
      total_cost_cny: 0.01,
      total_cost_cny_exact: 0.01,
    },
  ]

  render(
    <div>
      <CostTrendChart
        totalCostCny={0.01}
        costTrend={{
          buckets: ['2026-12-01'],
          by_api: {
            series,
            points: [
              {
                bucket: '2026-12-01',
                total_cost_cny: 0.01,
                total_cost_cny_exact: 0.0149,
                breakdown: { cheap_api: 0.0049, main_api: 0.01 },
              },
            ],
          },
          by_user: { series: [], points: [] },
        }}
      />
      <CostTrendTooltip
        active
        label='2026-12-01'
        series={series}
        payload={[
          {
            dataKey: 'cheap_api',
            color: '#1D63ED',
            value: 0.0049,
            payload: {
              bucket: '2026-12-01',
              total_cost_cny: 0.01,
              total_cost_cny_exact: 0.0149,
            },
          },
          {
            dataKey: 'main_api',
            color: '#3B82F6',
            value: 0.01,
            payload: {
              bucket: '2026-12-01',
              total_cost_cny: 0.01,
              total_cost_cny_exact: 0.0149,
            },
          },
        ]}
      />
    </div>
  )

  // Legend renders 4-decimal sub-cent exact value instead of ¥0.00
  expect(screen.getAllByText('¥0.0049').length).toBeGreaterThanOrEqual(2)
  // Tooltip total uses exact 0.0149 -> ¥0.0149? Wait: 0.0149 >= 0.01 formats as ¥0.01, while shares use 0.0149 (32.9% and 67.1%, not 49.0% / 100.0%)
  expect(screen.getByText(/\(32\.9%\)/)).toBeVisible()
  expect(screen.getByText(/\(67\.1%\)/)).toBeVisible()
})

it('renders the active page heading in the top header and inline token breakdown legend in usage details', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite')

  const usageResponse = createBaseUsageResponse()
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      return { data: { success: true, data: usageResponse } }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    expect(
      screen.getByRole('heading', { level: 1, name: '平台总量' })
    ).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'API用量统计' }))

    expect(
      screen.getByRole('heading', { level: 1, name: 'API 用量统计' })
    ).toBeVisible()
    expect(await screen.findByText('未命中缓存')).toBeVisible()
    expect(screen.getByText('命中缓存')).toBeVisible()
    expect(screen.getByText('输出')).toBeVisible()
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})

it('toggles cost_mode between 平台售价口径 and 上游成本口径, syncs URL/API params, and updates summary breakdowns', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previousHref = window.location.href
  window.history.replaceState(null, '', '/lite?tab=usage')

  const pricingResponse = createBaseUsageResponse()
  const costResponse = createBaseUsageResponse({
    meta: {
      ...pricingResponse.meta,
      cost_mode: 'cost',
    },
    summary: {
      ...pricingResponse.summary,
      total_cost_cny: 44.13,
      total_cost_cny_exact: 44.134156,
      business_actual_cost_cny: 40.13,
      internal_actual_cost_cny: 4.0,
    },
  })

  const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url.startsWith('/api/user/platform/usage/stats')) {
      const parsed = new URL(url, 'http://localhost')
      const mode = parsed.searchParams.get('cost_mode')
      return {
        data: {
          success: true,
          data: mode === 'cost' ? costResponse : pricingResponse,
        },
      }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)

    expect(await screen.findByText('消费金额（平台售价）')).toBeVisible()
    expect(screen.getByText('现金消耗 ¥50.00 · 赠金消耗 ¥16.20')).toBeVisible()

    const modeGroup = screen.getByRole('group', { name: '金额统计口径' })
    const pricingBtn = within(modeGroup).getByRole('button', {
      name: '平台售价口径（向用户计费）',
    })
    const costBtn = within(modeGroup).getByRole('button', {
      name: '上游成本口径（真实对账）',
    })
    expect(pricingBtn).toHaveAttribute('aria-pressed', 'true')
    expect(costBtn).toHaveAttribute('aria-pressed', 'false')

    getSpy.mockClear()
    fireEvent.click(costBtn)

    expect(await screen.findByText('上游真实成本')).toBeVisible()
    expect(
      screen.getByText('业务上游成本 ¥40.13 · 系统/内部成本 ¥4.00')
    ).toBeVisible()
    expect(costBtn).toHaveAttribute('aria-pressed', 'true')
    expect(window.location.search).toContain('cost_mode=cost')

    await vi.waitFor(() => {
      const statsCall = getSpy.mock.calls.find(
        ([url]) =>
          typeof url === 'string' &&
          url.startsWith('/api/user/platform/usage/stats')
      )
      expect(statsCall).toBeDefined()
      const parsed = new URL(statsCall?.[0] as string, 'http://localhost')
      expect(parsed.searchParams.get('cost_mode')).toBe('cost')
    })
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previousHref)
  }
})
