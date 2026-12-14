import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'

// rspack 构建期 DefinePlugin 注入的常量，单测环境补空串即可
;(globalThis as { __API_ORIGIN__?: string }).__API_ORIGIN__ ??= ''

const {
  ACCEPTED_EXTS,
  MAX_DOCUMENTS_PER_REQUEST,
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_TOTAL_BYTES,
  MAX_IMAGE_TOTAL_MB,
  MAX_SIZE_MB,
  MAX_USER_DATA_SIZE_MB,
  cancelUpload,
  describeUploadError,
  getFileExt,
  getFileViewType,
  getUploadPurpose,
  isAcceptedExt,
  isImage,
  isServerIdResized,
  markServerIdResized,
  onUploadNotice,
  resetUploads,
  resolveMimeType,
  uploadAttachment,
  useUploads,
  validateFiles,
  validateImageBudget,
} = await import('../attachments.js')
const { ApiError, deleteFile } = await import('../api/client.js')
const { isUploadImageOversized } = await import('../../utils/resizeUploadImage.js')

class MemoryStorage implements Storage {
  private readonly data = new Map<string, string>()
  get length() {
    return this.data.size
  }
  clear() {
    this.data.clear()
  }
  getItem(key: string) {
    return this.data.get(key) ?? null
  }
  key(index: number) {
    return [...this.data.keys()][index] ?? null
  }
  removeItem(key: string) {
    this.data.delete(key)
  }
  setItem(key: string, value: string) {
    this.data.set(key, String(value))
  }
}

const originals = {
  fetch: globalThis.fetch,
  localStorage: globalThis.localStorage,
  Image: globalThis.Image,
  document: globalThis.document,
  createObjectURL: URL.createObjectURL,
  revokeObjectURL: URL.revokeObjectURL,
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: new MemoryStorage(),
    configurable: true,
  })
  resetUploads()
})

afterEach(() => {
  resetUploads()
  Object.defineProperty(globalThis, 'fetch', { value: originals.fetch, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', {
    value: originals.localStorage,
    configurable: true,
  })
  Object.defineProperty(globalThis, 'Image', { value: originals.Image, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: originals.document, configurable: true })
  URL.createObjectURL = originals.createObjectURL
  URL.revokeObjectURL = originals.revokeObjectURL
})

test('uploadExts has no duplicate E/ML entries and extension matching is case-insensitive', () => {
  assert.equal(ACCEPTED_EXTS.includes('E'), false)
  assert.equal(ACCEPTED_EXTS.includes('ML'), false)
  assert.equal(isAcceptedExt('program.E'), true)
  assert.equal(isAcceptedExt('module.ML'), true)
  assert.equal(isAcceptedExt('Dracula.tmTheme'), true)
  assert.equal(isAcceptedExt('theme.STTHEME'), true)
  assert.equal(isAcceptedExt('photo.heic'), false)
  assert.equal(isAcceptedExt('binary.exe'), false)
  assert.equal(getFileExt('README'), '')
})

test('resolveMimeType covers all accepted image extensions when browser omits file.type', () => {
  const cases: Array<[string, string]> = [
    ['a.png', 'image/png'],
    ['a.apng', 'image/apng'],
    ['a.jpg', 'image/jpeg'],
    ['a.jpeg', 'image/jpeg'],
    ['a.jfif', 'image/jpeg'],
    ['a.gif', 'image/gif'],
    ['a.webp', 'image/webp'],
    ['a.bmp', 'image/bmp'],
    ['a.dib', 'image/bmp'],
    ['a.ico', 'image/x-icon'],
    ['a.tif', 'image/tiff'],
    ['a.tiff', 'image/tiff'],
    ['a.avif', 'image/avif'],
    ['a.svg', 'image/svg+xml'],
    ['a.svgz', 'image/svg+xml'],
    ['a.xbm', 'image/x-xbitmap'],
  ]
  for (const [name, expected] of cases) {
    const file = new File(['x'], name, { type: '' })
    assert.equal(resolveMimeType(file), expected, `resolveMimeType(${name})`)
    assert.equal(isImage(resolveMimeType(file)), true, `isImage(${name})`)
  }
  const explicit = new File(['x'], 'custom.png', { type: 'image/webp' })
  assert.equal(resolveMimeType(explicit), 'image/webp')
})

