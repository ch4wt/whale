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
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import type { useImageCode } from '../hooks/use-image-code'

export function ImageCode(props: {
  challenge: ReturnType<typeof useImageCode>
}) {
  const { t } = useTranslation()
  const challenge = props.challenge
  if (!challenge.enabled) return null
  return (
    <div className='flex items-center gap-2'>
      <Input
        aria-label={t('Image verification code')}
        placeholder={t('Image verification code')}
        autoComplete='off'
        maxLength={4}
        value={challenge.answer}
        onChange={(e) => challenge.setAnswer(e.target.value)}
      />
      <Button
        variant='outline'
        type='button'
        aria-label={t('Refresh')}
        disabled={challenge.loading}
        onClick={challenge.refresh}
      >
        {challenge.image ? (
          <img
            src={challenge.image}
            alt={t('Image verification code')}
            className='h-8'
          />
        ) : (
          t('Refresh')
        )}
      </Button>
    </div>
  )
}
