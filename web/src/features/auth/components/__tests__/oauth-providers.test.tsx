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
import { it, expect } from 'vitest'

import { OAuthProviders } from '../oauth-providers'

it('offers native WeChat sign-in only when enabled and respects the consent gate', () => {
  const { rerender } = render(
    <OAuthProviders status={{ wechat_login: false }} onWeChatLogin={() => {}} />
  )
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  rerender(
    <OAuthProviders
      status={{ wechat_login: true }}
      onWeChatLogin={() => {}}
      disabled
    />
  )
  expect(
    screen.getByRole('button', { name: 'Continue with WeChat' })
  ).toBeDisabled()
  rerender(
    <OAuthProviders status={{ wechat_login: true }} onWeChatLogin={() => {}} />
  )
  expect(
    screen.getByRole('button', { name: 'Continue with WeChat' })
  ).toBeEnabled()
})