test('getFileViewType allows images and PDF while forcing download for active web/text files', () => {
  assert.equal(getFileViewType('report.PDF'), 'application/pdf')
  assert.equal(getFileViewType('chart.svg'), 'image/svg+xml')
  assert.equal(getFileViewType('photo.avif'), 'image/avif')
  assert.equal(getFileViewType('scan.tiff'), 'image/tiff')
  assert.equal(getFileViewType('page.html'), '')
  assert.equal(getFileViewType('script.js'), '')
  assert.equal(getFileViewType('notes.txt'), '')
  assert.equal(getFileViewType('doc.docx'), '')
})

test('getUploadPurpose and validateFiles enforce purpose-specific size and count limits', () => {
  assert.equal(getUploadPurpose('photo.bmp', true), null)
  assert.equal(getUploadPurpose('slides.pptx', false), 'rich_layout_recognition')
  assert.equal(getUploadPurpose('paper.pdf', false), 'rich_layout_recognition')
  assert.equal(getUploadPurpose('notes.md', false), 'user_data')
  assert.equal(getUploadPurpose('sheet.xlsx', false), 'user_data')

  const makeSizedFile = (name: string, size: number, type = '') => {
    const file = new File(['x'], name, { type })
    Object.defineProperty(file, 'size', { value: size })
    return file
  }

  assert.deepEqual(validateFiles([makeSizedFile('bad.exe', 10)], []), {
    key: 'uploadUnsupportedFormat',
  })
  assert.deepEqual(
    validateFiles([makeSizedFile('big.txt', MAX_USER_DATA_SIZE_MB * 1024 * 1024 + 1)], []),
    { key: 'uploadMaxMBSize', params: { size: MAX_USER_DATA_SIZE_MB } }
  )
  assert.equal(
    validateFiles([makeSizedFile('big.pdf', (MAX_USER_DATA_SIZE_MB + 1) * 1024 * 1024)], []),
    null
  )
  assert.deepEqual(validateFiles([makeSizedFile('huge.pdf', MAX_SIZE_MB * 1024 * 1024 + 1)], []), {
    key: 'uploadMaxMBSize',
    params: { size: MAX_SIZE_MB },
  })
  // 图片与文档分别计数：51 张图片可加入草稿，21 个文档被拦下，且文档与图片互不挤占额度
  assert.equal(
    validateFiles(
      Array.from({ length: 51 }, (_, i) => makeSizedFile(`photo-${i}.png`, 10, 'image/png')),
      []
    ),
    null
  )
  assert.deepEqual(
    validateFiles(
      [makeSizedFile('extra.txt', 10)],
      Array.from({ length: MAX_DOCUMENTS_PER_REQUEST }, () => ({ isImage: false }))
    ),
    {
      key: 'uploadMaxDocuments',
      params: { count: MAX_DOCUMENTS_PER_REQUEST },
    }
  )
  assert.equal(
    validateFiles(
      [makeSizedFile('photo.png', 10, 'image/png')],
      Array.from({ length: MAX_DOCUMENTS_PER_REQUEST }, () => ({ isImage: false }))
    ),
    null
  )
  assert.deepEqual(
    validateFiles(
      [makeSizedFile('extra.png', 10, 'image/png')],
      Array.from({ length: MAX_IMAGES_PER_REQUEST }, () => ({ isImage: true }))
    ),
    {
      key: 'uploadMaxImages',
      params: { count: MAX_IMAGES_PER_REQUEST },
    }
  )
})

