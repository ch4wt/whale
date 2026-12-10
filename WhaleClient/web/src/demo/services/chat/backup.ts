import { formatDate } from '../../utils/format.js'
import type { ImportProgressCallback } from './history/importArchive.js'
import { clearAllSessions, importCloudSessions, loadCloudSession, useChatStore } from './store.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'

// 导入、导出与全部删除串行处理，避免读取归档时数据被清空或两个操作交错。
let backupQueue: Promise<unknown> = Promise.resolve()

const enqueueBackup = <T>(run: () => Promise<T>): Promise<T> => {
  const task = backupQueue.then(run)
  backupQueue = task.catch(() => {})
  return task
}

const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`

/** 将当前账号的云端会话导出为 ZIP 备份（未打开的会话按需从云端拉取）。 */
export const exportHistory = (): Promise<{ name: string; blob: Blob }> =>
  enqueueBackup(async () => {
    const { sessions, sessionCache } = useChatStore.getState()
    async function* readSessions(): AsyncGenerator<Session> {
      for (const summary of sessions) {
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await loadCloudSession(summary.id)
        yield { ...session, ...summary }
      }
    }
    const { exportArchive } = await import('./history/exportArchive.js')
    const now = new Date()
    const blob = await exportArchive(readSessions())
    return { name: backupFileName(now), blob }
  })

/**
 * 确认覆盖后调用：先校验 ZIP 格式与版本，完整解析后分批写入云端数据库，
 * 全部成功后再原子替换旧云端会话；中途失败自动回滚已上传的新会话，保留原有数据。
 */
export const importHistory = (file: File, onProgress?: ImportProgressCallback): Promise<number> =>
  enqueueBackup(async () => {
    const { checkArchiveFormat, parseArchive } = await import('./history/importArchive.js')
    await checkArchiveFormat(file)
    const { sessions, files } = await parseArchive(file, onProgress)
    return importCloudSessions(sessions, files, onProgress)
  })

/** 确认删除后调用：删除当前账号全部云端会话并清空内存态与草稿，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    await clearAllSessions()
  })
