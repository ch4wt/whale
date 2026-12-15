export type VersionInfo = {
  /** 完整版本标签（带 v 前缀，如 v0.1.2） */
  tag: string
  /** 不带 v 前缀的语义化版本号（如 0.1.2） */
  version: string
  major: number
  minor: number
  patch: number
  prerelease: string | null
}

const FALLBACK_VERSION = 'v0.1.2'

const normalizeVersionTag = (raw: string | undefined): string => {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return FALLBACK_VERSION
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`
}

const parseVersion = (tag: string): VersionInfo => {
  const raw = tag.startsWith('v') ? tag.slice(1) : tag
  const match = raw.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  if (!match) {
    return {
      tag,
      version: raw,
      major: 0,
      minor: 1,
      patch: 2,
      prerelease: null,
    }
  }
  return {
    tag,
    version: raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  }
}

export const APP_VERSION = normalizeVersionTag(
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : FALLBACK_VERSION
)

export const APP_VERSION_INFO: VersionInfo = parseVersion(APP_VERSION)
