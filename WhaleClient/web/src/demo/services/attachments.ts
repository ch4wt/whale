import { create } from 'zustand'
import type { LinkedMessage, TranslationMessage } from '../i18n/index.js'
import { getAbortReason } from '../utils/abort.js'
import { resizeUploadImage } from '../utils/resizeUploadImage.js'
import { ApiError, uploadFile } from './api/client.js'
import { classifyApiError, getUploadErrorInfo, isRetryableApiError } from './api/errors.js'
import type { FilePurpose } from './api/types.js'
import type { FileAttachment } from './chat/types.js'
import { needsTextBatches, splitText } from './textBatches.js'
import { ACCEPT_FILE_EXTS } from './uploadExts.js'

/** 允许上传的扩展名，按扩展名白名单过滤，清单见 uploadExts.ts */
export const ACCEPTED_EXTS = ACCEPT_FILE_EXTS
const ACCEPTED_EXT_SET = new Set(ACCEPTED_EXTS.map((ext) => ext.toLowerCase()))
/** 选择文件对话框的过滤条件 */
export const ACCEPT = ACCEPTED_EXTS.map((ext) => `.${ext}`).join(',')
/** 单文件大小上限与 Files API 一致 */
export const MAX_SIZE_MB = 64
/** 按 user_data 上传的文件（纯文本、代码、表格、电子书）原文件上限更小 */
export const MAX_USER_DATA_SIZE_MB = 32
/** 单次请求（含上下文历史）最多引用的文档数 */
export const MAX_DOCUMENTS_PER_REQUEST = 20
/** 单次请求（含上下文历史）最多引用的图片数 */
export const MAX_IMAGES_PER_REQUEST = 600
/** 单次请求（含上下文历史）引用图片的总体积上限（MiB） */
export const MAX_IMAGE_TOTAL_MB = 200
export const MAX_IMAGE_TOTAL_BYTES = MAX_IMAGE_TOTAL_MB * 1024 * 1024
/** 同时上传的文件数 */
const MAX_CONCURRENT = 3
const RESIZED_FILE_IDS_KEY = 'chat-demo:resized-file-ids'
const MAX_TRACKED_RESIZED_IDS = 500

/** 文件扩展名（小写，不含点）；没有扩展名时为空 */
export const getFileExt = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

export const isAcceptedExt = (name: string) => ACCEPTED_EXT_SET.has(getFileExt(name))

/** 需要服务端做版面解析的文档；其余非图片文件（纯文本、代码、表格、电子书）无需解析 */
const LAYOUT_RECOGNITION_EXTS = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx'])

/** 上传时的 purpose：图片不传，PDF 与 Word、PPT 做版面解析，其余按 user_data 上传 */
export const getUploadPurpose = (name: string, isImage: boolean): FilePurpose | null => {
  if (isImage) {
    return null
  }
  return LAYOUT_RECOGNITION_EXTS.has(getFileExt(name)) ? 'rich_layout_recognition' : 'user_data'
}

/** 文件允许的最大体积（MB），按上传时的 purpose 区分 */
const getMaxSizeMB = (file: File) =>
  getUploadPurpose(file.name, isImage(resolveMimeType(file))) === 'user_data'
    ? MAX_USER_DATA_SIZE_MB
    : MAX_SIZE_MB

/** 添加前校验：格式 → 大小 → 分类数量（文档与图片分别计数），任一不满足即整批不添加 */
export const validateFiles = (
  files: File[],
  currentAttachments: readonly { isImage: boolean }[] = []
): TranslationMessage | null => {
  if (files.some((file) => !isAcceptedExt(file.name))) {
    return { key: 'uploadUnsupportedFormat' }
  }
  const oversized = files.find((file) => file.size > getMaxSizeMB(file) * 1024 * 1024)
  if (oversized) {
    return { key: 'uploadMaxMBSize', params: { size: getMaxSizeMB(oversized) } }
  }
  let currentDocs = 0
  let currentImages = 0
  for (const item of currentAttachments) {
    if (item.isImage) currentImages++
    else currentDocs++
  }
  let addedDocs = 0
  let addedImages = 0
  for (const file of files) {
    if (isImage(resolveMimeType(file))) addedImages++
    else addedDocs++
  }
  if (addedDocs > 0 && currentDocs + addedDocs > MAX_DOCUMENTS_PER_REQUEST) {
    return { key: 'uploadMaxDocuments', params: { count: MAX_DOCUMENTS_PER_REQUEST } }
  }
  if (addedImages > 0 && currentImages + addedImages > MAX_IMAGES_PER_REQUEST) {
    return { key: 'uploadMaxImages', params: { count: MAX_IMAGES_PER_REQUEST } }
  }
  return null
}

