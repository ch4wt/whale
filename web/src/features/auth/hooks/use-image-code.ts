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
import { useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'

import { api } from '@/lib/api'

import type { CaptchaProof } from '../types'

export function useImageCode(enabled: boolean) {
  const id = useId()
  const [answer, setAnswer] = useState('')
  const query = useQuery({
    queryKey: ['auth', 'captcha', id],
    enabled,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const response = await api.get<{
        data: { captcha_id: string; image: string }
      }>('/api/auth/captcha', { skipAuthRefresh: true })
      return response.data.data
    },
  })
  const refresh = () => {
    setAnswer('')
    if (enabled) void query.refetch()
  }
  const proof: CaptchaProof | undefined = enabled
    ? { captcha_id: query.data?.captcha_id ?? '', captcha_code: answer }
    : undefined
  return {
    enabled,
    answer,
    setAnswer,
    refresh,
    proof,
    image: query.data?.image,
    loading: query.isFetching,
  }
}
