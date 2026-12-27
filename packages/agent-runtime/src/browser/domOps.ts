/**
 * 跨端无 CDP 的 WebView DOM 自动化脚本集（iOS WKWebView / Android WebView 共用）。
 *
 * 设计要点：
 * - 所有脚本都是纯字符串自包含 IIFE，不依赖外部变量，经宿主的 `evaluate` 注入目标页面；
 * - 除 `DOM_TELEMETRY_INIT_SCRIPT` 需在页面主世界（`atDocumentStart`）挂轻量化 `console`/`fetch`/`XHR`
 *   环形缓冲外，其余交互与快照脚本均可在隔离世界（iOS `WKContentWorld.defaultClient`）运行，不污染页面全局；
 * - 元素 `uid` 基于「角色 + 可访问名 + 标签 + 同类序号」生成跨快照稳定的短 ID（`e1`/`e2`/…），
 *   与 `cdp/snapshotDiff.ts` 兼容，滚动或小改动后可回传极简增量差异。
 */
import { KEY_DEFS } from './keyboard'
import type { ScrollDirection } from './backend'

const TELEMETRY_LIMIT = 200
const MAX_SNAPSHOT_ELEMENTS = 2000

/**
 * 注入到页面主世界（`atDocumentStart`）的轻量化遥测脚本：
 * 记录最近 200 条 console 输出与 fetch / XHR 网络请求，供 `console` / `network` 工具读取。
 */
export const DOM_TELEMETRY_INIT_SCRIPT = `(() => {
  if (window.__shuvixTelemetry) return
  const MAX = ${TELEMETRY_LIMIT}
  const consoleBuf = []
  const networkBuf = []
  const push = (buf, item) => {
    buf.push(item)
    if (buf.length > MAX) buf.splice(0, buf.length - MAX)
  }
  const fmt = (arg) => {
    if (typeof arg === 'string') return arg
    if (arg instanceof Error) return arg.stack || arg.message || String(arg)
    try { return JSON.stringify(arg) } catch (_) { return String(arg) }
  }
  try {
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const orig = console[level]
      if (typeof orig !== 'function') continue
      console[level] = function (...args) {
        try {
          push(consoleBuf, {
            level,
            text: args.map(fmt).join(' ').slice(0, 1000),
            ts: Date.now()
          })
        } catch (_) {}
        return orig.apply(this, args)
      }
    }
  } catch (_) {}
  try {
    if (typeof window.fetch === 'function') {
      const origFetch = window.fetch.bind(window)
      window.fetch = function (input, init) {
        const started = Date.now()
        const method = String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase()
        const url = typeof input === 'string' ? input : (input && input.url) ? String(input.url) : String(input)
        return origFetch(input, init).then(
          (res) => {
            push(networkBuf, { method, url, status: res.status, durationMs: Date.now() - started, ts: started })
            return res
          },
          (err) => {
            push(networkBuf, { method, url, status: 0, error: String(err && err.message || err).slice(0, 200), durationMs: Date.now() - started, ts: started })
            throw err
          }
        )
      }
    }
  } catch (_) {}
  try {
    const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype
    if (proto && typeof proto.open === 'function' && typeof proto.send === 'function') {
      const origOpen = proto.open
      const origSend = proto.send
      proto.open = function (method, url) {
        this.__svxMethod = String(method || 'GET').toUpperCase()
        this.__svxUrl = String(url || '')
        return origOpen.apply(this, arguments)
      }
      proto.send = function () {
        const started = Date.now()
        const method = this.__svxMethod || 'GET'
        const url = this.__svxUrl || ''
        this.addEventListener('loadend', () => {
          push(networkBuf, { method, url, status: this.status || 0, durationMs: Date.now() - started, ts: started })
        }, { once: true })
        return origSend.apply(this, arguments)
      }
    }
  } catch (_) {}
  Object.defineProperty(window, '__shuvixTelemetry', {
    value: { console: consoleBuf, network: networkBuf },
    configurable: false,
    enumerable: false,
    writable: false
  })
})()`

