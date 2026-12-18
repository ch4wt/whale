import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { ResetPasswordConfirm } from '../index'

it('reset submits the user-selected password and never displays a generated password', async () => {
  const post = vi
    .spyOn(api, 'post')
    .mockResolvedValue({ data: { success: true } })
  const root = createRootRoute()
  const reset = createRoute({
    getParentRoute: () => root,
    path: '/reset',
    component: () => <ResetPasswordConfirm email='hello@example.com' />,
  })
  const login = createRoute({
    getParentRoute: () => root,
    path: '/sign-in',
    component: () => <p>Sign in page</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([reset, login]),
    history: createMemoryHistory({ initialEntries: ['/reset'] }),
  })
  await router.load()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['status'], {})
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  fireEvent.change(await screen.findByLabelText('Verification code'), {
    target: { value: '123456' },
  })
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: 'MyChosenPassword42' },
  })
  fireEvent.change(screen.getByLabelText('Confirm password'), {
    target: { value: 'MyChosenPassword42' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }))
  await screen.findByText('Sign in page')
  expect(post).toHaveBeenCalledWith(
    '/api/auth/reset-password',
    {
      email: 'hello@example.com',
      email_code: '123456',
      new_password: 'MyChosenPassword42',
    },
    { singleUseAuthorization: true, skipAuthRefresh: true }
  )
  expect(
    screen.queryByDisplayValue('MyChosenPassword42')
  ).not.toBeInTheDocument()
})

it('a failed reset request restores the button for retry', async () => {
  vi.spyOn(api, 'post').mockRejectedValue(new Error('offline'))
  const root = createRootRoute({
    component: () => <ResetPasswordConfirm email='hello@example.com' />,
  })
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory(),
  })
  await router.load()
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['status'], {})
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  fireEvent.change(await screen.findByLabelText('Verification code'), {
    target: { value: '123456' },
  })
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: 'MyChosenPassword42' },
  })
  fireEvent.change(screen.getByLabelText('Confirm password'), {
    target: { value: 'MyChosenPassword42' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }))
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Reset password' })).toBeEnabled()
  )
  expect(screen.getByLabelText('Email')).toHaveValue('hello@example.com')
})
