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
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, expect, it, vi } from 'vitest'

import {
  PromptInput,
  PromptInputAttachments,
  PromptInputProvider,
  PromptInputTextarea,
} from '../prompt-input'

afterEach(() => vi.unstubAllGlobals())

it('retains a failed upload for retry and clears it after successful submission', async () => {
  const user = userEvent.setup()
  const submit = vi.fn()
  const report = vi.spyOn(toast, 'error')
  const file = new File(['abc'], 'sample.txt', { type: 'text/plain' })
  class BlobUrl extends URL {
    static createObjectURL = () => 'blob:sample'
    static revokeObjectURL = vi.fn()
  }
  vi.stubGlobal('URL', BlobUrl)
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockRejectedValueOnce(new Error('Cannot read attachment'))
      .mockResolvedValueOnce({ blob: async () => file })
  )

  render(
    <PromptInputProvider initialInput='summarize'>
      <PromptInput onSubmit={submit}>
        <PromptInputAttachments>
          {(part) => <span>{part.filename}</span>}
        </PromptInputAttachments>
        <PromptInputTextarea />
      </PromptInput>
    </PromptInputProvider>
  )
  await user.upload(screen.getByLabelText('Upload files'), file)
  const input = screen.getByRole('textbox')
  await user.click(input)
  await user.keyboard('{Enter}')
  await waitFor(() => expect(report).toHaveBeenCalled())
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByText('sample.txt')).toBeVisible()
  expect(input).toHaveValue('summarize')

  await user.keyboard('{Enter}')
  await waitFor(() => expect(input).toHaveValue(''))
  expect(submit.mock.calls[0][0]).toMatchObject({
    text: 'summarize',
    files: [{ filename: 'sample.txt', url: 'data:text/plain;base64,YWJj' }],
  })
  expect(screen.queryByText('sample.txt')).toBeNull()
})
