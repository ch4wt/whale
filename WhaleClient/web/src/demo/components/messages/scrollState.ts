/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
export const STICKY_THRESHOLD = 40

export type ScrollMetrics = {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

export const isNearBottom = (metrics: ScrollMetrics, threshold = STICKY_THRESHOLD): boolean =>
  metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold

export const resolveScrollTransition = ({
  sticky,
  prevScrollTop,
  scrollHeight,
  scrollTop,
  clientHeight,
}: ScrollMetrics & {
  sticky: boolean
  prevScrollTop: number
}): {
  sticky: boolean
  showScrollToBottom: boolean
  scrollTop: number
} => {
  const nearBottom = isNearBottom({ scrollHeight, scrollTop, clientHeight })
  let nextSticky = sticky

  // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
  if (nearBottom) {
    nextSticky = true
  } else if (scrollTop < prevScrollTop) {
    nextSticky = false
  }

  return {
    sticky: nextSticky,
    showScrollToBottom: !nextSticky && !nearBottom,
    scrollTop,
  }
}
