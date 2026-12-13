import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

test('a staged text shows its extra calls and cost before sending, then clears with the file', async () => {
  const windowBefore = globalThis.window
  const global = globalThis as { __API_ORIGIN__?: string }
  const originBefore = global.__API_ORIGIN__
  global.__API_ORIGIN__ ??= ''
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { matchMedia: () => ({ matches: false }) },
  })
  try {
    const { DraftAttachments } = await import('../DraftAttachments.js')
    const { translate } = await import('../../../i18n/index.js')
    const { setUploadTask, cancelUpload } = await import('../../../services/attachments.js')
    const file = new File(['abc'], 'book.txt')
    const props = {
      items: [{ file, isImage: false, previewUrl: null, id: 'book' }],
      onRemove: () => {},
      onRetry: () => {},
    }
    try {
      setUploadTask('book', { status: 'staged', parts: [file.slice(0, 2), file.slice(2)] })
      const html = renderToStaticMarkup(createElement(DraftAttachments, props))
      assert.ok(html.includes('role="status"'))
      assert.ok(html.includes(translate('batchNotice', { count: 2 })))
      assert.ok(html.includes(translate('batchReady', { count: 2 })))
      setUploadTask('book', {
        status: 'error',
        error: { key: 'uploadTooLarge' },
        retryable: false,
        httpStatus: 413,
        requestId: 'req-123',
      })
      const failed = renderToStaticMarkup(createElement(DraftAttachments, props))
      assert.ok(failed.includes(translate('uploadTooLarge')))
      assert.ok(failed.includes('HTTP 413'))
      assert.ok(failed.includes('req-123'))
      assert.equal(
        renderToStaticMarkup(createElement(DraftAttachments, { ...props, items: [] })),
        ''
      )
    } finally {
      cancelUpload('book')
    }
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: windowBefore })
    global.__API_ORIGIN__ = originBefore
  }
})
