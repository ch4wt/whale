/**
 * 附件两级缓存：内存 Map + 浏览器 IndexedDB 持久化。
 * 同一浏览器刷新后可直接从 IndexedDB 恢复原件；跨设备或缓存被清时，由远端 serverId 兜底拉取。
 * 在 Node/无 IndexedDB 测试环境下自动退化为纯内存缓存。
 */
export type StoredFile = {
  id: string
  blob: Blob
}

const DB_NAME = 'whale-client-files'
const DB_VERSION = 1
const STORE_NAME = 'files'

const memoryFiles = new Map<string, { blob: Blob; summary?: File }>()
let dbPromise: Promise<IDBDatabase | null> | null = null

const openFilesDb = (): Promise<IDBDatabase | null> => {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null)
  }
  if (dbPromise) {
    return dbPromise
  }
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' })
        }
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      request.onerror = () => {
        dbPromise = null
        resolve(null)
      }
      request.onblocked = () => {
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })
  return dbPromise
}

const runIdbTransaction = async (
  mode: IDBTransactionMode,
  executor: (store: IDBObjectStore) => IDBRequest | void
): Promise<unknown> => {
  const db = await openFilesDb()
  if (!db) return undefined
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, mode)
      const store = tx.objectStore(STORE_NAME)
      const req = executor(store)
      let result: unknown
      if (req) {
        req.onsuccess = () => {
          result = req.result
        }
      }
      tx.oncomplete = () => resolve(result)
      tx.onerror = () => resolve(undefined)
      tx.onabort = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

export const saveFiles = async (files: StoredFile[]): Promise<void> => {
  if (files.length === 0) return
  for (const file of files) {
    memoryFiles.set(file.id, { blob: file.blob })
  }
  await runIdbTransaction('readwrite', (store) => {
    const now = Date.now()
    for (const file of files) {
      store.put({ id: file.id, blob: file.blob, updatedAt: now })
    }
  })
}

export const loadFile = async (id: string): Promise<Blob | undefined> => {
  const cached = memoryFiles.get(id)?.blob
  if (cached) return cached
  const record = (await runIdbTransaction('readonly', (store) => store.get(id))) as
    | { id: string; blob?: Blob }
    | undefined
  if (record?.blob instanceof Blob) {
    memoryFiles.set(id, { blob: record.blob })
    return record.blob
  }
  return undefined
}

/** 摘要失效时只补传摘要，不重新调用模型。下载和预览仍使用原件。 */
export const saveSummary = (id: string, summary: File): void => {
  const file = memoryFiles.get(id)
  if (file) file.summary = summary
}

export const loadSummary = (id: string): File | undefined => memoryFiles.get(id)?.summary

export const deleteMemoryFiles = (ids: Iterable<string>): void => {
  const idList = [...ids]
  if (idList.length === 0) return
  for (const id of idList) {
    memoryFiles.delete(id)
  }
  void runIdbTransaction('readwrite', (store) => {
    for (const id of idList) {
      store.delete(id)
    }
  })
}

export const clearMemoryFiles = (): void => {
  memoryFiles.clear()
  void runIdbTransaction('readwrite', (store) => {
    store.clear()
  })
}

export const getMemoryFileCount = (): number => memoryFiles.size

/** 云端同步或缓存失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[sync] ${action} failed`, error)
}