export interface DomSnapshotPayload {
  url: string
  title: string
  lines: string[]
  elementCount: number
  truncated: boolean
}

/**
 * 在隔离世界遍历当前可见 DOM 与语义角色，生成带稳定 `uid=e<N>` 的紧凑快照树。
 */
export const DOM_SNAPSHOT_SCRIPT = `(() => {
  const g = globalThis
  if (!g.__shuvixDomState) {
    g.__shuvixDomState = { byUid: new Map(), uidByKey: new Map(), nextId: 1 }
  }
  const state = g.__shuvixDomState
  const nextByUid = new Map()
  const keyCounts = new Map()
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD'])
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'DETAILS'])
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch',
    'combobox', 'listbox', 'option', 'menuitem', 'tab', 'slider', 'spinbutton'
  ])
  const LANDMARK_ROLES = new Set([
    'heading', 'img', 'dialog', 'alert', 'alertdialog', 'navigation', 'main', 'form', 'status', 'banner'
  ])

  const norm = (s) => (s ? String(s).replace(/\\s+/g, ' ').trim() : '')
  const quote = (s) => JSON.stringify(s.slice(0, 140))

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false
    const cs = window.getComputedStyle ? window.getComputedStyle(el) : null
    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0)) {
      return false
    }
    return true
  }

  const inferRole = (el) => {
    const explicit = norm(el.getAttribute('role')).toLowerCase()
    if (explicit) return explicit
    const tag = el.tagName
    if (tag === 'A' && el.hasAttribute('href')) return 'link'
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button'
    if (tag === 'TEXTAREA') return 'textbox'
    if (tag === 'SELECT') return 'combobox'
    if (tag === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase()
      if (t === 'hidden') return ''
      if (t === 'checkbox') return 'checkbox'
      if (t === 'radio') return 'radio'
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button'
      if (t === 'search') return 'searchbox'
      if (t === 'range') return 'slider'
      return 'textbox'
    }
    if (/^H[1-6]$/.test(tag)) return 'heading'
    if (tag === 'IMG') return 'img'
    if (tag === 'NAV') return 'navigation'
    if (tag === 'MAIN') return 'main'
    if (tag === 'DIALOG') return 'dialog'
    if (el.isContentEditable) return 'textbox'
    if (el.getAttribute('tabindex') !== null || typeof el.onclick === 'function') return 'button'
    return ''
  }

  const labelFor = (el) => {
    const aria = norm(el.getAttribute('aria-label'))
    if (aria) return aria
    const labelledBy = norm(el.getAttribute('aria-labelledby'))
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const ref = document.getElementById(id)
        return ref ? norm(ref.innerText || ref.textContent) : ''
      }).filter(Boolean)
      if (parts.length > 0) return parts.join(' ')
    }
    if (el.id) {
      try {
        const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]')
        if (lbl) {
          const t = norm(lbl.innerText || lbl.textContent)
          if (t) return t
        }
      } catch (_) {}
    }
    const parentLabel = el.closest && el.closest('label')
    if (parentLabel && parentLabel !== el) {
      const t = norm(parentLabel.innerText || parentLabel.textContent)
      if (t) return t
    }
    const alt = norm(el.getAttribute('alt'))
    if (alt) return alt
    const ph = norm(el.getAttribute('placeholder'))
    if (ph) return ph
    const title = norm(el.getAttribute('title'))
    if (title) return title
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase()
      if (t === 'submit' || t === 'button' || t === 'reset') return norm(el.value)
      return ''
    }
    return norm(el.innerText || el.textContent).slice(0, 160)
  }

  const assignUid = (el, role, name) => {
    const baseKey = role + '\\0' + el.tagName + '\\0' + name.slice(0, 80)
    const ord = (keyCounts.get(baseKey) || 0) + 1
    keyCounts.set(baseKey, ord)
    const fullKey = baseKey + '\\0' + ord
    let uid = state.uidByKey.get(fullKey)
    if (!uid) {
      uid = 'e' + (state.nextId++)
      state.uidByKey.set(fullKey, uid)
    }
    nextByUid.set(uid, el)
    return uid
  }

  const lines = []
  let truncated = false
  const active = document.activeElement

  const walk = (node, depth) => {
    if (truncated || !node || node.nodeType !== 1) return
    const el = node
    if (SKIP_TAGS.has(el.tagName)) return
    if (!isVisible(el)) return

    const role = inferRole(el)
    const isInteractive = INTERACTIVE_TAGS.has(el.tagName) || INTERACTIVE_ROLES.has(role)
    const isLandmark = LANDMARK_ROLES.has(role)
    let childDepth = depth

    if (role && (isInteractive || isLandmark)) {
      const name = labelFor(el)
      const keep =
        isInteractive ||
        role === 'dialog' ||
        role === 'alert' ||
        role === 'alertdialog' ||
        (role === 'heading' && name !== '') ||
        (role === 'img' && name !== '')
      if (keep) {
        if (lines.length >= ${MAX_SNAPSHOT_ELEMENTS}) {
          truncated = true
          return
        }
        const uid = assignUid(el, role, name)
        const attrs = []
        if (name) attrs.push(quote(name))
        if (role === 'heading' && /^H([1-6])$/.test(el.tagName)) {
          attrs.push('level=' + el.tagName.slice(1))
        }
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
          const t = (el.getAttribute('type') || '').toLowerCase()
          if (t === 'checkbox' || t === 'radio') {
            if (el.checked) attrs.push('checked')
          } else if (t === 'password') {
            if (el.value) attrs.push('value="[redacted]"')
          } else if (el.value) {
            attrs.push('value=' + quote(String(el.value)))
          }
          if (el.disabled) attrs.push('disabled')
        } else if (el.isContentEditable) {
          const val = norm(el.innerText || el.textContent)
          if (val && val !== name) attrs.push('value=' + quote(val))
        }
        if (el.getAttribute('aria-expanded') === 'true') attrs.push('expanded')
        if (el.getAttribute('aria-selected') === 'true') attrs.push('selected')
        if (el === active) attrs.push('focused')
        if (role === 'link' && el.href) attrs.push('url=' + quote(el.href))

        const indent = '  '.repeat(Math.min(depth, 8))
        lines.push(indent + '- uid=' + uid + ' ' + role + (attrs.length ? ' ' + attrs.join(' ') : ''))
        childDepth = depth + 1
        // 按钮、链接、标题、输入框内部子元素不再重复展开
        if (isInteractive || role === 'heading' || role === 'img') return
      }
    }

    const children = el.children || []
    for (let i = 0; i < children.length; i++) {
      walk(children[i], childDepth)
      if (truncated) return
    }
  }

  if (document.body) walk(document.body, 0)
  state.byUid = nextByUid

  return {
    url: location.href,
    title: document.title || '',
    lines,
    elementCount: lines.length,
    truncated
  }
})()`