test('uploadAttachment sends purpose before file for docs, omits purpose for images, and sends both auth headers', async () => {
  const calls: Array<{
    url: string
    headers: Record<string, string>
    entries: Array<[string, FormDataEntryValue]>
  }> = []

  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        entries: [...form.entries()],
      })
      return new Response(
        JSON.stringify({
          id: `file-api-${calls.length}`,
          type: 'file',
          size_bytes: 4,
          created_at: '2026-12-10T00:00:00Z',
          filename: 'f',
          mime_type: 'text/plain',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    },
    configurable: true,
  })

  const pdfId = await uploadAttachment(
    'sk-test',
    'local-pdf',
    new File(['%PDF'], 'doc.pdf', { type: 'application/pdf' }),
    'doc.pdf',
    false
  )
  const txtId = await uploadAttachment(
    'sk-test',
    'local-txt',
    new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    'notes.txt',
    false
  )
  const imgId = await uploadAttachment(
    'sk-test',
    'local-img',
    new File(['raw'], 'pic.png', { type: 'image/png' }),
    'pic.png',
    true
  )

  assert.equal(pdfId, 'file-api-1')
  assert.equal(txtId, 'file-api-2')
  assert.equal(imgId, 'file-api-3')
  assert.equal(isServerIdResized('file-api-3'), true)

  assert.equal(calls[0].url, '/v1/files')
  assert.equal(calls[0].headers['x-api-key'], 'sk-test')
  assert.equal(calls[0].headers['Authorization'], 'Bearer sk-test')
  assert.equal(calls[0].headers['anthropic-beta'], 'files-api-2025-04-14')
  assert.deepEqual(
    calls[0].entries.map(([k]) => k),
    ['purpose', 'file']
  )
  assert.equal(calls[0].entries[0][1], 'rich_layout_recognition')

  assert.deepEqual(
    calls[1].entries.map(([k]) => k),
    ['purpose', 'file']
  )
  assert.equal(calls[1].entries[0][1], 'user_data')

  assert.deepEqual(
    calls[2].entries.map(([k]) => k),
    ['file']
  )
})

