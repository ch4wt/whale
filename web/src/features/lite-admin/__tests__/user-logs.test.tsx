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
import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { LiteAdmin } from '../index'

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
