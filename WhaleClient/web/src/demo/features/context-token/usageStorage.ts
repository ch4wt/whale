import { loadAuth } from '../../../gate/api/auth.js'
import { accountStorageScope } from '../../../gate/session.js'
import type { UsageCalibrationRecord } from '../../utils/tokenCounter.js'

const STORAGE_PREFIX = 'chat-demo:context-usage:v2:'
const MAX_STORED_SESSIONS = 200

const memoryStore = new Map<string, Map<string, UsageCalibrationRecord>>()

const getScopeKey = (): string => {
  const scope = accountStorageScope(loadAuth())
  return `${STORAGE_PREFIX}${scope}`
}

const isCalibrationRecord = (value: unknown): value is UsageCalibrationRecord =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as UsageCalibrationRecord).totalTokens === 'number' &&
  Number.isFinite((value as UsageCalibrationRecord).totalTokens) &&
  (value as UsageCalibrationRecord).totalTokens > 0 &&
  typeof (value as UsageCalibrationRecord).signature === 'string' &&
  typeof (value as UsageCalibrationRecord).updatedAt === 'number'

const loadScopeMap = (scopeKey: string): Map<string, UsageCalibrationRecord> => {
  const cached = memoryStore.get(scopeKey)
  if (cached) {
    return cached
  }
  const map = new Map<string, UsageCalibrationRecord>()
  try {
    const raw = localStorage.getItem(scopeKey)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [sessionId, record] of Object.entries(parsed)) {
          if (sessionId && isCalibrationRecord(record)) {
            map.set(sessionId, record)
          }
        }
      }
    }
  } catch {
    // 存储不可用或数据损坏时降级为空缓存
  }
  memoryStore.set(scopeKey, map)
  return map
}

const persistScopeMap = (scopeKey: string, map: Map<string, UsageCalibrationRecord>): void => {
  try {
    if (map.size === 0) {
      localStorage.removeItem(scopeKey)
      return
    }
    const entries = [...map.entries()]
    if (entries.length > MAX_STORED_SESSIONS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      const trimmed = entries.slice(0, MAX_STORED_SESSIONS)
      map.clear()
      for (const [id, record] of trimmed) {
        map.set(id, record)
      }
    }
    localStorage.setItem(scopeKey, JSON.stringify(Object.fromEntries(map.entries())))
  } catch {
    // 忽略配额不足或隐私模式存储错误
  }
}

/** 读取指定会话持久化的 API usage 校准基准值 */
export const readSessionUsageCalibration = (sessionId: string): UsageCalibrationRecord | null => {
  if (!sessionId) {
    return null
  }
  const map = loadScopeMap(getScopeKey())
  return map.get(sessionId) ?? null
}

/** 持久化指定会话最新的 API usage 校准基准值 */
export const writeSessionUsageCalibration = (
  sessionId: string,
  record: UsageCalibrationRecord
): void => {
  if (!sessionId || !isCalibrationRecord(record)) {
    return
  }
  const scopeKey = getScopeKey()
  const map = loadScopeMap(scopeKey)
  const existing = map.get(sessionId)
  if (
    existing &&
    existing.totalTokens === record.totalTokens &&
    existing.signature === record.signature
  ) {
    return
  }
  map.set(sessionId, record)
  persistScopeMap(scopeKey, map)
}

/** 清空内存镜像（供单元测试重置环境使用） */
export const resetUsageCalibrationMemory = (): void => {
  memoryStore.clear()
}
