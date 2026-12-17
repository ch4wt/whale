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
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { SignOutDialog } from '@/components/sign-out-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useCountdown } from '@/hooks/use-countdown'
import { api } from '@/lib/api'
import { handleServerError } from '@/lib/handle-server-error'
import { useAuthStore } from '@/stores/auth-store'

export function PhoneBindingDialog() {
  const { t } = useTranslation()
  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [logout, setLogout] = useState(false)
  const countdown = useCountdown({ initialSeconds: 60 })
  const submit = async (bind: boolean) => {
    if (busy) return
    const { session } = useAuthStore.getState().auth
    setBusy(true)
    try {
      const { data } = await api.post(
        bind ? '/api/auth/bind-phone' : '/api/auth/sms-code',
        bind ? { phone, sms_code: code } : { phone },
        { skipErrorHandler: true }
      )
      if (!data.success) return handleServerError(data)
      const current = useAuthStore.getState().auth
      if (!session || session.sid !== current.session?.sid) return
      if (bind) current.setUser(data.data)
      else countdown.start()
    } catch (err) {
      handleServerError(err)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Dialog
        open={!logout}
        showCloseButton={false}
        title={t('Verify your phone number to continue')}
        contentClassName='sm:max-w-md'
      >
        <form
          className='grid gap-3'
          onSubmit={(e) => {
            e.preventDefault()
            void submit(true)
          }}
        >
          <Label htmlFor='binding-phone'>{t('Phone')}</Label>
          <Input
            id='binding-phone'
            type='tel'
            autoComplete='tel'
            required
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
          <Label htmlFor='binding-code'>{t('Verification code')}</Label>
          <div className='flex gap-2'>
            <Input
              id='binding-code'
              inputMode='numeric'
              autoComplete='one-time-code'
              maxLength={6}
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Button
              type='button'
              variant='outline'
              disabled={busy || countdown.isActive || !phone.trim()}
              onClick={() => submit(false)}
            >
              {countdown.isActive ? countdown.secondsLeft : t('Send code')}
            </Button>
          </div>
          <Button type='submit' disabled={busy || code.length !== 6}>
            {t('Verify')}
          </Button>
          <Button
            type='button'
            variant='ghost'
            disabled={busy}
            onClick={() => setLogout(true)}
          >
            {t('Sign out')}
          </Button>
        </form>
      </Dialog>
      <SignOutDialog open={logout} onOpenChange={setLogout} />
    </>
  )
}
