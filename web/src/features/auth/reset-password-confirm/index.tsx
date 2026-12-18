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
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { accountPasswordSchema } from '@/lib/password-policy'
import { createServerError } from '@/lib/server-error-message'

import { AuthLayout } from '../auth-layout'

export type ResetPasswordSearchParams = { email?: string }

export function ResetPasswordConfirm(props: ResetPasswordSearchParams) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [email, setEmail] = useState(props.email ?? '')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [loading, setLoading] = useState(false)
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (
      !accountPasswordSchema.safeParse(password).success ||
      password !== confirmation
    ) {
      toast.error(
        t('Passwords do not match or do not meet the password requirements')
      )
      return
    }
    setLoading(true)
    try {
      const response = await api.post(
        '/api/auth/reset-password',
        { email, email_code: code, new_password: password },
        { singleUseAuthorization: true, skipAuthRefresh: true }
      )
      if (!response.data?.success) {
        throw createServerError(response.data, t('Request failed'))
      }
      toast.success(t('Password reset successfully. Please sign in.'))
      void navigate({ to: '/sign-in' })
    } catch (error) {
      handleServerError(error)
    } finally {
      setLoading(false)
    }
  }
  return (
    <AuthLayout>
      <form className='w-full space-y-4' onSubmit={submit}>
        <h2 className='text-2xl font-semibold'>{t('Reset password')}</h2>
        <div className='space-y-2'>
          <Label htmlFor='reset-email'>{t('Email')}</Label>
          <Input
            id='reset-email'
            type='email'
            required
            autoComplete='email'
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='reset-code'>{t('Verification code')}</Label>
          <Input
            id='reset-code'
            inputMode='numeric'
            autoComplete='one-time-code'
            required
            pattern='[0-9]{6}'
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='reset-password'>{t('New password')}</Label>
          <Input
            id='reset-password'
            type='password'
            autoComplete='new-password'
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>
        <div className='space-y-2'>
          <Label htmlFor='reset-confirmation'>{t('Confirm password')}</Label>
          <Input
            id='reset-confirmation'
            type='password'
            autoComplete='new-password'
            required
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
          />
        </div>
        <Button type='submit' disabled={loading}>
          {t('Reset password')}
        </Button>
      </form>
    </AuthLayout>
  )
}