/** 校验单次请求（含历史上下文）实际引用的图片数量与总体积，避免发送后才触发服务端 413。 */
export const validateImageBudget = (files: FileAttachment[]): void => {
  let count = 0
  let bytes = 0
  for (const file of files) {
    if (!file.isImage || !file.serverId) continue
    count++
    bytes += Number.isFinite(file.size) ? file.size : 0
  }
  if (count > MAX_IMAGES_PER_REQUEST) {
    throw new ApiError('protocol', {
      key: 'requestImageCountLimit',
      params: { count: MAX_IMAGES_PER_REQUEST },
    })
  }
  if (bytes > MAX_IMAGE_TOTAL_BYTES) {
    throw new ApiError('protocol', {
      key: 'requestImageSizeLimit',
      params: { size: MAX_IMAGE_TOTAL_MB },
    })
  }
}

/**
 * 上传失败在附件上显示的文案：与设计稿状态对应的用具体原因，其余统一「上传失败」。
 * 服务端原文多为英文且较长，不直接展示。
 */
export const describeUploadError = (error: unknown): TranslationMessage => {
  if (error instanceof ApiError) {
    if (error.localMessage) return error.localMessage
    if (error.status === 408 || error.status === 504) return { key: 'uploadTimeout' }
    if (error.kind === 'protocol') return { key: 'uploadInvalidResponse' }
  }
  const reason = getUploadErrorInfo(error)?.code
  if (reason === 'textLimit') return { key: 'uploadTextLimit' }
  if (reason === 'parseFailed') return { key: 'uploadParseFailed' }
  switch (classifyApiError(error)) {
    case 'serverBusy':
      return { key: 'uploadServerBusy' }
    case 'tooLarge':
      return { key: 'uploadTooLarge' }
    case 'network':
      return { key: 'uploadNetworkError' }
    case 'rateLimited':
      return { key: 'uploadRateLimited' }
    case 'unauthorized':
      return { key: 'replyInvalidApiKey' }
    case 'insufficientBalance':
      return { key: 'replyInsufficientBalance' }
  }
  return { key: 'uploadFileStatusFailed' }
}

type NoticeListener = (notice: LinkedMessage) => void
const noticeListeners = new Set<NoticeListener>()

/** 订阅需要额外提示的上传失败（配额达到上限），由界面层转成 toast */
export const onUploadNotice = (listener: NoticeListener) => {
  noticeListeners.add(listener)
  return () => {
    noticeListeners.delete(listener)
  }
}

/** 删除已上传文件的接口文档 */
const DELETE_FILE_DOCS_URL = 'https://api-docs.deepseek.com/api/delete-file'

/** 文件数或存储空间达到上限：附件上只放得下「上传失败」，原因另用 toast 说明并引导删除旧文件 */
export const describeUploadQuota = (error: unknown): LinkedMessage | undefined => {
  const info = getUploadErrorInfo(error)
  const link = { key: 'uploadDeleteFiles', href: DELETE_FILE_DOCS_URL } as const
  if (info?.code === 'fileCountLimit') {
    return { type: 'error', key: 'uploadFileCountLimit', params: { limit: info.limit ?? '' }, link }
  }
  if (info?.code === 'storageLimit') {
    return { type: 'error', key: 'uploadStorageLimit', params: { limit: info.limit ?? '' }, link }
  }
  return undefined
}

type Job = () => Promise<void>
const queue: Job[] = []
let running = 0

const next = () => {
  while (running < MAX_CONCURRENT) {
    const job = queue.shift()
    if (!job) {
      return
    }
    running++
    void job().finally(() => {
      running--
      next()
    })
  }
}

const readResizedServerIds = (): Set<string> => {
  try {
    const raw = localStorage.getItem(RESIZED_FILE_IDS_KEY)
    if (!raw) {
      return new Set()
    }
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return new Set()
    }
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item !== ''))
  } catch {
    return new Set()
  }
}

const persistResizedServerIds = (ids: Set<string>) => {
  try {
    if (ids.size === 0) {
      localStorage.removeItem(RESIZED_FILE_IDS_KEY)
    } else {
      localStorage.setItem(RESIZED_FILE_IDS_KEY, JSON.stringify([...ids]))
    }
  } catch {
    // 存储不可用时仅在内存中生效
  }
}

let resizedServerIds: Set<string> | null = null

const getResizedServerIds = () => {
  if (!resizedServerIds) {
    resizedServerIds = readResizedServerIds()
  }
  return resizedServerIds
}

/** 记录已通过尺寸检查或缩放上传的服务端 file_id，避免跨轮次/刷新后重复重传。 */
export const markServerIdResized = (serverId: string) => {
  if (!serverId) {
    return
  }
  const ids = getResizedServerIds()
  if (ids.has(serverId)) {
    return
  }
  ids.add(serverId)
  while (ids.size > MAX_TRACKED_RESIZED_IDS) {
    const oldest = ids.values().next().value
    if (oldest === undefined) {
      break
    }
    ids.delete(oldest)
  }
  persistResizedServerIds(ids)
}

