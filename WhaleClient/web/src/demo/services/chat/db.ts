/**
 * 当前标签页内的轻量内存附件缓存：仅用于本标签页刚上传图片的缩略图预览与发送失败补传。
 * 不再使用 IndexedDB 持久化会话或附件；跨设备加载云端消息时由 MessageFile 降级展示文件卡片。
 */
export type StoredFile = {
  id: string
  blob: Blob
}

const memoryFiles = new Map<string, Blob>()

export const saveFiles = async (files: StoredFile[]): Promise<void> => {
  for (const file of files) {
    memoryFiles.set(file.id, file.blob)
  }
}

export const loadFile = async (id: string): Promise<Blob | undefined> => memoryFiles.get(id)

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