test('uploadAttachment downscales oversized (>4096px) images before upload and preserves <=4096px images', async () => {
  let mockDims = { width: 8000, height: 4000 }
  let canvasDraws = 0
  let lastCanvasSize = { width: 0, height: 0 }

  class FakeImage {
    src = ''
    naturalWidth = 0
    naturalHeight = 0
    async decode() {
      this.naturalWidth = mockDims.width
      this.naturalHeight = mockDims.height
    }
  }

  Object.defineProperty(globalThis, 'Image', { value: FakeImage, configurable: true })
  URL.createObjectURL = () => 'blob:fake-image'
  URL.revokeObjectURL = () => {}
  Object.defineProperty(globalThis, 'document', {
    value: {
      createElement: (tag: string) => {
        assert.equal(tag, 'canvas')
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
              canvasDraws += 1
              lastCanvasSize = { width: w, height: h }
            },
          }),
          toBlob: (cb: (b: Blob | null) => void, type?: string) => {
            cb(new Blob(['resized-bytes'], { type: type ?? 'image/png' }))
          },
        }
        return canvas
      },
    },
    configurable: true,
  })

  const uploadedFiles: File[] = []
  Object.defineProperty(globalThis, 'fetch', {
    value: async (_input: string | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      uploadedFiles.push(form.get('file') as File)
      return new Response(JSON.stringify({ id: `file-api-img-${uploadedFiles.length}` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    },
    configurable: true,
  })

  // 1. Oversized 8000x4000 BMP -> resized to 4096x2048 PNG
  const bigBmp = new File(['original-big'], 'huge.bmp', { type: 'image/bmp' })
  assert.equal(await isUploadImageOversized(bigBmp), true)
  const bigId = await uploadAttachment('sk-test', 'big-1', bigBmp, 'huge.bmp', true)
  assert.equal(bigId, 'file-api-img-1')
  assert.equal(canvasDraws, 1)
  assert.deepEqual(lastCanvasSize, { width: 4096, height: 2048 })
  assert.equal(uploadedFiles[0].name, 'huge.png')
  assert.equal(uploadedFiles[0].type, 'image/png')
  assert.equal(await uploadedFiles[0].text(), 'resized-bytes')
  assert.equal(isServerIdResized(bigId), true)

  // 2. Normal 2000x1000 JPEG -> uploaded untouched
  mockDims = { width: 2000, height: 1000 }
  const smallJpg = new File(['original-small'], 'normal.jpg', { type: 'image/jpeg' })
  assert.equal(await isUploadImageOversized(smallJpg), false)
  const smallId = await uploadAttachment('sk-test', 'small-1', smallJpg, 'normal.jpg', true)
  assert.equal(smallId, 'file-api-img-2')
  assert.equal(canvasDraws, 1)
  assert.equal(uploadedFiles[1].name, 'normal.jpg')
  assert.equal(await uploadedFiles[1].text(), 'original-small')

  // 3. Oversized 6000x3000 JPEG with empty file.type (e.g. Windows) -> MIME backfilled as image/jpeg so resize keeps JPEG
  mockDims = { width: 6000, height: 3000 }
  const untypedJpg = new File(['original-untyped'], 'camera.jpg', { type: '' })
  const untypedId = await uploadAttachment('sk-test', 'untyped-1', untypedJpg, 'camera.jpg', true)
  assert.equal(untypedId, 'file-api-img-3')
  assert.equal(canvasDraws, 2)
  assert.deepEqual(lastCanvasSize, { width: 4096, height: 2048 })
  assert.equal(uploadedFiles[2].name, 'camera.jpg')
  assert.equal(uploadedFiles[2].type, 'image/jpeg')
})

test('cancelUpload followed synchronously by uploadAttachment starts a fresh upload without AbortError', async () => {
  let attempt = 0
  Object.defineProperty(globalThis, 'fetch', {
    value: (_input: string | URL, init?: RequestInit) => {
      attempt += 1
      if (attempt === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          )
        })
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: 'file-api-restarted' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    },
    configurable: true,
  })

  const first = uploadAttachment('sk-test', 'same-id', new File(['1'], 'a.txt'), 'a.txt', false)
  cancelUpload('same-id')
  const second = uploadAttachment('sk-test', 'same-id', new File(['2'], 'a.txt'), 'a.txt', false)

  await assert.rejects(first)
  const serverId = await second
  assert.equal(serverId, 'file-api-restarted')
  assert.deepEqual(useUploads.getState().tasks['same-id'], {
    status: 'done',
    serverId: 'file-api-restarted',
  })
})