export const isServerIdResized = (serverId: string): boolean => getResizedServerIds().has(serverId)

/** 排队上传，最多同时上传 MAX_CONCURRENT 个；排队期间中止的任务会立即拒绝且不会发出请求 */
const enqueueUpload = (
  apiKey: string,
  file: Blob,
  name: string,
  image: boolean,
  signal: AbortSignal
) =>
  new Promise<string | Blob[]>((resolve, reject) => {
    if (signal.aborted) {
      reject(getAbortReason(signal))
      return
    }
    const job: Job = async () => {
      signal.removeEventListener('abort', onQueuedAbort)
      if (signal.aborted) {
        reject(getAbortReason(signal))
        return
      }
      try {
        const mimeType = file.type || (image ? MIME_BY_EXT[getFileExt(name)] || '' : '')
        let body =
          file instanceof File && file.type === mimeType
            ? file
            : new File([file], name, {
                type: mimeType,
                ...(file instanceof File ? { lastModified: file.lastModified } : {}),
              })
        if (image) {
          try {
            body = await resizeUploadImage(body, signal)
          } catch (error) {
            if (signal.aborted) {
              throw error
            }
            // 浏览器无法解码的图片格式（如 TIFF）或无 DOM 环境时，回退上传原件
          }
        }
        if (!image && needsTextBatches(name, mimeType, body.size)) {
          if (body.size > MAX_USER_DATA_SIZE_MB * 1024 * 1024) {
            throw new ApiError('protocol', {
              key: 'uploadMaxMBSize',
              params: { size: MAX_USER_DATA_SIZE_MB },
            })
          }
          resolve(await splitText(body, signal))
          return
        }
        const uploaded = await uploadFile(apiKey, body, getUploadPurpose(body.name, image), signal)
        if (image) {
          markServerIdResized(uploaded.id)
        }
        resolve(uploaded.id)
      } catch (error) {
        reject(error)
      }
    }
    const onQueuedAbort = () => {
      const index = queue.indexOf(job)
      if (index >= 0) {
        queue.splice(index, 1)
        reject(getAbortReason(signal))
      }
    }
    signal.addEventListener('abort', onQueuedAbort, { once: true })
    queue.push(job)
    next()
  })

/**
 * 上传任务按附件的本地 id 登记：输入框选中即开始上传，全部成功后携带 serverId 发送，
 * 不会重复上传；导入的历史附件没有任务，发送前按本地原件补传。
 * 任务只在内存里，历史附件补传未完成时，刷新后会在下次请求前重新上传。
 */
export type UploadTask =
  | { status: 'uploading' }
  | { status: 'staged'; parts: Blob[] }
  | { status: 'done'; serverId: string }
  | {
      status: 'error'
      error: TranslationMessage
      retryable: boolean
      requestId?: string
      httpStatus?: number
    }

type UploadState = { tasks: Record<string, UploadTask> }

export const useUploads = create<UploadState>(() => ({ tasks: {} }))

export const setUploadTask = (id: string, task: UploadTask | null) =>
  useUploads.setState((state) => ({
    tasks: task
      ? { ...state.tasks, [id]: task }
      : Object.fromEntries(Object.entries(state.tasks).filter(([key]) => key !== id)),
  }))

const pending = new Map<string, { promise: Promise<string | null>; controller: AbortController }>()

/** 普通文件返回 file_id，大文本就绪后返回 null，等发送时再分批处理 */
export const uploadAttachment = (
  apiKey: string,
  id: string,
  blob: Blob,
  name: string,
  image: boolean
): Promise<string | null> => {
  const current = pending.get(id)
  if (current) {
    return current.promise
  }
  const controller = new AbortController()
  setUploadTask(id, { status: 'uploading' })
  const promise = enqueueUpload(apiKey, blob, name, image, controller.signal)
    .then((result) => {
      if (pending.get(id)?.controller === controller) {
        if (typeof result === 'string') setUploadTask(id, { status: 'done', serverId: result })
        else setUploadTask(id, { status: 'staged', parts: result })
      }
      return typeof result === 'string' ? result : null
    })
    .catch((error: unknown) => {
      if (pending.get(id)?.controller === controller) {
        if (controller.signal.aborted) {
          setUploadTask(id, null)
        } else {
          setUploadTask(id, {
            status: 'error',
            error: describeUploadError(error),
            retryable: isRetryableApiError(error),
            ...(error instanceof ApiError && {
              requestId: error.requestId,
              httpStatus: error.status,
            }),
          })
          const notice = describeUploadQuota(error)
          if (notice) {
            for (const listener of noticeListeners) {
              listener(notice)
            }
          }
        }
      }
      throw error
    })
    .finally(() => {
      if (pending.get(id)?.controller === controller) {
        pending.delete(id)
      }
    })
  pending.set(id, { promise, controller })
  return promise
}

