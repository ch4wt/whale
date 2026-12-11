import type { Message } from '../../services/chat/types.js'

/** 对话超过 1 条（至少 2 条用户提问）时才展示右侧快捷目录 */
export const MIN_OUTLINE_ITEMS = 2

/** 视口顶部往下作为“当前正在阅读哪一轮”的锚点参考偏移（px） */
export const OUTLINE_ANCHOR_MAX_OFFSET = 140
export const OUTLINE_ANCHOR_RATIO = 0.25

export type OutlineItem = {
  id: string
  title: string
  index: number
}

export type OutlineElementMetric = {
  id: string
  top: number
}

/** 折叠单行空白与换行，作为目录指向标题 */
export const normalizeOutlineTitle = (
  content: string,
  fileNames: readonly string[] = [],
  emptyFallback = ''
): string => {
  const normalized = content.replace(/\s+/g, ' ').trim()
  if (normalized) {
    return normalized
  }
  const filesLabel = fileNames
    .map((name) => name.trim())
    .filter(Boolean)
    .join(', ')
  return filesLabel || emptyFallback
}

/** 从当前可见消息流中提取所有用户提问作为目录条目 */
export const extractOutlineItems = (
  messages: readonly Message[],
  emptyFallback = ''
): OutlineItem[] => {
  const items: OutlineItem[] = []
  for (const message of messages) {
    if (message.role !== 'user') {
      continue
    }
    const fileNames = message.files.map((file) => file.name)
    items.push({
      id: message.id,
      title: normalizeOutlineTitle(message.content, fileNames, emptyFallback),
      index: items.length,
    })
  }
  return items
}

/** 仅在电脑 Web 端且提问超过 1 条时显示右侧快捷目录 */
export const shouldShowOutline = (items: readonly OutlineItem[], isMobile: boolean): boolean =>
  !isMobile && items.length >= MIN_OUTLINE_ITEMS

/** 计算视口内用于判断当前激活对话的基准纵坐标 */
export const getOutlineAnchorTop = (containerTop: number, containerHeight: number): number =>
  containerTop + Math.min(OUTLINE_ANCHOR_MAX_OFFSET, containerHeight * OUTLINE_ANCHOR_RATIO)

/**
 * 根据滚动位置与各用户消息相对位置解析当前激活目录项：
 * - 滚动到底部时激活最后一条提问；
 * - 否则取最后一个顶部不超过阅读锚点的提问（表示当前正在阅读该提问或其下方回答）。
 */
export const resolveActiveOutlineId = ({
  items,
  metrics,
  anchorTop,
  nearBottom,
}: {
  items: readonly OutlineItem[]
  metrics: readonly OutlineElementMetric[]
  anchorTop: number
  nearBottom: boolean
}): string | null => {
  if (items.length === 0) {
    return null
  }
  if (nearBottom) {
    return items[items.length - 1].id
  }

  let activeId: string | null = null
  for (const metric of metrics) {
    if (metric.top <= anchorTop) {
      activeId = metric.id
    } else {
      break
    }
  }
  return activeId ?? metrics[0]?.id ?? items[0].id
}
