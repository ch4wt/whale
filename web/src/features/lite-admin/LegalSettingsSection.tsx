/*
Copyright (C) 2023-2026 QuantumNous
*/
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { RichContent } from '@/components/rich-content'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { getPrivacyPolicy, getUserAgreement } from '@/features/legal/api'
import { useUpdateOption } from '@/features/system-settings/hooks/use-update-option'
import { handleServerError } from '@/lib/handle-server-error'
import { requireServerSuccess } from '@/lib/server-error-message'
import { useAuthStore } from '@/stores/auth-store'

const documents = [
  { key: 'user_agreement', title: 'User Agreement', fetch: getUserAgreement },
  { key: 'privacy_policy', title: 'Privacy Policy', fetch: getPrivacyPolicy },
] as const

export function LegalSettingsSection() {
  const { t } = useTranslation()
  const role = useAuthStore((state) => state.auth.user?.role ?? 0)
  return (
    <section
      className='space-y-4 border-t pt-5'
      aria-label={t('Service Agreements')}
    >
      <div>
        <h2 className='font-semibold'>{t('Service Agreements')}</h2>
        <p className='text-muted-foreground mt-1 text-sm'>
          {t(
            'Upload a UTF-8 Markdown file (up to 1 MB), preview it, then publish to registration and system settings.'
          )}
        </p>
      </div>
      {role < 1000 ? (
        <p className='text-muted-foreground text-sm'>
          {t('Only root administrators can update service agreements.')}
        </p>
      ) : null}
      {documents.map((document) => (
        <LegalUpload
          key={document.key}
          document={document}
          canEdit={role >= 1000}
        />
      ))}
    </section>
  )
}

function LegalUpload(props: {
  document: (typeof documents)[number]
  canEdit: boolean
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<{ name: string; content: string } | null>(
    null
  )
  const [preview, setPreview] = useState(false)
  const [reading, setReading] = useState(false)
  const queryKey = props.document.key.replaceAll('_', '-')
  const query = useQuery({
    queryKey: [queryKey],
    queryFn: async () => requireServerSuccess(await props.document.fetch()),
    staleTime: 0,
  })
  const save = useUpdateOption()
  const content = draft?.content ?? query.data?.data ?? ''
  const title = t(props.document.title)
  const busy = reading || save.isPending
  return (
    <div className='space-y-3 rounded-xl border p-4'>
      <Label htmlFor={`upload-${props.document.key}`}>{title}</Label>
      <p className='text-muted-foreground text-sm' role='status'>
        {draft
          ? t('Selected file: {{name}}. Preview before publishing.', {
              name: draft.name,
            })
          : null}
        {!draft && query.isPending ? t('Loading...') : null}
        {!draft && query.isError
          ? t('Failed to load agreement. Please retry.')
          : null}
        {!draft && query.isSuccess
          ? t(query.data.data ? 'Published' : 'Not configured')
          : null}
      </p>
      <Input
        id={`upload-${props.document.key}`}
        type='file'
        accept='.md,.markdown,text/markdown'
        disabled={!props.canEdit || busy}
        onChange={async (event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (!file) return
          setReading(true)
          try {
            if (
              !/\.(md|markdown)$/i.test(file.name) ||
              file.size > 1024 * 1024
            ) {
              throw new Error(t('Choose a Markdown file no larger than 1 MB.'))
            }
            const text = new TextDecoder('utf-8', { fatal: true })
              .decode(await file.arrayBuffer())
              .replace(/^\uFEFF/, '')
            if (!text.trim() || text.includes('\0')) {
              throw new Error(t('The agreement must contain valid UTF-8 text.'))
            }
            setDraft({ name: file.name, content: text })
            setPreview(true)
          } catch (error) {
            handleServerError(
              error instanceof TypeError
                ? new Error(t('The agreement must contain valid UTF-8 text.'))
                : error,
              t('The agreement must contain valid UTF-8 text.')
            )
          } finally {
            setReading(false)
          }
        }}
      />
      <div className='flex flex-wrap gap-2'>
        <Button
          variant='outline'
          disabled={!content || busy}
          onClick={() => setPreview(true)}
        >
          {t('Preview')}
        </Button>
        {query.isError ? (
          <Button variant='outline' onClick={() => void query.refetch()}>
            {t('Retry')}
          </Button>
        ) : null}
        {draft ? (
          <Button
            variant='ghost'
            disabled={busy}
            onClick={() => setDraft(null)}
          >
            {t('Cancel')}
          </Button>
        ) : null}
      </div>
      <Dialog
        open={preview}
        onOpenChange={(open) => {
          if (!save.isPending) setPreview(open)
        }}
        title={title}
        contentClassName='sm:max-w-4xl'
        contentHeight='min(65dvh, 720px)'
        footer={
          draft ? (
            <Button
              disabled={busy}
              onClick={() =>
                save.mutate(
                  { key: `legal.${props.document.key}`, value: draft.content },
                  {
                    onSuccess: () => {
                      queryClient.setQueryData([queryKey], {
                        success: true,
                        data: draft.content,
                      })
                      setDraft(null)
                      setPreview(false)
                    },
                  }
                )
              }
            >
              {save.isPending ? t('Saving...') : t('Publish agreement')}
            </Button>
          ) : undefined
        }
      >
        <RichContent content={content} mode='markdown' />
      </Dialog>
    </div>
  )
}
