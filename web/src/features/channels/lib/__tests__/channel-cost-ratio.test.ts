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
import { describe, expect, test } from 'vitest'

import { CHANNEL_STATUS } from '../../constants'
import type { Channel } from '../../types'
import {
  CHANNEL_FORM_DEFAULT_VALUES,
  channelFormSchema,
  transformChannelToFormDefaults,
  transformFormDataToCreatePayload,
  transformFormDataToUpdatePayload,
} from '../channel-form'

function createChannelFixture(costRatio: number | null | undefined): Channel {
  return {
    id: 7,
    type: 1,
    key: '',
    openai_organization: null,
    test_model: null,
    status: CHANNEL_STATUS.ENABLED,
    name: 'Free Mirror',
    weight: 0,
    created_time: 1700000000,
    test_time: 0,
    response_time: 0,
    base_url: 'https://api.example.com',
    other: '',
    balance: 0,
    balance_updated_time: 0,
    models: 'gpt-4o',
    group: 'default',
    used_quota: 0,
    model_mapping: null,
    status_code_mapping: null,
    priority: 0,
    cost_ratio: costRatio,
    auto_ban: 1,
    other_info: '',
    tag: null,
    setting: '{}',
    param_override: null,
    header_override: null,
    remark: '',
    max_input_tokens: 0,
    channel_info: {
      is_multi_key: false,
      multi_key_size: 0,
      multi_key_polling_index: 0,
      multi_key_mode: 'random',
    },
    settings: '{}',
  }
}

describe('channel cost_ratio form handling', () => {
  test('defaults cost_ratio to 1 when null/undefined and preserves explicit 0', () => {
    expect(
      transformChannelToFormDefaults(createChannelFixture(null)).cost_ratio
    ).toBe(1)
    expect(
      transformChannelToFormDefaults(createChannelFixture(0)).cost_ratio
    ).toBe(0)
    expect(
      transformChannelToFormDefaults(createChannelFixture(0.75)).cost_ratio
    ).toBe(0.75)
  })

  test('preserves explicit cost_ratio=0 in create and update payloads and rejects out-of-range values', () => {
    const validZero = channelFormSchema.safeParse({
      ...CHANNEL_FORM_DEFAULT_VALUES,
      name: 'Free Channel',
      models: 'gpt-4o',
      key: 'sk-test',
      cost_ratio: 0,
    })
    expect(validZero.success).toBe(true)

    const created = transformFormDataToCreatePayload({
      ...CHANNEL_FORM_DEFAULT_VALUES,
      name: 'Free Channel',
      models: 'gpt-4o',
      key: 'sk-test',
      cost_ratio: 0,
    })
    expect(created.channel.cost_ratio).toBe(0)

    const updated = transformFormDataToUpdatePayload(
      {
        ...CHANNEL_FORM_DEFAULT_VALUES,
        name: 'Free Channel',
        models: 'gpt-4o',
        cost_ratio: 0,
      },
      7
    )
    expect(updated.cost_ratio).toBe(0)

    const invalidNegative = channelFormSchema.safeParse({
      ...CHANNEL_FORM_DEFAULT_VALUES,
      name: 'Bad Channel',
      models: 'gpt-4o',
      key: 'sk-test',
      cost_ratio: -0.1,
    })
    expect(invalidNegative.success).toBe(false)

    const invalidHigh = channelFormSchema.safeParse({
      ...CHANNEL_FORM_DEFAULT_VALUES,
      name: 'Bad Channel',
      models: 'gpt-4o',
      key: 'sk-test',
      cost_ratio: 101,
    })
    expect(invalidHigh.success).toBe(false)
  })
})
