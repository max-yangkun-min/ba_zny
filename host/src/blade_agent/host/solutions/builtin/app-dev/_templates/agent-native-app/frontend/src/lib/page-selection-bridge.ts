const BRIDGE_FLAG = '__blade_page_selection_bridge_installed__'

declare global {
  interface Window {
    __blade_page_selection_bridge_installed__?: boolean
  }
}

type ScreenshotResult = { dataUrl?: string; reason?: string }

function postToHost(action: string, payload?: Record<string, unknown>) {
  if (window.parent === window) return
  window.parent.postMessage(
    {
      __bladeBridge: true,
      direction: 'agent-to-host',
      action,
      payload,
    },
    '*',
  )
}

function textOf(element: Element): string {
  return String((element as HTMLElement).innerText || element.textContent || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1000)
}

function attrMap(element: Element): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const attr of Array.from(element.attributes)) {
    attrs[attr.name] = String(attr.value || '').slice(0, 500)
  }
  return attrs
}

function roleOf(element: Element): string | undefined {
  const explicit = element.getAttribute('role')
  if (explicit) return explicit
  const tag = element.tagName.toLowerCase()
  if (tag === 'button') return 'button'
  if (tag === 'a') return 'link'
  if (tag === 'input' || tag === 'textarea') return 'textbox'
  if (tag === 'table') return 'table'
  if (tag === 'img') return 'img'
  if (/^h[1-6]$/.test(tag)) return 'heading'
  return undefined
}

function accessibleNameOf(element: Element): string | undefined {
  return (
    element.getAttribute('aria-label') ||
    element.getAttribute('alt') ||
    element.getAttribute('title') ||
    element.getAttribute('placeholder') ||
    textOf(element).slice(0, 160) ||
    undefined
  )
}

function cssEscape(value: string): string {
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value)
  return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&')
}

function cssPath(element: Element): string {
  const parts: string[] = []
  let current: Element | null = element
  while (current && current.nodeType === 1 && current !== document.body && current !== document.documentElement) {
    const tag = current.tagName.toLowerCase()
    const id = current.getAttribute('id')
    if (id) {
      parts.unshift(`${tag}#${cssEscape(id)}`)
      break
    }
    const bladeId = current.getAttribute('data-blade-id')
    if (bladeId) {
      parts.unshift(`${tag}[data-blade-id="${bladeId.replace(/"/g, '\\"')}"]`)
      break
    }
    let index = 1
    let sibling = current.previousElementSibling
    while (sibling) {
      if (sibling.tagName === current.tagName) index += 1
      sibling = sibling.previousElementSibling
    }
    parts.unshift(`${tag}:nth-of-type(${index})`)
    current = current.parentElement
  }
  return parts.join(' > ')
}

function xpathOf(element: Element): string {
  const parts: string[] = []
  let current: Element | null = element
  while (current && current.nodeType === 1) {
    const tag = current.tagName.toLowerCase()
    let index = 1
    let sibling = current.previousElementSibling
    while (sibling) {
      if (sibling.tagName === current.tagName) index += 1
      sibling = sibling.previousElementSibling
    }
    parts.unshift(`${tag}[${index}]`)
    current = current.parentElement
  }
  return `/${parts.join('/')}`
}

function selectorsOf(element: Element, attrs: Record<string, string>, visibleText: string, name?: string) {
  const selectors: Array<{ kind: string; value: string; confidence: 'high' | 'medium' | 'low' }> = []
  const add = (kind: string, value: string | undefined, confidence: 'high' | 'medium' | 'low') => {
    if (!value) return
    selectors.push({ kind, value: String(value).slice(0, 240), confidence })
  }
  add('data-blade-id', attrs['data-blade-id'], 'high')
  add('data-testid', attrs['data-testid'] || attrs['data-cy'], 'high')
  add('id', attrs.id, 'high')
  add('aria', name, 'medium')
  add('text', visibleText && visibleText.length <= 120 ? visibleText : undefined, 'medium')
  add('css', cssPath(element), 'low')
  add('xpath', xpathOf(element), 'low')
  return selectors
}

