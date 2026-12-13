/**
 * 当前标签页内的轻量内存附件缓存：仅用于本标签页刚上传图片的缩略图预览与发送失败补传。
 * 不再使用 IndexedDB 持久化会话或附件；跨设备加载云端消息时由 MessageFile 降级展示文件卡片。
 */
export type StoredFile = {
  id: string
  blob: Blob
}

const memoryFiles = new Map<string, { blob: Blob; summary?: File }>()

export const saveFiles = async (files: StoredFile[]): Promise<void> => {
  for (const file of files) {
    memoryFiles.set(file.id, { blob: file.blob })
  }
}

export const loadFile = async (id: string): Promise<Blob | undefined> => memoryFiles.get(id)?.blob

/** 摘要失效时只补传摘要，不重新调用模型。下载和预览仍使用原件。 */
export const saveSummary = (id: string, summary: File): void => {
  const file = memoryFiles.get(id)
  if (file) file.summary = summary
}

export const loadSummary = (id: string): File | undefined => memoryFiles.get(id)?.summary

export const deleteMemoryFiles = (ids: Iterable<string>): void => {
  for (const id of ids) {
    memoryFiles.delete(id)
  }
}

export const clearMemoryFiles = (): void => {
  memoryFiles.clear()
}

export const getMemoryFileCount = (): number => memoryFiles.size

/** 云端同步或缓存失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[sync] ${action} failed`, error)
}
