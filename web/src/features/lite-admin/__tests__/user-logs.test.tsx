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
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { LiteAdmin } from '../index'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('opens a user log link with only that user’s conversation history', async () => {
  const auth = useAuthStore.getState().auth
  const previous = window.location.href
  window.history.replaceState(null, '', '/lite?tab=user-logs&user_id=42')
  const filtered = '/api/user/platform/chat-logs?limit=50&user_id=42'
  const get = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (!url.startsWith('/api/user/platform/chat-logs')) {
      return { data: { data: null } }
    }
    const content =
      url === filtered ? 'selected conversation' : 'unfiltered conversation'
    return { data: { data: { items: [{ id: 1, content, created_at: 1 }] } } }
  })
  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)
    expect(await screen.findByText('selected conversation')).toBeVisible()
    expect(get.mock.calls.map(([url]) => url)).not.toContain(
      '/api/user/platform/chat-logs?limit=50'
    )
  } finally {
    auth.setUser(auth.user)
    window.history.replaceState(null, '', previous)
  }
})

it('shows, filters, and inspects phone, authing_id, and wechat_unionid in LiteAdmin', async () => {
  const auth = useAuthStore.getState().auth
  const previousUser = auth.user
  const previous = window.location.href
  window.history.replaceState(null, '', '/lite')
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/user/funds/overview') {
      return {
        data: {
          data: {
            users: [
              {
                id: 9,
                username: 'authing_user',
                role: 1,
                status: 1,
                phone: '+8613800138000',
                authing_id: 'auth-sub-9',
                wechat_unionid: 'wx-union-9',
                request_count: 3,
                topped_up: 10,
                balance: 8,
                used: 2,
                total: 10,
              },
              {
                id: 10,
                username: 'plain_user',
                role: 1,
                status: 1,
                phone: '',
                authing_id: '',
                wechat_unionid: '',
                request_count: 0,
                topped_up: 0,
                balance: 0,
                used: 0,
                total: 0,
              },
            ],
          },
        },
      }
    }
    if (url === '/api/user/platform/user/9') {
      return {
        data: {
          data: {
            id: 9,
            username: 'authing_user',
            display_name: 'Authing User',
            email: '',
            phone: '+8613800138000',
            authing_id: 'auth-sub-9',
            wechat_unionid: 'wx-union-9',
            wechat_id: '',
            role: 1,
            status: 1,
            group: 'default',
            register_type: 'Authing',
            created_at: 1700000000,
            last_login_at: 1700000100,
            quota: 8,
            used: 2,
            request_count: 3,
            audits: [],
          },
        },
      }
    }
    return { data: { data: null } }
  })

  try {
    auth.setUser({ id: 1, username: 'admin', role: 100 })
    render(<LiteAdmin />)
    fireEvent.click(screen.getByRole('button', { name: '用户' }))
    expect(await screen.findByText('+8613800138000')).toBeVisible()
    expect(screen.getByText('Authing: auth-sub-9')).toBeVisible()
    expect(screen.getByText('UnionID: wx-union-9')).toBeVisible()

    const filterInput = screen.getByPlaceholderText(
      '按用户名、手机号、Authing ID 或 UnionID 筛选…'
    )
    fireEvent.change(filterInput, { target: { value: 'wx-union-9' } })
    expect(screen.getByText('authing_user')).toBeVisible()
    expect(screen.queryByText('plain_user')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'authing_user' }))
    expect(await screen.findByText('身份与绑定管理')).toBeVisible()
    expect(screen.getByDisplayValue('+8613800138000')).toBeVisible()
    expect(screen.getByDisplayValue('auth-sub-9')).toBeVisible()
    expect(screen.getByDisplayValue('wx-union-9')).toBeVisible()
  } finally {
    auth.setUser(previousUser)
    window.history.replaceState(null, '', previous)
  }
})