function summary(element: Element | null): string | undefined {
  if (!element) return undefined
  const tag = element.tagName ? element.tagName.toLowerCase() : ''
  const name = accessibleNameOf(element) || textOf(element).slice(0, 80)
  return name ? `${tag}「${name}」` : tag
}

function inlineComputedStyles(source: Element, target: Element) {
  const computed = window.getComputedStyle(source)
  const properties = [
    'box-sizing', 'display', 'position', 'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height',
    'margin', 'padding', 'border', 'border-radius', 'background', 'background-color', 'color', 'font', 'font-family',
    'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-decoration', 'white-space',
    'overflow', 'box-shadow', 'opacity', 'transform', 'gap', 'align-items', 'justify-content', 'flex-direction',
    'grid-template-columns', 'grid-template-rows',
  ]
  for (const property of properties) {
    const value = computed.getPropertyValue(property)
    if (value) (target as HTMLElement).style.setProperty(property, value)
  }
  const sourceChildren = Array.from(source.children)
  const targetChildren = Array.from(target.children)
  for (let index = 0; index < sourceChildren.length; index += 1) {
    const targetChild = targetChildren[index]
    if (targetChild) inlineComputedStyles(sourceChildren[index], targetChild)
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('image_load_failed'))
    image.src = src
  })
}

async function drawSvgScreenshot(width: number, height: number, scale: number, src: string, revoke?: () => void): Promise<ScreenshotResult> {
  try {
    const image = await loadImage(src)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.ceil(width * scale))
    canvas.height = Math.max(1, Math.ceil(height * scale))
    const context = canvas.getContext('2d')
    if (!context) return { reason: 'canvas_context_unavailable' }
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const dataUrl = canvas.toDataURL('image/png')
    if (dataUrl.length > 1500000) return { reason: 'image_too_large' }
    return { dataUrl }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || 'unknown_error')
    return { reason: message.includes('tainted') ? 'canvas_tainted' : message }
  } finally {
    revoke?.()
  }
}

