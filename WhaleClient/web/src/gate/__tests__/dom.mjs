import { JSDOM } from 'jsdom'
import { stubBrowserGlobals } from './browser-globals.mjs'
export function installDOM() {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'https://chat.example',
    pretendToBeVisual: true,
  })
  const restore = stubBrowserGlobals({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  return () => {
    restore()
    dom.window.close()
  }
}
