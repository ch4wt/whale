import type { AssistantMessage, UserMessage } from '../../services/chat/types.js'

/** 一组对话：一次完整的「用户提问 + 对应的 AI 回复」，或孤立的单条消息 */
export type ConversationTurn = {
  id: string
  index: number
  user?: UserMessage
  assistant?: AssistantMessage
}

export type ExportAttachment = {
  id: string
  name: string
  size: number
  isImage: boolean
  mimeType: string
  /** 内联后的 Data URL（仅图片且本地/可抓取原件存在时有值） */
  dataUrl?: string
  width?: number
  height?: number
}

export type ExportSource = {
  index: number
  title: string
  url: string
  siteName: string
}

export type ExportUserPart = {
  text: string
  attachments: ExportAttachment[]
  createdAt: number
}

export type ExportAssistantPart = {
  thinkingText: string
  thinkingDurationSeconds: number | null
  answerMarkdown: string
  answerText: string
  sources: ExportSource[]
  createdAt: number
  model: string | null
}

/** 各导出器与只读分享预览共用的标准化对话组数据 */
export type ExportTurnData = {
  id: string
  index: number
  createdAt: number
  user?: ExportUserPart
  assistant?: ExportAssistantPart
}

export type ResolvedMediaEntry = {
  dataUrl: string
  width: number
  height: number
}

export type ExportBundle = {
  title: string
  exportedAt: number
  brandName: string
  brandAvatarDataUrl?: string
  userAvatarDataUrl?: string
  turns: ExportTurnData[]
  /** Markdown 中引用的外部图片 URL -> 内联 Data URL 与尺寸映射 */
  imageMap: ReadonlyMap<string, ResolvedMediaEntry>
}

export type ShareExportAction = 'word' | 'markdown' | 'image' | 'link' | 'html'

export type ShareSnapshotAttachment = {
  name: string
  size: number
  isImage: boolean
  dataUrl?: string
}

export type ShareSnapshotTurn = {
  u?: {
    t: string
    f?: ShareSnapshotAttachment[]
    ts?: number
  }
  a?: {
    r?: string
    rs?: number | null
    m: string
    s?: { i: number; t: string; u: string; n: string }[]
    ts?: number
  }
}

/** 序列化进 URL Hash 的精简快照结构 */
export type ShareSnapshot = {
  v: 1
  title: string
  exportedAt: number
  brandName: string
  turns: ShareSnapshotTurn[]
}