async function elementScreenshot(element: Element): Promise<ScreenshotResult> {
  try {
    const rect = element.getBoundingClientRect()
    const width = Math.max(1, Math.ceil(rect.width))
    const height = Math.max(1, Math.ceil(rect.height))
    if (width <= 1 || height <= 1) return { reason: 'element_too_small' }
    const scale = Math.min(2, 1200 / Math.max(width, height, 1))
    const clone = element.cloneNode(true) as HTMLElement
    inlineComputedStyles(element, clone)
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
    clone.style.margin = '0'
    clone.style.transform = 'none'
    clone.style.width = `${width}px`
    clone.style.minWidth = `${width}px`
    clone.style.height = `${height}px`
    clone.style.minHeight = `${height}px`
    const serialized = new XMLSerializer().serializeToString(clone)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject width="100%" height="100%">${serialized}</foreignObject></svg>`
    const blobUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }))
    const blobResult = await drawSvgScreenshot(width, height, scale, blobUrl, () => URL.revokeObjectURL(blobUrl))
    if (blobResult.dataUrl) return blobResult
    const dataResult = await drawSvgScreenshot(width, height, scale, `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`)
    return dataResult.dataUrl ? dataResult : { reason: dataResult.reason || blobResult.reason || 'unknown_error' }
  } catch (error) {
    return { reason: error instanceof Error ? error.message : 'unknown_error' }
  }
}

function collect(element: Element) {
  const rect = element.getBoundingClientRect()
  const attrs = attrMap(element)
  const visibleText = textOf(element)
  const accessibleName = accessibleNameOf(element)
  const computed = window.getComputedStyle(element)
  return {
    tag: element.tagName.toLowerCase(),
    role: roleOf(element),
    visibleText,
    accessibleName,
    attributes: attrs,
    selectors: selectorsOf(element, attrs, visibleText, accessibleName),
    domPath: cssPath(element),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    style: {
      display: computed.display,
      position: computed.position,
      color: computed.color,
      backgroundColor: computed.backgroundColor,
      fontSize: computed.fontSize,
      fontWeight: computed.fontWeight,
      margin: computed.margin,
      padding: computed.padding,
    },
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
    },
    surroundings: {
      parentSummary: summary(element.parentElement),
      childrenSummary: Array.from(element.children).slice(0, 5).map(summary).filter(Boolean),
      previousSiblings: [summary(element.previousElementSibling)].filter(Boolean),
      nextSiblings: [summary(element.nextElementSibling)].filter(Boolean),
    },
  }
}

type SelectionPayload = ReturnType<typeof collect> & {
  selectionMode?: 'single' | 'group'
  groupLabel?: string
  groupCount?: number
  groupItems?: Array<{
    label?: string
    tag: string
    role?: string
    visibleText?: string
    accessibleName?: string
    selectors?: ReturnType<typeof selectorsOf>
    domPath?: string
    rect?: { x: number; y: number; width: number; height: number }
  }>
}

type ViewportRect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

type ViewportPoint = { x: number; y: number }

const DRAG_THRESHOLD_PX = 8
const GROUP_ITEM_LIMIT = 16

function viewportRectFromPoints(start: ViewportPoint, end: ViewportPoint): ViewportRect {
  const left = Math.min(start.x, end.x)
  const top = Math.min(start.y, end.y)
  const right = Math.max(start.x, end.x)
  const bottom = Math.max(start.y, end.y)
  return { left, top, right, bottom, width: right - left, height: bottom - top }
}

function viewportRectFromDomRect(rect: DOMRect): ViewportRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

function rectForPayload(rect: ViewportRect) {
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

function intersectionArea(a: ViewportRect, b: ViewportRect) {
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  return width * height
}

function rectCenterInside(rect: ViewportRect, area: ViewportRect) {
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  return x >= area.left && x <= area.right && y >= area.top && y <= area.bottom
}

function isIgnoredElement(element: Element) {
  const tag = element.tagName.toLowerCase()
  return ['html', 'body', 'script', 'style', 'link', 'meta', 'title', 'svg', 'path'].includes(tag)
}

function isVisibleElement(element: Element, rect: DOMRect) {
  if (rect.width < 4 || rect.height < 4) return false
  const style = window.getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0.01
}

function isMeaningfulElement(element: Element) {
  const tag = element.tagName.toLowerCase()
  if (roleOf(element)) return true
  if (element.getAttribute('data-blade-id') || element.getAttribute('data-testid') || element.id) return true
  if (/^h[1-6]$/.test(tag)) return true
  if (['button', 'a', 'input', 'textarea', 'select', 'img', 'li', 'td', 'th', 'tr', 'label'].includes(tag)) return true
  if (['article', 'section', 'nav', 'header', 'footer', 'main', 'form', 'p'].includes(tag)) return textOf(element).length > 0
  return false
}

function scoreCandidate(element: Element, selectionRect: ViewportRect) {
  const domRect = element.getBoundingClientRect()
  if (!isVisibleElement(element, domRect)) return 0
  const rect = viewportRectFromDomRect(domRect)
  const overlap = intersectionArea(rect, selectionRect)
  if (overlap <= 0) return 0
  const elementArea = Math.max(rect.width * rect.height, 1)
  const selectionArea = Math.max(selectionRect.width * selectionRect.height, 1)
  const overlapRatio = overlap / Math.min(elementArea, selectionArea)
  if (!rectCenterInside(rect, selectionRect) && overlapRatio < 0.35) return 0
  const textBoost = Math.min(textOf(element).length / 120, 1)
  return overlapRatio + textBoost
}

function groupCandidates(selectionRect: ViewportRect) {
  const candidates = Array.from(document.body.querySelectorAll('*'))
    .filter((element) => !isIgnoredElement(element) && isMeaningfulElement(element))
    .map((element) => ({ element, score: scoreCandidate(element, selectionRect) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.element)

  return candidates
    .filter((element) => !candidates.some((other) => other !== element && element.contains(other)))
    .slice(0, GROUP_ITEM_LIMIT)
}

function commonAncestor(elements: Element[]) {
  if (!elements.length) return null
  let ancestor: Element | null = elements[0]
  while (ancestor) {
    if (elements.every((element) => ancestor?.contains(element))) return ancestor
    ancestor = ancestor.parentElement
  }
  return elements[0]
}

function groupItem(element: Element) {
  const collected = collect(element)
  return {
    label: summary(element),
    tag: collected.tag,
    role: collected.role,
    visibleText: collected.visibleText?.slice(0, 240),
    accessibleName: collected.accessibleName,
    selectors: collected.selectors,
    domPath: collected.domPath,
    rect: collected.rect,
  }
}

function collectGroup(selectionRect: ViewportRect): { element: Element; payload: SelectionPayload } | null {
  const elements = groupCandidates(selectionRect)
  if (elements.length < 2) return null
  const ancestor = commonAncestor(elements)
  const screenshotElement = ancestor && !['html', 'body'].includes(ancestor.tagName.toLowerCase())
    ? ancestor
    : elements[0].parentElement || elements[0]
  const payload = collect(screenshotElement) as SelectionPayload
  const items = elements.map(groupItem)
  const combinedText = items
    .map((item) => item.visibleText || item.accessibleName || item.label || item.tag)
    .filter(Boolean)
    .join('\n')
    .slice(0, 1200)
  payload.selectionMode = 'group'
  payload.groupLabel = `${items.length} 个界面内容`
  payload.groupCount = items.length
  payload.groupItems = items
  payload.visibleText = combinedText
  payload.accessibleName = payload.groupLabel
  payload.rect = rectForPayload(selectionRect)
  payload.surroundings = {
    ...payload.surroundings,
    childrenSummary: items.map((item) => item.label || item.tag).filter(Boolean).slice(0, GROUP_ITEM_LIMIT),
  }
  return { element: screenshotElement, payload }
}

export function installPageSelectionBridge() {
  if (window[BRIDGE_FLAG]) return
  window[BRIDGE_FLAG] = true

  let active = false
  let requestId = ''
  let overlay: HTMLDivElement | null = null
  let tip: HTMLDivElement | null = null
  let startPoint: ViewportPoint | null = null
  let startTarget: Element | null = null
  let dragging = false
  let sending = false

  function ensureOverlay() {
    if (!overlay) {
      overlay = document.createElement('div')
      overlay.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,.14);border-radius:6px;box-shadow:0 0 0 9999px rgba(15,23,42,.08);display:none;'
      document.documentElement.appendChild(overlay)
    }
    if (!tip) {
      tip = document.createElement('div')
      tip.textContent = '点击选择单个内容，拖拽框选一组内容，按 Esc 取消'
      tip.style.cssText = "position:fixed;z-index:2147483647;left:12px;top:12px;padding:6px 10px;border-radius:999px;background:#0f172a;color:#fff;font:12px/1.4 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;pointer-events:none;"
      document.documentElement.appendChild(tip)
    }
  }

  function hideOverlay() {
    if (overlay) overlay.style.display = 'none'
    tip?.remove()
    tip = null
  }

  function updateOverlayRect(rect: ViewportRect, label?: string) {
    ensureOverlay()
    if (!overlay) return
    overlay.style.display = 'block'
    overlay.style.left = `${rect.left}px`
    overlay.style.top = `${rect.top}px`
    overlay.style.width = `${rect.width}px`
    overlay.style.height = `${rect.height}px`
    if (tip && label) tip.textContent = label
  }

  function updateOverlay(element: Element) {
    const rect = viewportRectFromDomRect(element.getBoundingClientRect())
    updateOverlayRect(rect)
  }

  function targetElement(event: Event): Element | null {
    const target = event.target
    if (!target || !(target instanceof Element)) return null
    if (target === overlay || target === tip) return null
    return target
  }

  function stop() {
    active = false
    dragging = false
    sending = false
    startPoint = null
    startTarget = null
    hideOverlay()
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('keydown', onKeyDown, true)
  }

  async function sendSelection(element: Element, payload: SelectionPayload) {
    if (sending) return
    sending = true
    const screenshot = await elementScreenshot(element)
    if (screenshot.dataUrl) {
      Object.assign(payload, { screenshotDataUrl: screenshot.dataUrl, screenshotStatus: 'included' })
    } else {
      Object.assign(payload, { screenshotStatus: 'failed', screenshotError: screenshot.reason || 'unknown_error' })
    }
    postToHost('blade:pageElementSelected', {
      requestId,
      selection: payload,
      page: {
        url: window.location.href,
        title: document.title,
        path: window.location.pathname + window.location.search + window.location.hash,
      },
    })
    stop()
  }

  function onPointerDown(event: PointerEvent) {
    if (!active || sending) return
    const element = targetElement(event)
    if (!element) return
    event.preventDefault()
    event.stopPropagation()
    startPoint = { x: event.clientX, y: event.clientY }
    startTarget = element
    dragging = false
    updateOverlay(element)
  }

  function onPointerMove(event: PointerEvent) {
    if (!active || sending) return
    if (!startPoint) {
      const element = targetElement(event)
      if (element) updateOverlay(element)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    const current = { x: event.clientX, y: event.clientY }
    const rect = viewportRectFromPoints(startPoint, current)
    dragging = dragging || rect.width > DRAG_THRESHOLD_PX || rect.height > DRAG_THRESHOLD_PX
    if (dragging) {
      const count = groupCandidates(rect).length
      updateOverlayRect(rect, count ? `已框选 ${count} 个内容，松开鼠标加入上下文` : '继续拖拽框选内容，松开鼠标完成')
    } else if (startTarget) {
      updateOverlay(startTarget)
    }
  }

  async function onPointerUp(event: PointerEvent) {
    if (!active || sending || !startPoint) return
    event.preventDefault()
    event.stopPropagation()
    const rect = viewportRectFromPoints(startPoint, { x: event.clientX, y: event.clientY })
    if (dragging && rect.width > DRAG_THRESHOLD_PX && rect.height > DRAG_THRESHOLD_PX) {
      const group = collectGroup(rect)
      if (group) {
        await sendSelection(group.element, group.payload)
        return
      }
    }
    const element = targetElement(event) || startTarget
    if (!element) return
    const payload = collect(element) as SelectionPayload
    payload.selectionMode = 'single'
    await sendSelection(element, payload)
  }

  function onClick(event: MouseEvent) {
    if (!active) return
    event.preventDefault()
    event.stopPropagation()
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return
    postToHost('blade:pageElementSelectionCancelled', { requestId })
    stop()
  }

  function start(nextRequestId: string) {
    requestId = String(nextRequestId || '')
    active = true
    sending = false
    ensureOverlay()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointermove', onPointerMove, true)
    document.addEventListener('pointerup', onPointerUp, true)
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKeyDown, true)
    postToHost('blade:pageElementSelectionReady', { requestId })
  }

  window.addEventListener('message', (event) => {
    const data = event.data || {}
    if (!data.__bladeBridge || data.direction !== 'host-to-agent') return
    if (data.action === 'blade:startPageElementSelection') {
      start(String(data.payload?.requestId || ''))
    }
    if (data.action === 'blade:cancelPageElementSelection') {
      stop()
    }
  })

  postToHost('blade:pageElementSelectionReady', { requestId: '' })
}
