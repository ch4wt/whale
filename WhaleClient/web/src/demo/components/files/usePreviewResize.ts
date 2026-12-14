import { useEffect, useRef, useState, type CSSProperties, type MouseEvent } from 'react'

const clampWidth = (value: number, parentWidth: number): number => {
  const available = Math.max(0, Math.round(parentWidth - 384))
  if (available <= 384) return available
  return Math.round(Math.max(384, Math.min(value, available)))
}

/** 预览侧栏的拖宽/双击重置；宽度只在本次打开期间保留。 */
export const usePreviewResize = () => {
  const panelRef = useRef<HTMLElement>(null)
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const [width, setWidth] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    if (!dragging) return undefined
    const onMove = (event: globalThis.MouseEvent) => {
      const drag = dragRef.current
      const panel = panelRef.current
      const parent = panel?.parentElement
      if (!drag || !parent) return
      const parentWidth = parent.getBoundingClientRect().width || window.innerWidth
      setWidth(clampWidth(drag.startWidth + (drag.startX - event.clientX), parentWidth))
    }
    const onUp = () => {
      dragRef.current = null
      setDragging(false)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    return () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [dragging])

  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    const panel = panelRef.current
    if (!panel) return
    dragRef.current = {
      startX: event.clientX,
      startWidth: panel.getBoundingClientRect().width,
    }
    setDragging(true)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }

  const style: CSSProperties | undefined =
    width === null
      ? undefined
      : { width: `${width}px`, maxWidth: `${width}px`, flexBasis: `${width}px` }

  return {
    panelRef,
    handleProps: {
      onMouseDown: handleMouseDown,
      onDoubleClick: () => setWidth(null),
    },
    style,
    dragging,
  }
}
