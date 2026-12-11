import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate'
import type {
  ExportBundle,
  ExportTurnData,
  ShareSnapshot,
  ShareSnapshotTurn,
} from './types.js'

export const SHARE_HASH_PREFIX = '#share-data='
/** 兼顾各主流浏览器、剪贴板及微信/飞书内置浏览器的安全 URL Hash 上限 */
export const MAX_SHARE_HASH_LENGTH = 16_000
/** 尝试内联进 URL Hash 的单张附件图最大体积（超过则自动略去二进制，改由离线 HTML 完整承载） */
const MAX_HASH_INLINE_IMAGE_CHARS = 8_000

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const fromBase64Url = (encoded: string): Uint8Array => {
  const padded = encoded
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(encoded.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const buildSnapshot = (
  bundle: ExportBundle,
  includeImages: boolean
): ShareSnapshot => ({
  v: 1,
  title: bundle.title.trim() || '新对话',
  exportedAt: bundle.exportedAt,
  brandName: bundle.brandName || 'Whale Chat',
  turns: bundle.turns.map((turn): ShareSnapshotTurn => {
    const out: ShareSnapshotTurn = {}
    if (turn.user) {
      out.u = {
        t: turn.user.text,
        ts: turn.user.createdAt,
        ...(turn.user.attachments.length > 0
          ? {
              f: turn.user.attachments.map((att) => ({
                name: att.name,
                size: att.size,
                isImage: att.isImage,
                ...(includeImages &&
                att.dataUrl &&
                att.dataUrl.length <= MAX_HASH_INLINE_IMAGE_CHARS
                  ? { dataUrl: att.dataUrl }
                  : {}),
              })),
            }
          : {}),
      }
    }
    if (turn.assistant) {
      out.a = {
        m: turn.assistant.answerMarkdown,
        ts: turn.assistant.createdAt,
        ...(turn.assistant.thinkingText
          ? {
              r: turn.assistant.thinkingText,
              rs: turn.assistant.thinkingDurationSeconds,
            }
          : {}),
        ...(turn.assistant.sources.length > 0
          ? {
              s: turn.assistant.sources.map((src) => ({
                i: src.index,
                t: src.title,
                u: src.url,
                n: src.siteName,
              })),
            }
          : {}),
      }
    }
    return out
  }),
})

export const encodeShareSnapshot = (snapshot: ShareSnapshot): string => {
  const jsonBytes = strToU8(JSON.stringify(snapshot))
  const compressed = deflateSync(jsonBytes, { level: 9 })
  return toBase64Url(compressed)
}

export const decodeShareSnapshot = (encoded: string): ShareSnapshot | null => {
  if (!encoded || encoded.length > 200_000) {
    return null
  }
  try {
    const bytes = fromBase64Url(encoded)
    const raw = inflateSync(bytes)
    const parsed = JSON.parse(strFromU8(raw)) as Partial<ShareSnapshot>
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.title !== 'string' ||
      !Array.isArray(parsed.turns)
    ) {
      return null
    }
    return {
      v: 1,
      title: parsed.title,
      exportedAt: typeof parsed.exportedAt === 'number' ? parsed.exportedAt : Date.now(),
      brandName: typeof parsed.brandName === 'string' ? parsed.brandName : 'Whale Chat',
      turns: parsed.turns,
    }
  } catch {
    return null
  }
}

export const isShareHashRoute = (hash: string): boolean =>
  hash.startsWith(SHARE_HASH_PREFIX)

export const parseShareHash = (hash: string): ShareSnapshot | null => {
  if (!isShareHashRoute(hash)) {
    return null
  }
  return decodeShareSnapshot(hash.slice(SHARE_HASH_PREFIX.length))
}

export const snapshotToExportBundle = (snapshot: ShareSnapshot): ExportBundle => {
  const turns: ExportTurnData[] = snapshot.turns.map((turn, index) => ({
    id: `shared-turn-${index}`,
    index,
    createdAt: turn.u?.ts ?? turn.a?.ts ?? snapshot.exportedAt,
    ...(turn.u
      ? {
          user: {
            text: turn.u.t,
            createdAt: turn.u.ts ?? snapshot.exportedAt,
            attachments: (turn.u.f ?? []).map((att, attIdx) => ({
              id: `shared-att-${index}-${attIdx}`,
              name: att.name,
              size: att.size,
              isImage: att.isImage,
              mimeType: att.isImage ? 'image/png' : '',
              dataUrl: att.dataUrl,
            })),
          },
        }
      : {}),
    ...(turn.a
      ? {
          assistant: {
            thinkingText: turn.a.r ?? '',
            thinkingDurationSeconds: turn.a.rs ?? null,
            answerMarkdown: turn.a.m,
            answerText: turn.a.m,
            sources: (turn.a.s ?? []).map((src) => ({
              index: src.i,
              title: src.t,
              url: src.u,
              siteName: src.n,
            })),
            createdAt: turn.a.ts ?? snapshot.exportedAt,
            model: null,
          },
        }
      : {}),
  }))

  return {
    title: snapshot.title,
    exportedAt: snapshot.exportedAt,
    brandName: snapshot.brandName,
    turns,
    imageMap: new Map(),
  }
}

export type CreateShareLinkResult =
  | {
      kind: 'url'
      url: string
      encodedLength: number
      strippedImages: boolean
    }
  | {
      kind: 'too-large'
      encodedLength: number
    }

/**
 * 构建纯前端压缩分享链接：
 * 1. 先尝试完整压缩编码为 URL Hash 链接；
 * 2. 若超长则自动剔除附件二进制重试（保留附件名与全文）；
 * 3. 若纯文本仍超出安全 URL 长度，返回 too-large 交由弹窗引导下载离线自包含 HTML。
 */
export const createHashShareLink = (
  bundle: ExportBundle,
  baseUrl?: string
): CreateShareLinkResult => {
  const resolvedBase =
    baseUrl ??
    (typeof location !== 'undefined'
      ? `${location.origin}${location.pathname}`
      : 'https://chat.local/')

  const hasAnyInlineImage = bundle.turns.some((turn) =>
    turn.user?.attachments.some((att) => Boolean(att.dataUrl))
  )

  const withImagesEncoded = encodeShareSnapshot(buildSnapshot(bundle, true))
  if (withImagesEncoded.length <= MAX_SHARE_HASH_LENGTH) {
    return {
      kind: 'url',
      url: `${resolvedBase}${SHARE_HASH_PREFIX}${withImagesEncoded}`,
      encodedLength: withImagesEncoded.length,
      strippedImages:
        hasAnyInlineImage &&
        bundle.turns.some((turn) =>
          turn.user?.attachments.some(
            (att) => Boolean(att.dataUrl) && (att.dataUrl?.length ?? 0) > MAX_HASH_INLINE_IMAGE_CHARS
          )
        ),
    }
  }

  if (hasAnyInlineImage) {
    const textOnlyEncoded = encodeShareSnapshot(buildSnapshot(bundle, false))
    if (textOnlyEncoded.length <= MAX_SHARE_HASH_LENGTH) {
      return {
        kind: 'url',
        url: `${resolvedBase}${SHARE_HASH_PREFIX}${textOnlyEncoded}`,
        encodedLength: textOnlyEncoded.length,
        strippedImages: true,
      }
    }
    return { kind: 'too-large', encodedLength: textOnlyEncoded.length }
  }

  return { kind: 'too-large', encodedLength: withImagesEncoded.length }
}
