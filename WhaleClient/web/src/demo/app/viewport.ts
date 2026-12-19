import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

/** 窄于 768px 按移动端布局 */
const MEDIA_QUERY = 'not all and (min-width: 768px)'
const query = globalThis.window?.matchMedia?.(MEDIA_QUERY)

const subscribe = (onChange: () => void) => {
  const mql = globalThis.window?.matchMedia?.(MEDIA_QUERY) ?? query
  mql?.addEventListener('change', onChange)
  return () => mql?.removeEventListener('change', onChange)
}

export const useIsMobile = () =>
  useSyncExternalStore(
    subscribe,
    () => (globalThis.window?.matchMedia?.(MEDIA_QUERY) ?? query)?.matches ?? false,
    () => false
  )

const preventPageScroll = (event: TouchEvent) => {
  if (event.touches.length !== 1) {
    return
  }
  for (
    let element = event.target instanceof Element ? event.target : null;
    element && element !== document.body;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element)
    const scrollsY =
      /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight
    const scrollsX =
      /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth
    if (scrollsY || scrollsX) {
      return
    }
  }
  event.preventDefault()
}

/** 阻止移动端整页滚动，保留内部可滚动区域的滚动和双指缩放。 */
export const usePreventPageScroll = (enabled: boolean) => {
  useEffect(() => {
    if (!enabled) {
      return
    }
    document.addEventListener('touchmove', preventPageScroll, { passive: false })
    return () => document.removeEventListener('touchmove', preventPageScroll)
  }, [enabled])
}

/** 移动端页面跟随视觉视口，键盘弹出后顶栏和输入框仍留在可见区域。 */
export const useMobileViewport = (enabled: boolean) => {
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) {
      return
    }
    const viewport = window.visualViewport
    const inputSelector = 'textarea, input:not([type="file"])'
    let animationFrame = 0
    const root = document.documentElement
    const reset = () => {
      frame.style.removeProperty('--app-viewport-height')
      frame.style.removeProperty('--app-viewport-top')
      root.style.removeProperty('--app-viewport-height')
      root.style.removeProperty('--app-viewport-top')
    }
    const update = () => {
      // 双指缩放由浏览器处理，保持当前布局尺寸。
      if (viewport && viewport.scale !== 1) {
        return
      }
      // 失焦后直接恢复 CSS 的全高布局，不等 Safari 收键盘后的 resize。
      if (!document.activeElement?.matches(inputSelector)) {
        reset()
        return
      }
      const viewportHeight = `${viewport?.height ?? window.innerHeight}px`
      const viewportTop = `${viewport?.offsetTop ?? 0}px`
      frame.style.setProperty('--app-viewport-height', viewportHeight)
      frame.style.setProperty('--app-viewport-top', viewportTop)
      root.style.setProperty('--app-viewport-height', viewportHeight)
      root.style.setProperty('--app-viewport-top', viewportTop)
    }
    const scheduleFrame = () => {
      cancelAnimationFrame(animationFrame)
      animationFrame = requestAnimationFrame(update)
    }
    const schedule = () => {
      // 先同步跟上键盘动画，下一帧再校准 Safari 延迟更新的视口读数。
      update()
      scheduleFrame()
    }
    const onFocusIn = () => {
      if (document.activeElement?.matches(inputSelector)) {
        schedule()
      }
    }

    update()
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    document.addEventListener('focusin', onFocusIn)
    // 等点击和焦点切换完成，避免按钮移动、或切换输入框时短暂恢复全高。
    document.addEventListener('focusout', scheduleFrame)
    return () => {
      cancelAnimationFrame(animationFrame)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', scheduleFrame)
      reset()
    }
  }, [enabled])

  return frameRef
}

const IOS_KEYBOARD_HEIGHT_THRESHOLD = 120

export interface IOSViewportState {
  isIOS: boolean
  isKeyboardOpen: boolean
  viewportHeight: number | null
}

const DEFAULT_IOS_VIEWPORT_STATE: IOSViewportState = {
  isIOS: false,
  isKeyboardOpen: false,
  viewportHeight: null,
}

export const detectIOSDevice = (): boolean => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false
  }
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    return true
  }
  return navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1
}

/** 仅在 iOS 触摸设备上监听 visualViewport，精准判断软键盘弹出并锁定页面顶部不溢出。 */
export const useIOSViewport = (): IOSViewportState => {
  const [state, setState] = useState<IOSViewportState>(() => {
    const isIOS = detectIOSDevice()
    if (!isIOS || typeof window === 'undefined' || !window.visualViewport) {
      return DEFAULT_IOS_VIEWPORT_STATE
    }
    const vv = window.visualViewport
    return {
      isIOS: true,
      isKeyboardOpen: window.innerHeight - vv.height > IOS_KEYBOARD_HEIGHT_THRESHOLD,
      viewportHeight: vv.height,
    }
  })

  useEffect(() => {
    const isIOS = detectIOSDevice()
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!isIOS || !vv) {
      return
    }

    const updateViewport = () => {
      const nextHeight = vv.height
      const isKeyboardOpen = window.innerHeight - nextHeight > IOS_KEYBOARD_HEIGHT_THRESHOLD

      if (isKeyboardOpen && vv.offsetTop > 0) {
        window.scrollTo(0, 0)
      }

      setState((prev) => {
        if (
          prev.isIOS &&
          prev.isKeyboardOpen === isKeyboardOpen &&
          prev.viewportHeight === nextHeight
        ) {
          return prev
        }
        return {
          isIOS: true,
          isKeyboardOpen,
          viewportHeight: nextHeight,
        }
      })
    }

    updateViewport()
    vv.addEventListener('resize', updateViewport)
    vv.addEventListener('scroll', updateViewport)

    return () => {
      vv.removeEventListener('resize', updateViewport)
      vv.removeEventListener('scroll', updateViewport)
    }
  }, [])

  return state
}