export interface DomActionOutcome {
  ok: boolean
  error?: string
  x?: number
  y?: number
  url?: string
  title?: string
}

const RESOLVE_EL_HELPER = `
  const state = globalThis.__shuvixDomState
  const el = state && state.byUid ? state.byUid.get(uid) : null
  if (!el || !el.isConnected) {
    return { ok: false, error: 'Element "' + uid + '" is no longer on the page. Take a fresh snapshot first.' }
  }
`

export function domClickScript(uid: string, dispatchJs = true): string {
  return `((uid, dispatchJs) => {
    ${RESOLVE_EL_HELPER}
    try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch (_) {}
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 }
    const x = Math.round(rect.left + rect.width / 2)
    const y = Math.round(rect.top + rect.height / 2)
    if (dispatchJs) {
      const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }
      try { el.dispatchEvent(new PointerEvent('pointerdown', opts)) } catch (_) {}
      try { el.dispatchEvent(new MouseEvent('mousedown', opts)) } catch (_) {}
      try { if (typeof el.focus === 'function') el.focus() } catch (_) {}
      try { el.dispatchEvent(new PointerEvent('pointerup', opts)) } catch (_) {}
      try { el.dispatchEvent(new MouseEvent('mouseup', opts)) } catch (_) {}
      if (typeof el.click === 'function') el.click()
      else el.dispatchEvent(new MouseEvent('click', opts))
    }
    return { ok: true, x, y, url: location.href, title: document.title || '' }
  })(${JSON.stringify(uid)}, ${JSON.stringify(dispatchJs)})`
}