test('uploadAttachment surfaces quota notices, parse failures, and invalid 200 payloads cleanly', async () => {
  const notices: unknown[] = []
  const unsub = onUploadNotice((n) => notices.push(n))
  try {
    Object.defineProperty(globalThis, 'fetch', {
      value: async () =>
        new Response(
          JSON.stringify({
            error: { message: 'User file count limit exceeded: limit 100 (request id: req-1)' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        ),
      configurable: true,
    })

    await assert.rejects(
      uploadAttachment('sk-test', 'err-quota', new File(['x'], 'a.txt'), 'a.txt', false),
      (err: unknown) => err instanceof ApiError && err.status === 400
    )
    assert.equal(notices.length, 1)
    assert.equal(useUploads.getState().tasks['err-quota']?.status, 'error')

    Object.defineProperty(globalThis, 'fetch', {
      value: async () =>
        new Response(
          JSON.stringify({ error: { message: 'Failed to recognize the file' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        ),
      configurable: true,
    })
    await assert.rejects(
      uploadAttachment('sk-test', 'err-parse', new File(['x'], 'bad.pdf'), 'bad.pdf', false),
      (err: unknown) => {
        assert.deepEqual(describeUploadError(err), { key: 'uploadParseFailed' })
        return true
      }
    )

    // Non-JSON / HTML 200 fallback should fail with protocol ApiError rather than undefined id
    Object.defineProperty(globalThis, 'fetch', {
      value: async () => new Response('<html>not api</html>', { status: 200 }),
      configurable: true,
    })
    await assert.rejects(
      uploadAttachment('sk-test', 'err-html', new File(['x'], 'b.txt'), 'b.txt', false),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol'
    )
  } finally {
    unsub()
  }
})

test('cancelUpload and resetUploads immediately reject queued and active uploads without hanging', async () => {
  let fetchCount = 0
  Object.defineProperty(globalThis, 'fetch', {
    value: (_input: string | URL, init?: RequestInit) => {
      fetchCount += 1
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        )
      })
    },
    configurable: true,
  })

  // Start 5 uploads: first 3 active, 4th and 5th queued
  const p1 = uploadAttachment('sk-test', 'q1', new File(['1'], '1.txt'), '1.txt', false)
  const p2 = uploadAttachment('sk-test', 'q2', new File(['2'], '2.txt'), '2.txt', false)
  const p3 = uploadAttachment('sk-test', 'q3', new File(['3'], '3.txt'), '3.txt', false)
  const p4 = uploadAttachment('sk-test', 'q4', new File(['4'], '4.txt'), '4.txt', false)
  const p5 = uploadAttachment('sk-test', 'q5', new File(['5'], '5.txt'), '5.txt', false)

  // Allow microtasks for the 3 active jobs to reach fetch
  await Promise.resolve()
  assert.equal(fetchCount, 3)

  // Cancel queued q4 -> rejects immediately without ever hitting fetch
  cancelUpload('q4')
  await assert.rejects(p4)
  assert.equal(fetchCount, 3)
  assert.equal(useUploads.getState().tasks['q4'], undefined)

  // Mark an ID resized and then resetUploads() -> aborts q1, q2, q3 AND queued q5
  markServerIdResized('file-api-old')
  assert.equal(isServerIdResized('file-api-old'), true)
  resetUploads()

  const settled = await Promise.allSettled([p1, p2, p3, p5])
  assert.equal(
    settled.every((item) => item.status === 'rejected'),
    true
  )
  assert.equal(fetchCount, 3)
  assert.deepEqual(useUploads.getState().tasks, {})
  assert.equal(isServerIdResized('file-api-old'), false)
})

test('deleteFile sends x-api-key, Authorization Bearer, and anthropic-beta header', async () => {
  let capturedUrl = ''
  let capturedMethod = ''
  let capturedHeaders: Record<string, string> = {}
  Object.defineProperty(globalThis, 'fetch', {
    value: async (input: string | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedMethod = init?.method ?? ''
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(JSON.stringify({ id: 'file-api-9', deleted: true }), { status: 200 })
    },
    configurable: true,
  })

  await deleteFile('sk-del', 'file-api-9')
  assert.equal(capturedUrl, '/v1/files/file-api-9')
  assert.equal(capturedMethod, 'DELETE')
  assert.equal(capturedHeaders['x-api-key'], 'sk-del')
  assert.equal(capturedHeaders['Authorization'], 'Bearer sk-del')
  assert.equal(capturedHeaders['anthropic-beta'], 'files-api-2025-04-14')
})

test('upload errors distinguish content limits, request size, timeouts and network failures', () => {
  for (const [error, key] of [
    [new ApiError('http', 'File text content exceeds the limit of 8 MiB', 400), 'uploadTextLimit'],
    [new ApiError('http', 'Payload Too Large', 413), 'uploadTooLarge'],
    [new ApiError('http', 'Request Timeout', 408), 'uploadTimeout'],
    [new ApiError('http', 'Gateway Timeout', 504), 'uploadTimeout'],
    [new ApiError('network', 'Failed to fetch'), 'uploadNetworkError'],
  ] as const) {
    assert.equal(describeUploadError(error).key, key)
  }
})

test('a failed upload keeps a diagnostic request ID without displaying the raw response', async () => {
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async () => Response.json({ error: { message: 'private upstream message' } }, {
      status: 413, headers: { 'X-Oneapi-Request-Id': 'request-123' },
    }),
  })
  await assert.rejects(uploadAttachment('key', 'doc', new Blob(['a']), 'a.txt', false))
  const task = useUploads.getState().tasks.doc
  assert.ok(task.status === 'error')
  assert.equal(task.error.key, 'uploadTooLarge')
  assert.equal(task.requestId, 'request-123')
  assert.equal(task.retryable, false)
})

test('the 8 MiB boundary and binary containers keep normal uploads, oversized invalid UTF-8 stays local', async () => {
  const calls: string[] = []
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: async (_url: string, init: RequestInit) => {
      calls.push(((init.body as FormData).get('file') as File).name)
      return Response.json({ id: 'file-api-' + calls.length })
    },
  })
  const limit = 8 * 1024 * 1024
  const text = new Blob(['x'.repeat(limit)])
  await uploadAttachment('key', 'exact', text, 'exact.txt', false)
  await uploadAttachment('key', 'sheet', new Blob([text, 'x']), 'sheet.xlsx', false)
  await assert.rejects(uploadAttachment('key', 'bad', new Blob([text, new Uint8Array([255])]), 'bad.txt', false))
  const task = useUploads.getState().tasks.bad
  assert.ok(task.status === 'error')
  assert.equal(task.error.key, 'uploadInvalidEncoding')
  const large = new Blob([text, 'x'])
  const pending = uploadAttachment('key', 'large', large, 'large.txt', false)
  cancelUpload('large')
  await assert.rejects(pending)
  assert.equal(useUploads.getState().tasks.large, undefined)
  assert.deepEqual(calls, ['exact.txt', 'sheet.xlsx'])
})

