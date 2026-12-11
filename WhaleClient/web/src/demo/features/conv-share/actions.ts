import { brand } from '../../app/brand.js'
import { readAvatar } from '../../../gate/api/auth.js'
import { showToast } from '../../components/base/toastState.js'
import { copyText } from '../../utils/clipboard.js'
import { createDocxBlob } from './docx.js'
import { buildExportFilename, triggerBlobDownload } from './filename.js'
import { createStandaloneHtmlBlob } from './htmlExport.js'
import { exportTurnsToLongImageBlob } from './longImage.js'
import { createMarkdownBlob } from './markdown.js'
import { fetchImageAsDataUrl, resolveTurnsMedia } from './media.js'
import { createHashShareLink, type CreateShareLinkResult } from './shareLink.js'
import {
  finishShareExport,
  startShareExport,
  updateShareExportProgress,
} from './state.js'
import { extractTurnData } from './turns.js'
import type { ConversationTurn, ExportBundle } from './types.js'

const isAbortError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'AbortError'

const currentTheme = (): 'light' | 'dark' =>
  typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
    ? 'dark'
    : 'light'

/**
 * 组装导出数据包，并在需要时自动将本地/外部图片转为内联 Data URL，避免裂图。
 */
export const buildExportBundle = async (
  title: string,
  turns: readonly ConversationTurn[],
  options: { inlineMedia: boolean; signal?: AbortSignal }
): Promise<ExportBundle> => {
  const rawTurns = turns.map(extractTurnData)
  const exportedAt = Date.now()

  if (!options.inlineMedia) {
    return {
      title,
      exportedAt,
      brandName: brand.name || 'Whale Chat',
      turns: rawTurns,
      imageMap: new Map(),
    }
  }

  const [{ turns: resolvedTurns, imageMap }, brandAvatarDataUrl, userAvatarDataUrl] =
    await Promise.all([
      resolveTurnsMedia(rawTurns, options.signal),
      brand.avatar ? fetchImageAsDataUrl(brand.avatar, options.signal) : Promise.resolve(null),
      (() => {
        const avatar = readAvatar()
        return avatar ? fetchImageAsDataUrl(avatar, options.signal) : Promise.resolve(null)
      })(),
    ])

  return {
    title,
    exportedAt,
    brandName: brand.name || 'Whale Chat',
    brandAvatarDataUrl: brandAvatarDataUrl ?? undefined,
    userAvatarDataUrl: userAvatarDataUrl ?? undefined,
    turns: resolvedTurns,
    imageMap,
  }
}

export const runExportMarkdown = async (
  title: string,
  selectedTurns: readonly ConversationTurn[]
): Promise<void> => {
  if (selectedTurns.length === 0) return
  const controller = startShareExport('markdown')
  if (!controller) return
  try {
    const bundle = await buildExportBundle(title, selectedTurns, {
      inlineMedia: false,
      signal: controller.signal,
    })
    const blob = createMarkdownBlob(bundle)
    triggerBlobDownload(blob, buildExportFilename(title, 'md'))
    showToast({ key: 'shareExportMarkdownSuccess' })
  } catch (error) {
    if (!isAbortError(error)) {
      showToast({ key: 'shareExportFailed', type: 'error' })
    }
  } finally {
    finishShareExport(controller)
  }
}

export const runExportWord = async (
  title: string,
  selectedTurns: readonly ConversationTurn[]
): Promise<void> => {
  if (selectedTurns.length === 0) return
  const controller = startShareExport('word')
  if (!controller) return
  try {
    updateShareExportProgress(25)
    const bundle = await buildExportBundle(title, selectedTurns, {
      inlineMedia: true,
      signal: controller.signal,
    })
    updateShareExportProgress(75)
    const blob = createDocxBlob(bundle)
    triggerBlobDownload(blob, buildExportFilename(title, 'docx'))
    updateShareExportProgress(100)
    showToast({ key: 'shareExportWordSuccess' })
  } catch (error) {
    if (!isAbortError(error)) {
      showToast({ key: 'shareExportFailed', type: 'error' })
    }
  } finally {
    finishShareExport(controller)
  }
}

export const runExportLongImage = async (
  title: string,
  selectedTurns: readonly ConversationTurn[]
): Promise<void> => {
  if (selectedTurns.length === 0) return
  const controller = startShareExport('image')
  if (!controller) return
  try {
    updateShareExportProgress(5)
    const bundle = await buildExportBundle(title, selectedTurns, {
      inlineMedia: true,
      signal: controller.signal,
    })
    const blob = await exportTurnsToLongImageBlob(bundle, {
      theme: currentTheme(),
      signal: controller.signal,
      onProgress: (percent) => {
        updateShareExportProgress(10 + Math.round(percent * 0.9))
      },
    })
    triggerBlobDownload(blob, buildExportFilename(title, 'png'))
    showToast({ key: 'shareExportImageSuccess' })
  } catch (error) {
    if (isAbortError(error)) {
      showToast({ key: 'shareExportCancelled' })
    } else {
      showToast({ key: 'shareExportFailed', type: 'error' })
    }
  } finally {
    finishShareExport(controller)
  }
}

export const runExportStandaloneHtml = async (
  title: string,
  selectedTurns: readonly ConversationTurn[],
  preparedBundle?: ExportBundle
): Promise<void> => {
  if (selectedTurns.length === 0 && !preparedBundle) return
  const controller = startShareExport('html')
  if (!controller) return
  try {
    const bundle =
      preparedBundle ??
      (await buildExportBundle(title, selectedTurns, {
        inlineMedia: true,
        signal: controller.signal,
      }))
    const blob = createStandaloneHtmlBlob(bundle, currentTheme())
    triggerBlobDownload(blob, buildExportFilename(title, 'html'))
    showToast({ key: 'shareExportHtmlSuccess' })
  } catch (error) {
    if (!isAbortError(error)) {
      showToast({ key: 'shareExportFailed', type: 'error' })
    }
  } finally {
    finishShareExport(controller)
  }
}

export type ShareLinkFlowOutcome = {
  result: CreateShareLinkResult
  bundle: ExportBundle
  copied: boolean
}

export const runCreateShareLink = async (
  title: string,
  selectedTurns: readonly ConversationTurn[]
): Promise<ShareLinkFlowOutcome | null> => {
  if (selectedTurns.length === 0) return null
  const controller = startShareExport('link')
  if (!controller) return null
  try {
    const bundle = await buildExportBundle(title, selectedTurns, {
      inlineMedia: true,
      signal: controller.signal,
    })
    const result = createHashShareLink(bundle)
    let copied = false
    if (result.kind === 'url') {
      copied = await copyText(result.url)
      if (copied) {
        showToast({ key: 'shareLinkCopied' })
      }
    }
    return { result, bundle, copied }
  } catch (error) {
    if (!isAbortError(error)) {
      showToast({ key: 'shareExportFailed', type: 'error' })
    }
    return null
  } finally {
    finishShareExport(controller)
  }
}