export const cancelUpload = (id: string) => {
  const current = pending.get(id)
  pending.delete(id)
  current?.controller.abort()
  setUploadTask(id, null)
}

/** 切换账号或退出登录时中止所有进行中与排队中的附件上传并清空任务表。 */
export const resetUploads = () => {
  const controllers = [...pending.values()].map(({ controller }) => controller)
  pending.clear()
  for (const controller of controllers) {
    controller.abort()
  }
  queue.length = 0
  resizedServerIds = new Set()
  persistResizedServerIds(resizedServerIds)
  useUploads.setState({ tasks: {} })
}

/** 各扩展名对应的图片 MIME：部分系统（如 Windows）给不出 file.type，按扩展名补齐 */
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  jfif: 'image/jpeg',
  pjpeg: 'image/jpeg',
  pjp: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  dib: 'image/bmp',
  ico: 'image/x-icon',
  cur: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
  avifs: 'image/avif',
  svg: 'image/svg+xml',
  svgz: 'image/svg+xml',
  xbm: 'image/x-xbitmap',
}

/** 允许按具体类型预览的安全 MIME；其余类型一律返回空串，由预览层按下载处理以隔离脚本执行 */
const VIEW_MIME_BY_EXT: Record<string, string> = {
  ...MIME_BY_EXT,
  pdf: 'application/pdf',
}

/** 取文件的 MIME：优先用浏览器给出的类型，缺失时按扩展名推断 */
export const resolveMimeType = (file: File) => file.type || MIME_BY_EXT[getFileExt(file.name)] || ''

/** 本地打开或缩略图展示使用的安全 MIME：仅图片与 PDF 返回对应类型，其余返回空串按下载处理 */
export const getFileViewType = (name: string) => VIEW_MIME_BY_EXT[getFileExt(name)] ?? ''

export const isImage = (mimeType: string) => mimeType.startsWith('image/')

const NON_PREVIEWABLE_BINARY_EXTS = new Set([
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
  'epub',
  'mobi',
  'azw',
  'azw3',
  'fb2',
  'zip',
  'tar',
  'gz',
  'rar',
  '7z',
])

const CODE_LANG_BY_EXT: Record<string, string> = {
  bash: 'bash',
  c: 'c',
  cc: 'cpp',
  cjs: 'javascript',
  conf: 'ini',
  cpp: 'cpp',
  cs: 'csharp',
  css: 'css',
  cts: 'typescript',
  cxx: 'cpp',
  dart: 'dart',
  diff: 'diff',
  dockerfile: 'docker',
  go: 'go',
  gql: 'graphql',
  graphql: 'graphql',
  h: 'c',
  hpp: 'cpp',
  htm: 'html',
  html: 'html',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsonc: 'json',
  jsx: 'jsx',
  kt: 'kotlin',
  kts: 'kotlin',
  less: 'less',
  lua: 'lua',
  md: 'markdown',
  mdx: 'markdown',
  mjs: 'javascript',
  mts: 'typescript',
  php: 'php',
  pl: 'perl',
  ps1: 'powershell',
  py: 'python',
  py3: 'python',
  r: 'r',
  rb: 'ruby',
  rs: 'rust',
  sass: 'sass',
  scala: 'scala',
  scss: 'scss',
  sh: 'bash',
  sql: 'sql',
  svg: 'xml',
  swift: 'swift',
  toml: 'toml',
  ts: 'typescript',
  tsx: 'tsx',
  vue: 'html',
  wxml: 'xml',
  wxss: 'css',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zsh: 'bash',
}

export const getPreviewLanguage = (name: string): string | undefined => {
  const ext = getFileExt(name)
  return ext ? CODE_LANG_BY_EXT[ext] : undefined
}

export const getPreviewKind = (name: string): 'pdf' | 'code' | 'text' | null => {
  const ext = getFileExt(name)
  if (ext === 'pdf') {
    return 'pdf'
  }
  if (!ext || isImage(MIME_BY_EXT[ext] ?? '') || NON_PREVIEWABLE_BINARY_EXTS.has(ext)) {
    return null
  }
  if (CODE_LANG_BY_EXT[ext]) {
    return 'code'
  }
  if (ACCEPTED_EXT_SET.has(ext)) {
    return 'text'
  }
  return null
}

/** 文件扩展名（大写），用于卡片元信息 */
export const getExtension = (name: string) => {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : ''
}

export const formatSize = (bytes: number) => {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}
