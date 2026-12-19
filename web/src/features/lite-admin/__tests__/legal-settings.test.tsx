/*
Copyright (C) 2023-2026 QuantumNous
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { LegalSettingsSection } from '../LegalSettingsSection'

const originalUser = useAuthStore.getState().auth.user
beforeEach(() => {
  useAuthStore.getState().auth.setUser({ id: 1, username: 'root', role: 1000 })
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: '# Current agreement' },
  })
})
afterEach(() => {
  useAuthStore.getState().auth.setUser(originalUser)
  localStorage.removeItem('status')
})

function renderSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <LegalSettingsSection />
    </QueryClientProvider>
  )
  return client
}

it('previews a Markdown upload and publishes the exact content to the existing option API', async () => {
  const put = vi
    .spyOn(api, 'put')
    .mockResolvedValue({ data: { success: true } })
  const client = renderSettings()
  client.setQueryData(['system-options'], [])
  localStorage.setItem('status', 'cached registration flags')
  const content =
    '# Updated agreement\n\n**Important terms**\n\n| Type | Purpose |\n| --- | --- |\n| AI | Chat |'
  const file = new File([content], 'terms.md', { type: 'text/markdown' })
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode(content).buffer,
  })
  fireEvent.change(screen.getByLabelText('User Agreement'), {
    target: { files: [file] },
  })
  const dialog = await screen.findByRole('dialog', { name: 'User Agreement' })
  expect(
    within(dialog).getByRole('heading', { name: 'Updated agreement' })
  ).toBeVisible()
  expect(within(dialog).getByRole('table')).toBeVisible()
  expect(put).not.toHaveBeenCalled()
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Publish agreement' })
  )
  await waitFor(() =>
    expect(put).toHaveBeenCalledWith('/api/option/', {
      key: 'legal.user_agreement',
      value: content,
    })
  )
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  )
  expect(client.getQueryState(['system-options'])?.isInvalidated).toBe(true)
  expect(localStorage.getItem('status')).toBeNull()
})

it('rejects non-Markdown, empty, oversized and invalid UTF-8 uploads without publishing', async () => {
  const put = vi.spyOn(api, 'put')
  renderSettings()
  const input = screen.getByLabelText('User Agreement')
  for (const [name, bytes, size] of [
    ['terms.html', new Uint8Array([65]), 1],
    ['terms.md', new Uint8Array(), 0],
    ['terms.md', new Uint8Array([255]), 1],
    ['terms.md', new Uint8Array([65]), 1024 * 1024 + 1],
  ] as const) {
    const file = new File([], name)
    Object.defineProperties(file, {
      size: { value: size },
      arrayBuffer: { value: async () => bytes.buffer },
    })
    fireEvent.change(input, { target: { files: [file] } })
    await waitFor(() => expect(input).toBeEnabled())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  }
  expect(put).not.toHaveBeenCalled()
})

it('keeps the selected draft visible when the server rejects publishing', async () => {
  vi.spyOn(api, 'put').mockResolvedValue({
    data: { success: false, message: 'Permission denied' },
  })
  renderSettings()
  const file = new File([], 'privacy.md')
  Object.defineProperty(file, 'arrayBuffer', {
    value: async () => new TextEncoder().encode('# Privacy draft').buffer,
  })
  fireEvent.change(screen.getByLabelText('Privacy Policy'), {
    target: { files: [file] },
  })
  const dialog = await screen.findByRole('dialog', { name: 'Privacy Policy' })
  fireEvent.click(
    within(dialog).getByRole('button', { name: 'Publish agreement' })
  )
  await waitFor(() =>
    expect(
      within(dialog).getByRole('button', { name: 'Publish agreement' })
    ).toBeEnabled()
  )
  expect(within(dialog).getByText('Privacy draft')).toBeVisible()
})

it('allows regular administrators to preview but disables uploads', async () => {
  useAuthStore.getState().auth.setUser({ id: 2, username: 'admin', role: 100 })
  renderSettings()
  expect(screen.getByLabelText('User Agreement')).toBeDisabled()
  expect(screen.getByLabelText('Privacy Policy')).toBeDisabled()
  const preview = (await screen.findAllByRole('button', { name: 'Preview' }))[0]
  await waitFor(() => expect(preview).toBeEnabled())
  fireEvent.click(preview)
  expect(await screen.findByRole('dialog')).toBeVisible()
})