export function domFillScript(uid: string, text: string): string {
  return `((uid, text) => {
    ${RESOLVE_EL_HELPER}
    try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch (_) {}
    try { if (typeof el.focus === 'function') el.focus() } catch (_) {}
    const tag = el.tagName
    if (tag === 'SELECT') {
      let matched = false
      for (const opt of Array.from(el.options || [])) {
        if (opt.value === text || opt.textContent.trim() === text) {
          el.value = opt.value
          matched = true
          break
        }
      }
      if (!matched) el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true }
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.disabled || el.readOnly) {
        return { ok: false, error: 'Element "' + uid + '" is disabled or read-only.' }
      }
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(el, text)
      else el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true }
    }
    if (el.isContentEditable) {
      el.textContent = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return { ok: true }
    }
    return { ok: false, error: 'Element "' + uid + '" (' + tag.toLowerCase() + ') cannot be filled.' }
  })(${JSON.stringify(uid)}, ${JSON.stringify(text)})`
}

export function domTypeScript(text: string, uid?: string, submitKey?: string): string {
  return `((text, uid, submitKey) => {
    let el = document.activeElement
    if (uid) {
      const state = globalThis.__shuvixDomState
      el = state && state.byUid ? state.byUid.get(uid) : null
      if (!el || !el.isConnected) {
        return { ok: false, error: 'Element "' + uid + '" is no longer on the page. Take a fresh snapshot first.' }
      }
      try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch (_) {}
      try { if (typeof el.focus === 'function') el.focus() } catch (_) {}
    }
    if (!el) return { ok: false, error: 'No focused element to type into.' }
    const tag = el.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (el.disabled || el.readOnly) {
        return { ok: false, error: (uid ? 'Element "' + uid + '"' : 'Focused element') + ' is disabled or read-only.' }
      }
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      const next = String(el.value || '') + text
      if (setter) setter.call(el, next)
      else el.value = next
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else if (el.isContentEditable) {
      el.textContent = String(el.textContent || '') + text
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    if (submitKey) {
      const init = { key: submitKey, code: submitKey === 'Enter' ? 'Enter' : submitKey, bubbles: true, cancelable: true }
      el.dispatchEvent(new KeyboardEvent('keydown', init))
      el.dispatchEvent(new KeyboardEvent('keypress', init))
      el.dispatchEvent(new KeyboardEvent('keyup', init))
      if (submitKey === 'Enter' && el.form) {
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit()
        else el.form.submit()
      }
    }
    return { ok: true }
  })(${JSON.stringify(text)}, ${JSON.stringify(uid ?? null)}, ${JSON.stringify(submitKey ?? null)})`
}

export function domPressKeyScript(key: string): string {
  const def = KEY_DEFS[key]
  const resolvedKey = def?.key ?? key
  const resolvedCode = def?.code ?? key
  const keyCode = def?.keyCode ?? 0
  return `((key, code, keyCode) => {
    const el = document.activeElement || document.body || document.documentElement
    if (!el) return { ok: false, error: 'No active element on page.' }
    const init = { key, code, keyCode, which: keyCode, bubbles: true, cancelable: true }
    el.dispatchEvent(new KeyboardEvent('keydown', init))
    el.dispatchEvent(new KeyboardEvent('keypress', init))
    if (key === 'Backspace' && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      const cur = String(el.value || '')
      if (cur.length > 0) {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) setter.call(el, cur.slice(0, -1))
        else el.value = cur.slice(0, -1)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    if (key === 'Enter' && el.form) {
      if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit()
      else el.form.submit()
    }
    if (key === 'Escape' && typeof el.blur === 'function') {
      el.blur()
    }
    el.dispatchEvent(new KeyboardEvent('keyup', init))
    return { ok: true }
  })(${JSON.stringify(resolvedKey)}, ${JSON.stringify(resolvedCode)}, ${JSON.stringify(keyCode)})`
}

