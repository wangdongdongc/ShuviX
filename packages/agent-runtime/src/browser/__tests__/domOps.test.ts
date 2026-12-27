// @vitest-environment jsdom
/**
 * 跨端无 CDP DOM 自动化脚本集单测（DO-01..DO-08）：
 *   - DO-01：DOM_SNAPSHOT_SCRIPT 语义角色、可访问名优先级、状态属性、稳定 uid 与 diffSnapshotBody 兼容性
 *   - DO-02：可见性过滤、密码脱敏 [redacted] 与超 2000 元素截断 truncated: true
 *   - DO-03：domClickScript 定位坐标、dispatchJs=true/false、未知/断连 uid 报错
 *   - DO-04：domFillScript 覆写 input/textarea、空串清空、select 值/文案匹配、contentEditable、拒绝 disabled/readOnly/不可填元素
 *   - DO-05：domTypeScript 追加输入、指定 uid/缺省 activeElement、submitKey='Enter' 触发表单提交、拒绝失效 uid 与 disabled/readOnly
 *   - DO-06：domPressKeyScript 覆盖 Backspace/Enter/Escape 与 KEY_DEFS 映射
 *   - DO-07：domHoverScript、domScrollScript、domElementRectScript、domWaitForTextScript
 *   - DO-08：DOM_TELEMETRY_INIT_SCRIPT 幂等注入、console/fetch/XHR 捕获、超 200 环形淘汰、倒序读取与未注入返回 []
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { diffSnapshotBody } from '../../cdp/snapshotDiff'
import {
  DOM_SNAPSHOT_SCRIPT,
  DOM_TELEMETRY_INIT_SCRIPT,
  domClickScript,
  domElementRectScript,
  domFillScript,
  domHoverScript,
  domPressKeyScript,
  domReadConsoleScript,
  domReadNetworkScript,
  domScrollScript,
  domTypeScript,
  domWaitForTextScript,
  type DomActionOutcome,
  type DomSnapshotPayload
} from '../domOps'

type DomWindow = Window & typeof globalThis

function getRealWindow(): DomWindow {
  // Vitest 的 jsdom 环境把 globalThis.window 包成外层 Proxy，jsdom WebIDL 对 MouseEvent({ view: window })
  // 会做内部 Window brand 校验；使用底层真实 jsdom.window 可准确还原浏览器运行环境。
  return (
    (globalThis as unknown as { jsdom?: { window: DomWindow } }).jsdom?.window ??
    (window as unknown as DomWindow)
  )
}

function evalScript<T = unknown>(code: string): T {
  return new Function('window', `return (${code})`)(getRealWindow()) as T
}

function resetDomState(): void {
  delete (globalThis as Record<string, unknown>).__shuvixDomState
}

function findUid(lines: string[], needle: string): string {
  const line = lines.find((l) => l.includes(needle))
  if (!line) throw new Error(`Line matching "${needle}" not found in:\n${lines.join('\n')}`)
  const match = line.match(/uid=(e\d+)/)
  if (!match) throw new Error(`No uid in line: ${line}`)
  return match[1]!
}

beforeEach(() => {
  resetDomState()
  document.title = 'Test Page'
  document.body.innerHTML = ''
  if (typeof CSS === 'undefined' || typeof CSS.escape !== 'function') {
    vi.stubGlobal('CSS', { escape: (v: string) => v.replace(/([^\w-])/g, '\\$1') })
  }
})

afterEach(() => {
  resetDomState()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('DOM_SNAPSHOT_SCRIPT（DO-01, DO-02）', () => {
  it('DO-01 提取语义角色、可访问名优先级、状态属性，并保持跨快照稳定 uid 产出合法 diffSnapshotBody', () => {
    document.body.innerHTML = `
      <main>
        <h1>Main Heading</h1>
        <span id="lbl-ref">Referenced Label</span>
        <button aria-label="Aria Wins" aria-labelledby="lbl-ref" title="Title Loses" aria-expanded="true">Inner Text</button>
        <button aria-labelledby="lbl-ref" title="Title Loses">Fallback</button>
        <label for="email-in">Email Field</label>
        <input id="email-in" type="text" placeholder="enter email" value="a@b.com" />
        <label>Wrapped Input <input type="search" placeholder="ph" /></label>
        <input id="chk-1" type="checkbox" checked disabled />
        <a href="https://example.com/docs" aria-selected="true">Docs Link</a>
        <img src="x.png" alt="Logo Image" />
        <select aria-label="Plan"><option value="pro" selected>Pro</option></select>
      </main>
    `

    const email = document.getElementById('email-in') as HTMLInputElement
    email.focus()

    const first = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    expect(first.title).toBe('Test Page')
    expect(first.truncated).toBe(false)
    expect(first.elementCount).toBe(first.lines.length)

    // 标题 level
    expect(first.lines.some((l) => l.includes('heading "Main Heading" level=1'))).toBe(true)
    // 可访问名优先级：aria-label > aria-labelledby > label[for] > ancestor label > alt
    expect(first.lines.some((l) => l.includes('button "Aria Wins" expanded'))).toBe(true)
    expect(first.lines.some((l) => l.includes('button "Referenced Label"'))).toBe(true)
    expect(
      first.lines.some(
        (l) =>
          l.includes('textbox "Email Field"') &&
          l.includes('value="a@b.com"') &&
          l.includes('focused')
      )
    ).toBe(true)
    expect(first.lines.some((l) => l.includes('searchbox "Wrapped Input"'))).toBe(true)
    expect(
      first.lines.some(
        (l) => l.includes('checkbox') && l.includes('checked') && l.includes('disabled')
      )
    ).toBe(true)
    expect(
      first.lines.some(
        (l) =>
          l.includes('link "Docs Link"') &&
          l.includes('selected') &&
          l.includes('url="https://example.com/docs"')
      )
    ).toBe(true)
    expect(first.lines.some((l) => l.includes('img "Logo Image"'))).toBe(true)
    expect(first.lines.some((l) => l.includes('combobox "Plan"'))).toBe(true)

    const headingUid1 = findUid(first.lines, 'heading "Main Heading"')
    const emailUid1 = findUid(first.lines, 'textbox "Email Field"')

    // 仅改动一个输入框的值后重新快照 → uid 保持稳定，且 diffSnapshotBody 产出合法差异
    email.value = 'new@b.com'
    const second = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    expect(findUid(second.lines, 'heading "Main Heading"')).toBe(headingUid1)
    expect(findUid(second.lines, 'textbox "Email Field"')).toBe(emailUid1)

    const diff = diffSnapshotBody(first.lines, second.lines)
    expect(diff).not.toBeNull()
    expect(diff!.changed).toBe(1)
    expect(diff!.removed).toBe(0)
    expect(diff!.unchanged).toBe(first.lines.length - 1)
    expect(diff!.body).toContain('value="new@b.com"')
  })

  it('DO-02 过滤不可见节点、密码框脱敏为 [redacted]、超 2000 元素截断置 truncated: true', () => {
    document.body.innerHTML = `
      <script>window.__noop = 1</script>
      <style>.x { color: red }</style>
      <button hidden>Hidden Attr</button>
      <button aria-hidden="true">Aria Hidden</button>
      <button style="display: none">Display None</button>
      <button style="visibility: hidden">Visibility Hidden</button>
      <button style="opacity: 0">Opacity Zero</button>
      <input type="hidden" value="secret-hidden" />
      <input type="password" aria-label="Password" value="super-secret-123" />
      <button>Visible Button</button>
    `

    const snap = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    const joined = snap.lines.join('\n')
    expect(joined).not.toContain('Hidden Attr')
    expect(joined).not.toContain('Aria Hidden')
    expect(joined).not.toContain('Display None')
    expect(joined).not.toContain('Visibility Hidden')
    expect(joined).not.toContain('Opacity Zero')
    expect(joined).not.toContain('secret-hidden')
    expect(joined).not.toContain('super-secret-123')
    expect(joined).toContain('textbox "Password" value="[redacted]"')
    expect(joined).toContain('button "Visible Button"')

    // 超过 2000 个元素时截断
    resetDomState()
    const frag = document.createDocumentFragment()
    for (let i = 0; i < 2050; i++) {
      const btn = document.createElement('button')
      btn.textContent = `Btn ${i}`
      frag.appendChild(btn)
    }
    document.body.innerHTML = ''
    document.body.appendChild(frag)

    const big = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    expect(big.truncated).toBe(true)
    expect(big.lines.length).toBe(2000)
    expect(big.elementCount).toBe(2000)
  })
})

describe('DOM 交互脚本（DO-03..DO-07）', () => {
  it('DO-03 domClickScript 定位返回中心坐标、dispatchJs=true/false 分流与未知/断连 uid 报错', () => {
    document.body.innerHTML = `<button id="btn">Click Me</button>`
    const btn = document.getElementById('btn') as HTMLButtonElement
    btn.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 200,
        width: 40,
        height: 20,
        right: 140,
        bottom: 220,
        x: 100,
        y: 200,
        toJSON: () => ({})
      }) as DOMRect

    const snap = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    const uid = findUid(snap.lines, 'button "Click Me"')

    const clicks: string[] = []
    btn.addEventListener('mousedown', () => clicks.push('mousedown'))
    btn.addEventListener('mouseup', () => clicks.push('mouseup'))
    btn.addEventListener('click', () => clicks.push('click'))

    // dispatchJs = false：只定位不点击
    const locateOnly = evalScript<DomActionOutcome>(domClickScript(uid, false))
    expect(locateOnly).toMatchObject({ ok: true, x: 120, y: 210 })
    expect(clicks).toEqual([])

    // dispatchJs = true：派发事件并聚焦
    const clicked = evalScript<DomActionOutcome>(domClickScript(uid, true))
    expect(clicked).toMatchObject({ ok: true, x: 120, y: 210 })
    expect(clicks).toEqual(['mousedown', 'mouseup', 'click'])
    expect(document.activeElement).toBe(btn)

    // 未知 uid
    const unknown = evalScript<DomActionOutcome>(domClickScript('e999', true))
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toContain('e999')

    // 断连元素
    btn.remove()
    const detached = evalScript<DomActionOutcome>(domClickScript(uid, true))
    expect(detached.ok).toBe(false)
    expect(detached.error).toContain(uid)
  })

  it('DO-04 domFillScript 支持 input/textarea、空串清空、select 值与文本匹配、contentEditable，并拒绝 disabled/readOnly/不可填元素', () => {
    document.body.innerHTML = `
      <input id="in-text" type="text" aria-label="Name" value="old" />
      <textarea id="in-area" aria-label="Bio">old bio</textarea>
      <select id="sel" aria-label="Color">
        <option value="r">Red</option>
        <option value="b">Blue Sky</option>
      </select>
      <div id="ce" role="textbox" aria-label="Editor">initial</div>
      <input id="in-dis" type="text" aria-label="DisabledIn" disabled />
      <input id="in-ro" type="text" aria-label="ReadOnlyIn" readonly />
      <button id="btn-nofill">Not Fillable</button>
    `
    const ce = document.getElementById('ce') as HTMLDivElement
    Object.defineProperty(ce, 'isContentEditable', { value: true, configurable: true })

    const snap = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    const uidName = findUid(snap.lines, 'textbox "Name"')
    const uidBio = findUid(snap.lines, 'textbox "Bio"')
    const uidSel = findUid(snap.lines, 'combobox "Color"')
    const uidCe = findUid(snap.lines, 'textbox "Editor"')
    const uidDis = findUid(snap.lines, 'textbox "DisabledIn"')
    const uidRo = findUid(snap.lines, 'textbox "ReadOnlyIn"')
    const uidBtn = findUid(snap.lines, 'button "Not Fillable"')

    const inputEl = document.getElementById('in-text') as HTMLInputElement
    const areaEl = document.getElementById('in-area') as HTMLTextAreaElement
    const selEl = document.getElementById('sel') as HTMLSelectElement

    const evs: string[] = []
    inputEl.addEventListener('input', () => evs.push('input'))
    inputEl.addEventListener('change', () => evs.push('change'))

    // 覆写 input 并派发 input/change
    expect(evalScript<DomActionOutcome>(domFillScript(uidName, 'Alice'))).toEqual({ ok: true })
    expect(inputEl.value).toBe('Alice')
    expect(evs).toEqual(['input', 'change'])

    // 空串清空
    expect(evalScript<DomActionOutcome>(domFillScript(uidName, ''))).toEqual({ ok: true })
    expect(inputEl.value).toBe('')

    // textarea
    expect(evalScript<DomActionOutcome>(domFillScript(uidBio, 'New bio'))).toEqual({ ok: true })
    expect(areaEl.value).toBe('New bio')

    // select 按 value 与按文案匹配
    expect(evalScript<DomActionOutcome>(domFillScript(uidSel, 'b'))).toEqual({ ok: true })
    expect(selEl.value).toBe('b')
    expect(evalScript<DomActionOutcome>(domFillScript(uidSel, 'Red'))).toEqual({ ok: true })
    expect(selEl.value).toBe('r')

    // contentEditable
    expect(evalScript<DomActionOutcome>(domFillScript(uidCe, 'Rich text'))).toEqual({ ok: true })
    expect(ce.textContent).toBe('Rich text')

    // 拒绝 disabled / readOnly / 不可填元素
    const disRes = evalScript<DomActionOutcome>(domFillScript(uidDis, 'x'))
    expect(disRes.ok).toBe(false)
    expect(disRes.error).toContain('disabled or read-only')

    const roRes = evalScript<DomActionOutcome>(domFillScript(uidRo, 'x'))
    expect(roRes.ok).toBe(false)
    expect(roRes.error).toContain('disabled or read-only')

    const btnRes = evalScript<DomActionOutcome>(domFillScript(uidBtn, 'x'))
    expect(btnRes.ok).toBe(false)
    expect(btnRes.error).toContain('cannot be filled')
  })

  it('DO-05 domTypeScript 追加输入、指定 uid/缺省 activeElement、submitKey=Enter 提交表单、拒绝失效 uid 与 disabled/readOnly', () => {
    document.body.innerHTML = `
      <form id="f">
        <input id="q" type="text" aria-label="Query" value="hello" />
        <input id="ro" type="text" aria-label="RO" readonly value="locked" />
      </form>
    `
    const form = document.getElementById('f') as HTMLFormElement
    const q = document.getElementById('q') as HTMLInputElement
    const ro = document.getElementById('ro') as HTMLInputElement
    const requestSubmit = vi.fn()
    form.requestSubmit = requestSubmit

    const snap = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    const uidQ = findUid(snap.lines, 'textbox "Query"')
    const uidRo = findUid(snap.lines, 'textbox "RO"')

    // 指定 uid 追加输入
    expect(evalScript<DomActionOutcome>(domTypeScript(' world', uidQ))).toEqual({ ok: true })
    expect(q.value).toBe('hello world')
    expect(document.activeElement).toBe(q)

    // 缺省 uid 使用 activeElement + submitKey: 'Enter' 触发 form.requestSubmit()
    expect(evalScript<DomActionOutcome>(domTypeScript('!', undefined, 'Enter'))).toEqual({
      ok: true
    })
    expect(q.value).toBe('hello world!')
    expect(requestSubmit).toHaveBeenCalledTimes(1)

    // 失效 uid
    const badUid = evalScript<DomActionOutcome>(domTypeScript('x', 'e999'))
    expect(badUid.ok).toBe(false)

    // disabled / readOnly（指定 uid 与焦点态均拒绝）
    const roByUid = evalScript<DomActionOutcome>(domTypeScript('x', uidRo))
    expect(roByUid.ok).toBe(false)
    expect(roByUid.error).toContain('disabled or read-only')

    ro.focus()
    const roByFocus = evalScript<DomActionOutcome>(domTypeScript('x'))
    expect(roByFocus.ok).toBe(false)
    expect(roByFocus.error).toContain('disabled or read-only')
  })

  it('DO-06 domPressKeyScript 覆盖 Backspace、Enter、Escape 与 KEY_DEFS 映射', () => {
    document.body.innerHTML = `
      <form id="f">
        <input id="in" type="text" value="abc" />
      </form>
    `
    const form = document.getElementById('f') as HTMLFormElement
    const input = document.getElementById('in') as HTMLInputElement
    const requestSubmit = vi.fn()
    form.requestSubmit = requestSubmit
    input.focus()

    // Backspace 删除最后一个字符并触发 input
    const inputSpy = vi.fn()
    input.addEventListener('input', inputSpy)
    expect(evalScript<DomActionOutcome>(domPressKeyScript('Backspace'))).toEqual({ ok: true })
    expect(input.value).toBe('ab')
    expect(inputSpy).toHaveBeenCalledTimes(1)

    // KEY_DEFS 映射（ArrowDown -> key: ArrowDown, code: ArrowDown, keyCode: 40）
    const keydowns: Array<{ key: string; code: string; keyCode: number }> = []
    input.addEventListener('keydown', (e) => {
      keydowns.push({ key: e.key, code: e.code, keyCode: e.keyCode })
    })
    expect(evalScript<DomActionOutcome>(domPressKeyScript('ArrowDown'))).toEqual({ ok: true })
    expect(evalScript<DomActionOutcome>(domPressKeyScript('Space'))).toEqual({ ok: true })
    expect(keydowns).toEqual([
      { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
      { key: ' ', code: 'Space', keyCode: 32 }
    ])

    // Enter 触发表单提交
    expect(evalScript<DomActionOutcome>(domPressKeyScript('Enter'))).toEqual({ ok: true })
    expect(requestSubmit).toHaveBeenCalledTimes(1)

    // Escape 失焦
    expect(document.activeElement).toBe(input)
    expect(evalScript<DomActionOutcome>(domPressKeyScript('Escape'))).toEqual({ ok: true })
    expect(document.activeElement).not.toBe(input)
  })

  it('DO-07 domHoverScript、domScrollScript、domElementRectScript、domWaitForTextScript', () => {
    document.body.innerHTML = `
      <button id="hover-btn">Hover Me</button>
      <div id="box" tabindex="0">Scrollable box with Hello Needle</div>
      <button id="zero-btn">Zero Size</button>
    `
    const hoverBtn = document.getElementById('hover-btn') as HTMLButtonElement
    const box = document.getElementById('box') as HTMLDivElement
    const zeroBtn = document.getElementById('zero-btn') as HTMLButtonElement

    hoverBtn.getBoundingClientRect = () =>
      ({
        left: 10.4,
        top: 20.6,
        width: 50.2,
        height: 30.1,
        right: 60.6,
        bottom: 50.7,
        x: 10.4,
        y: 20.6,
        toJSON: () => ({})
      }) as DOMRect
    zeroBtn.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 0,
        height: 0,
        right: 0,
        bottom: 0,
        x: 0,
        y: 0,
        toJSON: () => ({})
      }) as DOMRect

    const snap = evalScript<DomSnapshotPayload>(DOM_SNAPSHOT_SCRIPT)
    const uidHover = findUid(snap.lines, 'button "Hover Me"')
    const uidBox = findUid(snap.lines, 'Scrollable box')
    const uidZero = findUid(snap.lines, 'button "Zero Size"')

    // domHoverScript
    const hoverEvents: string[] = []
    for (const ev of ['mouseover', 'mouseenter', 'mousemove']) {
      hoverBtn.addEventListener(ev, () => hoverEvents.push(ev))
    }
    expect(evalScript<DomActionOutcome>(domHoverScript(uidHover))).toEqual({ ok: true })
    expect(hoverEvents).toEqual(['mouseover', 'mouseenter', 'mousemove'])

    // domScrollScript：页面级（含方向与负数取绝对值）
    const realWin = getRealWindow()
    const winScrollBy = vi.fn()
    realWin.scrollBy = winScrollBy
    expect(
      evalScript<DomActionOutcome>(domScrollScript({ direction: 'up', amount: -320 }))
    ).toMatchObject({ ok: true })
    expect(winScrollBy).toHaveBeenCalledWith(0, -320)

    expect(
      evalScript<DomActionOutcome>(domScrollScript({ direction: 'left', amount: 150 }))
    ).toMatchObject({ ok: true })
    expect(winScrollBy).toHaveBeenCalledWith(-150, 0)

    // domScrollScript：元素级（fallback scrollTop / scrollLeft）
    box.scrollTop = 10
    box.scrollLeft = 5
    const elScroll = evalScript<{ ok: boolean; scrollX: number; scrollY: number }>(
      domScrollScript({ direction: 'right', amount: 40, uid: uidBox })
    )
    expect(elScroll).toEqual({ ok: true, scrollX: 45, scrollY: 10 })

    // domElementRectScript：正常与零尺寸
    expect(evalScript(domElementRectScript(uidHover))).toEqual({
      ok: true,
      x: 10,
      y: 20,
      width: 51,
      height: 31
    })
    const zeroRect = evalScript<DomActionOutcome>(domElementRectScript(uidZero))
    expect(zeroRect.ok).toBe(false)
    expect(zeroRect.error).toContain('zero visible size')

    // domWaitForTextScript
    expect(evalScript<boolean>(domWaitForTextScript('Hello Needle'))).toBe(true)
    expect(evalScript<boolean>(domWaitForTextScript('Not Here'))).toBe(false)
  })
})

describe('DOM_TELEMETRY_INIT_SCRIPT & 遥测读取（DO-08）', () => {
  it('DO-08 未注入返回 []；幂等注入捕获 console/fetch/XHR；超 200 环形淘汰；读取按倒序（most recent first）返回', async () => {
    // 1. 未注入时返回 []
    expect(evalScript(domReadConsoleScript(50))).toEqual([])
    expect(evalScript(domReadNetworkScript(50))).toEqual([])

    // 准备可控的原始 fetch 与 console 桩，再注入遥测脚本
    const realWin = getRealWindow()
    const origLog = console.log
    const origError = console.error
    console.log = vi.fn()
    console.error = vi.fn()

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input)
      if (url.includes('fail')) throw new Error('boom-fetch')
      return { status: 201 } as Response
    })
    const origFetch = realWin.fetch
    realWin.fetch = mockFetch as unknown as typeof window.fetch

    // Mock XMLHttpRequest 原型避免真实发网
    class FakeXHR extends EventTarget {
      status = 200
      lastOpen: [string, string] | null = null
      open(method: string, url: string): void {
        this.lastOpen = [method, url]
      }
      send(): void {
        this.status = 204
        this.dispatchEvent(new Event('loadend'))
      }
    }
    const OrigXHR = realWin.XMLHttpRequest
    realWin.XMLHttpRequest = FakeXHR as unknown as typeof window.XMLHttpRequest

    try {
      // 2. 注入两次验证幂等（不会重复记录同一条 console/fetch）
      evalScript(DOM_TELEMETRY_INIT_SCRIPT)
      evalScript(DOM_TELEMETRY_INIT_SCRIPT)

      console.log('msg-1')
      console.error('msg-2')

      const consoleItems = evalScript<Array<{ level: string; text: string }>>(
        domReadConsoleScript(10)
      )
      // 倒序（most recent first）且无重复
      expect(consoleItems.map((i) => `${i.level}:${i.text}`)).toEqual(['error:msg-2', 'log:msg-1'])

      // 3. fetch（成功 + 失败）与 XHR 捕获
      await realWin.fetch('https://api.example/ok', { method: 'post' })
      await expect(realWin.fetch('https://api.example/fail')).rejects.toThrow('boom-fetch')

      const xhr = new realWin.XMLHttpRequest()
      xhr.open('put', 'https://api.example/xhr')
      xhr.send()

      const netItems = evalScript<
        Array<{ method: string; url: string; status: number; error?: string }>
      >(domReadNetworkScript(10))
      expect(netItems.map((i) => ({ method: i.method, url: i.url, status: i.status }))).toEqual([
        { method: 'PUT', url: 'https://api.example/xhr', status: 204 },
        { method: 'GET', url: 'https://api.example/fail', status: 0 },
        { method: 'POST', url: 'https://api.example/ok', status: 201 }
      ])
      expect(netItems[1]!.error).toContain('boom-fetch')

      // 4. 超过 200 条环形淘汰，保留最新 200 条且倒序返回
      for (let i = 1; i <= 215; i++) {
        console.log(`ring-${i}`)
      }
      const allConsole = evalScript<Array<{ text: string }>>(domReadConsoleScript(250))
      expect(allConsole.length).toBe(200)
      expect(allConsole[0]!.text).toBe('ring-215')
      expect(allConsole[199]!.text).toBe('ring-16')

      const top3 = evalScript<Array<{ text: string }>>(domReadConsoleScript(3))
      expect(top3.map((i) => i.text)).toEqual(['ring-215', 'ring-214', 'ring-213'])
    } finally {
      console.log = origLog
      console.error = origError
      realWin.fetch = origFetch
      realWin.XMLHttpRequest = OrigXHR
    }
  })
})
