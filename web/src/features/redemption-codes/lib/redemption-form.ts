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
import type { TFunction } from 'i18next'
import { z } from 'zod'

import { getCurrencyDisplay } from '@/lib/currency'
import { parseQuotaFromDollars, quotaUnitsToEditableAmount } from '@/lib/format'

import {
  REDEMPTION_VALIDATION,
  getRedemptionFormErrorMessages,
} from '../constants'
import {
  REDEMPTION_FUND_TYPE_VALUES,
  type RedemptionFormData,
  type RedemptionFundType,
  type Redemption,
} from '../types'

// ============================================================================
// Form Schema (use getRedemptionFormSchema(t) in components for i18n messages)
// ============================================================================

export function getRedemptionFormSchema(t: TFunction) {
  const msg = getRedemptionFormErrorMessages(t)
  return z
    .object({
      name: z
        .string()
        .min(REDEMPTION_VALIDATION.NAME_MIN_LENGTH, msg.NAME_LENGTH_INVALID)
        .max(REDEMPTION_VALIDATION.NAME_MAX_LENGTH, msg.NAME_LENGTH_INVALID),
      quota_dollars: z.number().min(0, t('Quota must be a positive number')),
      expired_time: z.date().nullable(),
      count: z
        .number()
        .min(REDEMPTION_VALIDATION.COUNT_MIN, msg.COUNT_INVALID)
        .max(REDEMPTION_VALIDATION.COUNT_MAX, msg.COUNT_INVALID)
        .optional(),
      fund_type: z.enum(REDEMPTION_FUND_TYPE_VALUES),
      paid_amount_cny: z.number().min(0, t('Paid amount must be non-negative')),
      gift_expire_days: z
        .number()
        .int(t('Gift expiration days must be an integer'))
        .min(
          REDEMPTION_VALIDATION.GIFT_EXPIRE_DAYS_MIN,
          t('Gift expiration days must be between 0 and 3650')
        )
        .max(
          REDEMPTION_VALIDATION.GIFT_EXPIRE_DAYS_MAX,
          t('Gift expiration days must be between 0 and 3650')
        ),
    })
    .superRefine((data, ctx) => {
      if (data.fund_type !== 'mixed') return
      const { config } = getCurrencyDisplay()
      const totalCny =
        parseQuotaFromDollars(data.quota_dollars) / config.quotaPerUnit
      if (data.paid_amount_cny <= 0 || data.paid_amount_cny >= totalCny) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['paid_amount_cny'],
          message: t(
            'For mixed cards, paid amount must be greater than 0 and less than total quota'
          ),
        })
      }
    })
}

export type RedemptionFormValues = {
  name: string
  quota_dollars: number
  expired_time: Date | null
  count?: number
  fund_type: RedemptionFundType
  paid_amount_cny: number
  gift_expire_days: number
}

// ============================================================================
// Form Defaults
// ============================================================================

export const REDEMPTION_FORM_DEFAULT_VALUES: RedemptionFormValues = {
  name: '',
  quota_dollars: 10,
  expired_time: null,
  count: 1,
  fund_type: 'paid',
  paid_amount_cny: 0,
  gift_expire_days: 0,
}

// ============================================================================
// Form Data Transformation
// ============================================================================

/**
 * Transform form data to API payload
 */
export function transformFormDataToPayload(
  data: RedemptionFormValues
): RedemptionFormData {
  const quota = parseQuotaFromDollars(data.quota_dollars)
  const { config } = getCurrencyDisplay()
  const totalCny = Number((quota / config.quotaPerUnit).toFixed(4))

  let paidAmountCny = totalCny
  let giftExpireDays = 0
  if (data.fund_type === 'gift') {
    paidAmountCny = 0
    giftExpireDays = data.gift_expire_days
  } else if (data.fund_type === 'mixed') {
    paidAmountCny = data.paid_amount_cny
    giftExpireDays = data.gift_expire_days
  }

  return {
    name: data.name,
    quota,
    expired_time: data.expired_time
      ? Math.floor(data.expired_time.getTime() / 1000)
      : 0,
    count: data.count || 1,
    fund_type: data.fund_type,
    paid_amount_cny: paidAmountCny,
    gift_expire_days: giftExpireDays,
  }
}

/**
 * Transform redemption data to form defaults
 */
export function transformRedemptionToFormDefaults(
  redemption: Redemption
): RedemptionFormValues {
  const fundType: RedemptionFundType =
    redemption.fund_type === 'mixed' || redemption.fund_type === 'gift'
      ? redemption.fund_type
      : 'paid'
  return {
    name: redemption.name,
    quota_dollars: quotaUnitsToEditableAmount(redemption.quota),
    expired_time:
      redemption.expired_time > 0
        ? new Date(redemption.expired_time * 1000)
        : null,
    count: 1,
    fund_type: fundType,
    paid_amount_cny: redemption.paid_amount_cny ?? 0,
    gift_expire_days: redemption.gift_expire_days ?? 0,
  }
}
