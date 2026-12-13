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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { channelSchema } from '../../types'
import { ChannelsProvider, useChannels } from '../channels-provider'
import { ChannelTestDialog } from '../dialogs/channel-test-dialog'

let client: QueryClient

const deepSeekChannel = channelSchema.parse({
  id: 12,
  name: 'ds-zhang',
  type: 43,
  key: 'sk-test',
  models:
    'deepseek-v4-flash,deepseek-search,deepseek-fetch,deepseek-asr,deepseek-tts,deepseek-files-ocr',
  group: 'default',
  status: 1,
  created_time: 0,
  test_time: 0,
  response_time: 0,
  balance_updated_time: 0,
})

function TestDialogHarness() {
  const { setCurrentRow } = useChannels()
  const [open, setOpen] = useState(true)

  useEffect(() => {
    setCurrentRow(deepSeekChannel)
  }, [setCurrentRow])

  return <ChannelTestDialog open={open} onOpenChange={setOpen} />
}

function renderTestDialog() {
  return render(
    <QueryClientProvider client={client}>
      <ChannelsProvider>
        <TestDialogHarness />
      </ChannelsProvider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  cleanup()
  client.clear()
  vi.restoreAllMocks()
})

it.each([
  {
    optionLabel: 'DeepSeek Search (/v1/tools/search)',
    endpointType: 'deepseek-tools-search',
    model: 'deepseek-search',
  },
  {
    optionLabel: 'DeepSeek Fetch (/v1/tools/fetch)',
    endpointType: 'deepseek-tools-fetch',
    model: 'deepseek-fetch',
  },
  {
    optionLabel: 'DeepSeek ASR (/v1/tools/asr)',
    endpointType: 'deepseek-tools-asr',
    model: 'deepseek-asr',
  },
  {
    optionLabel: 'DeepSeek TTS (/v1/tools/tts)',
    endpointType: 'deepseek-tools-tts',
    model: 'deepseek-tts',
  },
  {
    optionLabel: 'DeepSeek Files OCR (/v1/files)',
    endpointType: 'deepseek-files-ocr',
    model: 'deepseek-files-ocr',
  },
])(
  'selects $endpointType, disables stream mode, and sends endpoint_type',
  async ({ optionLabel, endpointType, model }) => {
    const getSpy = vi.spyOn(api, 'get').mockResolvedValue({
      data: { success: true, message: '', time: 0.25 },
    } as never)

    const user = userEvent.setup()
    renderTestDialog()

    const streamSwitch = await screen.findByRole('switch', {
      name: 'Stream Mode',
    })
    await user.click(streamSwitch)
    expect(streamSwitch).toBeChecked()

    const endpointInput = screen.getByRole('combobox', {
      name: 'Endpoint Type',
    })
    await user.click(endpointInput)

    const option = await screen.findByRole('option', { name: optionLabel })
    await user.click(option)

    expect(streamSwitch).toHaveAttribute('aria-disabled', 'true')
    expect(streamSwitch).not.toBeChecked()

    const row = screen.getByText(model).closest('tr')
    expect(row).not.toBeNull()
    const testButton = within(row as HTMLElement).getByRole('button', {
      name: 'Test Connection',
    })
    await user.click(testButton)

    await waitFor(() => {
      expect(getSpy).toHaveBeenCalledWith(
        '/api/channel/test/12',
        expect.objectContaining({
          params: {
            model,
            endpoint_type: endpointType,
          },
        })
      )
    })
  }
)