test('document budgets count summaries and repeated references but exclude images and missing files', async () => {
  const { validateDocumentBudget } = await import('../textBatches.js')
  const file = { id: '1', serverId: 'file-api-a', name: 'book.txt', mimeType: 'text/plain', size: 30 * 1024 * 1024, isImage: false }
  const summary = { ...file, summaryBytes: 4 * 1024 * 1024 }
  validateDocumentBudget([summary, summary, { ...file, serverId: null }, { ...file, isImage: true }])
  assert.throws(() => validateDocumentBudget([summary, summary, { ...file, size: 1 }]), ApiError)
  const pdf = { ...file, name: 'report.pdf', mimeType: 'application/pdf' }
  validateDocumentBudget(Array(20).fill(pdf))
  assert.throws(() => validateDocumentBudget(Array(20).fill(pdf), 1), ApiError)
  assert.throws(() => validateDocumentBudget(Array(21).fill(pdf)), ApiError)
})

test('image budgets enforce 600 count and 200 MiB total while ignoring unsent history images and docs', () => {
  const img = {
    id: 'img-1',
    serverId: 'file-api-img',
    name: 'pic.png',
    mimeType: 'image/png',
    size: 1024,
    isImage: true,
  }
  const doc = { ...img, id: 'doc-1', name: 'big.pdf', mimeType: 'application/pdf', size: MAX_IMAGE_TOTAL_BYTES, isImage: false }
  const unsentImg = { ...img, id: 'unsent-img', serverId: null, size: MAX_IMAGE_TOTAL_BYTES }

  // 600 张小图 + 未发送历史大图 + 文档 均可通过
  validateImageBudget([...Array(MAX_IMAGES_PER_REQUEST).fill(img), unsentImg, doc])

  // 第 601 张已发送图片超限
  assert.throws(
    () => validateImageBudget(Array(MAX_IMAGES_PER_REQUEST + 1).fill(img)),
    (error: unknown) =>
      error instanceof ApiError &&
      error.localMessage?.key === 'requestImageCountLimit' &&
      error.localMessage.params?.count === MAX_IMAGES_PER_REQUEST
  )

  // 图片总体积超过 200 MiB 超限
  const half = { ...img, size: Math.floor(MAX_IMAGE_TOTAL_BYTES / 2) }
  validateImageBudget([half, half])
  assert.throws(
    () => validateImageBudget([half, half, { ...img, size: 1 }]),
    (error: unknown) =>
      error instanceof ApiError &&
      error.localMessage?.key === 'requestImageSizeLimit' &&
      error.localMessage.params?.size === MAX_IMAGE_TOTAL_MB
  )
})