export function domHoverScript(uid: string): string {
  return `((uid) => {
    ${RESOLVE_EL_HELPER}
    try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch (_) {}
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 }
    const opts = { bubbles: true, cancelable: true, view: window, clientX: Math.round(rect.left + rect.width / 2), clientY: Math.round(rect.top + rect.height / 2) }
    try { el.dispatchEvent(new PointerEvent('pointerover', opts)) } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mouseover', opts)) } catch (_) {}
    try { el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false })) } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false })) } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mousemove', opts)) } catch (_) {}
    return { ok: true }
  })(${JSON.stringify(uid)})`
}

export function domScrollScript(opts: {
  direction?: ScrollDirection
  amount?: number
  uid?: string
}): string {
  const dir = opts.direction ?? 'down'
  const px =
    typeof opts.amount === 'number' && Number.isFinite(opts.amount) ? Math.abs(opts.amount) : 500
  const dx = dir === 'left' ? -px : dir === 'right' ? px : 0
  const dy = dir === 'up' ? -px : dir === 'down' ? px : 0
  return `((dx, dy, uid) => {
    if (uid) {
      const state = globalThis.__shuvixDomState
      const el = state && state.byUid ? state.byUid.get(uid) : null
      if (!el || !el.isConnected) {
        return { ok: false, error: 'Element "' + uid + '" is no longer on the page. Take a fresh snapshot first.' }
      }
      if (typeof el.scrollBy === 'function') el.scrollBy(dx, dy)
      else { el.scrollLeft += dx; el.scrollTop += dy }
      return { ok: true, scrollX: Math.round(el.scrollLeft || 0), scrollY: Math.round(el.scrollTop || 0) }
    }
    window.scrollBy(dx, dy)
    return {
      ok: true,
      scrollX: Math.round(window.scrollX || 0),
      scrollY: Math.round(window.scrollY || 0),
      scrollHeight: Math.round((document.documentElement && document.documentElement.scrollHeight) || 0),
      clientHeight: Math.round(window.innerHeight || 0)
    }
  })(${JSON.stringify(dx)}, ${JSON.stringify(dy)}, ${JSON.stringify(opts.uid ?? null)})`
}

export function domElementRectScript(uid: string): string {
  return `((uid) => {
    ${RESOLVE_EL_HELPER}
    try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch (_) {}
    const r = el.getBoundingClientRect()
    if (!r || r.width <= 0 || r.height <= 0) {
      return { ok: false, error: 'Element "' + uid + '" has zero visible size.' }
    }
    return {
      ok: true,
      x: Math.max(0, Math.floor(r.left)),
      y: Math.max(0, Math.floor(r.top)),
      width: Math.ceil(r.width),
      height: Math.ceil(r.height)
    }
  })(${JSON.stringify(uid)})`
}

export function domWaitForTextScript(text: string): string {
  return `((needle) => {
    const body = document.body ? (document.body.innerText || document.body.textContent || '') : ''
    return body.includes(needle)
  })(${JSON.stringify(text)})`
}

export function domReadConsoleScript(limit: number): string {
  return `((limit) => {
    const buf = window.__shuvixTelemetry && Array.isArray(window.__shuvixTelemetry.console)
      ? window.__shuvixTelemetry.console
      : []
    return buf.slice(-limit).reverse()
  })(${JSON.stringify(limit)})`
}

export function domReadNetworkScript(limit: number): string {
  return `((limit) => {
    const buf = window.__shuvixTelemetry && Array.isArray(window.__shuvixTelemetry.network)
      ? window.__shuvixTelemetry.network
      : []
    return buf.slice(-limit).reverse()
  })(${JSON.stringify(limit)})`
}
