import { create } from 'zustand'
import type { ShareExportAction } from './types.js'

type ConvShareState = {
  /** 是否处于对话分享多选模式 */
  active: boolean
  /** 当前进入分享模式的会话 ID */
  sessionId: string | null
  /** 已选中的对话组 ID 集合 */
  selectedTurnIds: ReadonlySet<string>
  /** 当前正在执行的导出任务 */
  busyAction: ShareExportAction | null
  /** 当前导出任务进度（0~100） */
  progress: number
  /** 用于取消耗时导出（例如超长图分片光栅化） */
  abortController: AbortController | null
}

const initialState = (): ConvShareState => ({
  active: false,
  sessionId: null,
  selectedTurnIds: new Set(),
  busyAction: null,
  progress: 0,
  abortController: null,
})

export const useConvShareStore = create<ConvShareState>(initialState)

/** 进入分享模式：默认全选当前会话所有对话组 */
export const enterShareMode = (sessionId: string, allTurnIds: readonly string[]): void => {
  const current = useConvShareStore.getState()
  if (current.abortController) {
    current.abortController.abort()
  }
  useConvShareStore.setState({
    active: true,
    sessionId,
    selectedTurnIds: new Set(allTurnIds),
    busyAction: null,
    progress: 0,
    abortController: null,
  })
}

/** 退出分享模式：中止进行中的导出、清理选中态 */
export const exitShareMode = (): void => {
  const current = useConvShareStore.getState()
  if (current.abortController) {
    current.abortController.abort()
  }
  useConvShareStore.setState(initialState())
}

/** 会话切换或消息分支变化时同步分享状态 */
export const syncShareSession = (sessionId: string, validTurnIds: readonly string[]): void => {
  const current = useConvShareStore.getState()
  if (!current.active) {
    return
  }
  if (current.sessionId !== sessionId) {
    exitShareMode()
    return
  }
  const validSet = new Set(validTurnIds)
  let changed = false
  const next = new Set<string>()
  for (const id of current.selectedTurnIds) {
    if (validSet.has(id)) {
      next.add(id)
    } else {
      changed = true
    }
  }
  if (changed) {
    useConvShareStore.setState({ selectedTurnIds: next })
  }
}

export const toggleShareTurn = (turnId: string): void => {
  const current = useConvShareStore.getState()
  if (!current.active || current.busyAction) {
    return
  }
  const next = new Set(current.selectedTurnIds)
  if (next.has(turnId)) {
    next.delete(turnId)
  } else {
    next.add(turnId)
  }
  useConvShareStore.setState({ selectedTurnIds: next })
}

export const toggleShareSelectAll = (allTurnIds: readonly string[]): void => {
  const current = useConvShareStore.getState()
  if (!current.active || current.busyAction) {
    return
  }
  const allSelected =
    allTurnIds.length > 0 && allTurnIds.every((id) => current.selectedTurnIds.has(id))
  useConvShareStore.setState({
    selectedTurnIds: allSelected ? new Set() : new Set(allTurnIds),
  })
}

export const startShareExport = (action: ShareExportAction): AbortController | null => {
  const current = useConvShareStore.getState()
  if (current.busyAction) {
    return null
  }
  const controller = new AbortController()
  useConvShareStore.setState({
    busyAction: action,
    progress: 0,
    abortController: controller,
  })
  return controller
}

export const updateShareExportProgress = (percent: number): void => {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)))
  useConvShareStore.setState((state) =>
    state.busyAction ? { progress: clamped } : state
  )
}

export const finishShareExport = (controller: AbortController): void => {
  useConvShareStore.setState((state) =>
    state.abortController === controller
      ? { busyAction: null, progress: 0, abortController: null }
      : state
  )
}

export const cancelShareExport = (): void => {
  const current = useConvShareStore.getState()
  if (current.abortController) {
    current.abortController.abort()
  }
  useConvShareStore.setState({
    busyAction: null,
    progress: 0,
    abortController: null,
  })
}