test('describeReply maps HTTP 413 to localized too-large notice', async () => {
  const { describeReply } = await import('../chat/describe.js')
  const notice = describeReply({
    id: 'reply-413',
    role: 'assistant',
    model: null,
    prefix: false,
    blocks: [],
    status: 'error',
    createdAt: 1,
    error: {
      kind: 'http',
      status: 413,
      message: 'Payload Too Large',
    },
  })
  assert.ok(notice)
  assert.ok(notice.text.includes('413'))
})

test('a long line splits only at UTF-8 boundaries and preserves the original BOM and final byte', async () => {
  const { splitText } = await import('../textBatches.js')
  const text = '\uFEFF' + '😀'.repeat(200000) + '末'
  const parts = await splitText(new Blob([text]), new AbortController().signal)
  assert.ok(parts.length > 1)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const pieces = await Promise.all(parts.map(async (part) => decoder.decode(await part.arrayBuffer())))
  assert.equal(pieces.join(''), text)
})

test('getPreviewKind and getPreviewLanguage classify pdf, code, text, and skip binary files', async () => {
  const { getPreviewKind, getPreviewLanguage } = await import('../attachments.js')
  assert.equal(getPreviewKind('report.PDF'), 'pdf')
  assert.equal(getPreviewKind('app.tsx'), 'code')
  assert.equal(getPreviewLanguage('app.tsx'), 'tsx')
  assert.equal(getPreviewKind('README.md'), 'code')
  assert.equal(getPreviewLanguage('README.md'), 'markdown')
  assert.equal(getPreviewKind('notes.txt'), 'text')
  assert.equal(getPreviewKind('data.csv'), 'text')
  assert.equal(getPreviewKind('photo.png'), null)
  assert.equal(getPreviewKind('document.docx'), null)
  assert.equal(getPreviewKind('sheet.xlsx'), null)
})

test('fetchFileContent requests /v1/files/:id/content with auth and files-api headers and returns a Blob', async () => {
  const { API_ORIGIN, fetchFileContent } = await import('../api/client.js')
  const originalFetch = globalThis.fetch
  let capturedUrl = ''
  let capturedHeaders = new Headers()
  let capturedMethod = ''
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    capturedUrl = String(input)
    capturedMethod = init?.method ?? 'GET'
    capturedHeaders = new Headers(init?.headers)
    return new Response('hello world', {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    })
  }) as typeof fetch

  try {
    const blob = await fetchFileContent('sk-test-key', 'file-api/123')
    assert.equal(capturedMethod, 'GET')
    assert.equal(capturedUrl, `${API_ORIGIN}/v1/files/file-api%2F123/content`)
    assert.equal(capturedHeaders.get('x-api-key'), 'sk-test-key')
    assert.equal(capturedHeaders.get('authorization'), 'Bearer sk-test-key')
    assert.ok(capturedHeaders.get('anthropic-beta'))
    assert.equal(await blob.text(), 'hello world')
  } finally {
    globalThis.fetch = originalFetch
  }
})
