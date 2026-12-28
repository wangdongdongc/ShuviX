/**
 * macAppearance —— macOS 系统强调色解析/派生/注入与 Vibrancy 窗口标记单测（MA-01 ~ MA-25）。
 */
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'

const electronMocks = vi.hoisted(() => ({
  getAccentColor: vi.fn<() => string>(() => '007affff'),
  app: null as unknown as EventEmitter,
  systemPreferences: null as unknown as EventEmitter & {
    getAccentColor: ReturnType<typeof vi.fn<() => string>>
  },
  nativeTheme: null as unknown as EventEmitter
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  const appEmitter = new Emitter()
  const sysPrefsEmitter = Object.assign(new Emitter(), {
    getAccentColor: electronMocks.getAccentColor
  })
  const nativeThemeEmitter = new Emitter()

  electronMocks.app = appEmitter
  electronMocks.systemPreferences = sysPrefsEmitter
  electronMocks.nativeTheme = nativeThemeEmitter

  return {
    app: appEmitter,
    systemPreferences: sysPrefsEmitter,
    nativeTheme: nativeThemeEmitter
  }
})

import {
  attachMacWindowAppearance,
  buildMacAccentCss,
  deriveAccentTokens,
  installMacAppearanceListeners,
  isAppRendererUrl,
  parseMacAccentHex,
  readMacSystemAccentHex,
  refreshAllMacAccentCss,
  resetMacAppearanceForTests
} from '../macAppearance'

const APP_PROD_URL =
  'file:///Applications/ShuviX.app/Contents/Resources/app.asar/out/renderer/index.html'
const VIBRANCY_JS = "document.documentElement.setAttribute('data-mac-vibrancy', 'true')"

const OTHER_BUILTIN_THEMES = [
  'github-dark',
  'dracula',
  'one-dark',
  'catppuccin-mocha',
  'gruvbox-dark',
  'nord',
  'tokyo-night',
  'github-light',
  'one-light',
  'catppuccin-latte',
  'solarized-light'
] as const

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

class FakeWebContents extends EventEmitter {
  url: string
  destroyed = false
  private keySeq = 0
  insertCSS = vi.fn<(css: string) => Promise<string>>(async () => `css-key-${++this.keySeq}`)
  removeInsertedCSS = vi.fn<(key: string) => Promise<void>>(async () => undefined)
  executeJavaScript = vi.fn<(code: string) => Promise<unknown>>(async () => undefined)

  constructor(url = APP_PROD_URL) {
    super()
    this.url = url
  }

  getURL(): string {
    return this.url
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

function createFakeWindow(url = APP_PROD_URL): { win: BrowserWindow; wc: FakeWebContents } {
  const wc = new FakeWebContents(url)
  const win = { webContents: wc } as unknown as BrowserWindow
  return { win, wc }
}

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
const hadRendererUrlEnv = 'ELECTRON_RENDERER_URL' in process.env
const originalRendererUrlEnv = process.env['ELECTRON_RENDERER_URL']

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true
  })
}

async function withUnhandledRejectionCheck(fn: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  try {
    await fn()
    await flushAsync()
    expect(unhandled).toEqual([])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
}

function setRendererUrlEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>
  if (value === undefined) {
    delete env['ELECTRON_RENDERER_URL']
  } else {
    env['ELECTRON_RENDERER_URL'] = value
  }
}

beforeEach(() => {
  setPlatform('darwin')
  setRendererUrlEnv(undefined)
  resetMacAppearanceForTests()
  electronMocks.getAccentColor.mockReset()
  electronMocks.getAccentColor.mockReturnValue('007affff')
})

afterEach(() => {
  resetMacAppearanceForTests()
  electronMocks.app.removeAllListeners()
  electronMocks.systemPreferences.removeAllListeners()
  electronMocks.nativeTheme.removeAllListeners()
  Object.defineProperty(process, 'platform', originalPlatformDescriptor)
  setRendererUrlEnv(hadRendererUrlEnv ? originalRendererUrlEnv : undefined)
})

describe('parseMacAccentHex', () => {
  it('MA-01 色值解析 — 合法格式规范化：6/8 位、带/不带 #、大小写与首尾空白均返回小写 #rrggbb', () => {
    expect(parseMacAccentHex('007aff')).toBe('#007aff')
    expect(parseMacAccentHex('007affff')).toBe('#007aff')
    expect(parseMacAccentHex('a550a780')).toBe('#a550a7')
    expect(parseMacAccentHex('a550a700')).toBe('#a550a7')
    expect(parseMacAccentHex('#007aff')).toBe('#007aff')
    expect(parseMacAccentHex('#a550a780')).toBe('#a550a7')
    expect(parseMacAccentHex('007AFF')).toBe('#007aff')
    expect(parseMacAccentHex('#A550a7FF')).toBe('#a550a7')
    expect(parseMacAccentHex('  007aff  ')).toBe('#007aff')
    expect(parseMacAccentHex('\t#A550A780\n')).toBe('#a550a7')
  })

  it('MA-02 色值解析 — 非法输入返回 null 且不抛错', () => {
    const invalidInputs: Array<string | null | undefined> = [
      null,
      undefined,
      '',
      '   \t\n ',
      'abc',
      '#fff',
      'abcd',
      '#abcd',
      '12345',
      '1234567',
      '123456789',
      'zzzzzz',
      '#007afg',
      '#007affzz',
      '##007aff',
      '#00 7aff',
      '007 aff'
    ]
    for (const input of invalidInputs) {
      expect(() => parseMacAccentHex(input)).not.toThrow()
      expect(parseMacAccentHex(input)).toBeNull()
    }
  })
})

describe('deriveAccentTokens', () => {
  it('MA-03 三件套派生 — 明暗双模式计算准确且满足下游 6 位 hex 契约', () => {
    const blueLight = deriveAccentTokens('007affff', 'light')
    expect(blueLight).toEqual({
      accent: '#007aff',
      hover: '#0069db',
      muted: 'rgba(0, 122, 255, 0.12)'
    })
    expect(blueLight.accent).toMatch(/^#[0-9a-f]{6}$/)
    expect(blueLight.hover).toMatch(/^#[0-9a-f]{6}$/)

    const blueDark = deriveAccentTokens('007affff', 'dark')
    expect(blueDark).toEqual({
      accent: '#007aff',
      hover: '#2e92ff',
      muted: 'rgba(0, 122, 255, 0.16)'
    })
    expect(blueDark.accent).toMatch(/^#[0-9a-f]{6}$/)
    expect(blueDark.hover).toMatch(/^#[0-9a-f]{6}$/)

    const purpleLight = deriveAccentTokens('#a550a7', 'light')
    expect(purpleLight).toEqual({
      accent: '#a550a7',
      hover: '#8e4590',
      muted: 'rgba(165, 80, 167, 0.12)'
    })
    expect(purpleLight.accent).toMatch(/^#[0-9a-f]{6}$/)
    expect(purpleLight.hover).toMatch(/^#[0-9a-f]{6}$/)

    const purpleDark = deriveAccentTokens('#a550a7', 'dark')
    expect(purpleDark).toEqual({
      accent: '#a550a7',
      hover: '#b570b7',
      muted: 'rgba(165, 80, 167, 0.16)'
    })
    expect(purpleDark.accent).toMatch(/^#[0-9a-f]{6}$/)
    expect(purpleDark.hover).toMatch(/^#[0-9a-f]{6}$/)
  })

  it('MA-04 三件套派生 — 边界极值、低通道补零与非法输入抛错', () => {
    expect(deriveAccentTokens('#000000', 'light')).toEqual({
      accent: '#000000',
      hover: '#000000',
      muted: 'rgba(0, 0, 0, 0.12)'
    })
    expect(deriveAccentTokens('#000000', 'dark')).toEqual({
      accent: '#000000',
      hover: '#2e2e2e',
      muted: 'rgba(0, 0, 0, 0.16)'
    })

    expect(deriveAccentTokens('#ffffff', 'light')).toEqual({
      accent: '#ffffff',
      hover: '#dbdbdb',
      muted: 'rgba(255, 255, 255, 0.12)'
    })
    expect(deriveAccentTokens('#ffffff', 'dark')).toEqual({
      accent: '#ffffff',
      hover: '#ffffff',
      muted: 'rgba(255, 255, 255, 0.16)'
    })

    const lowLight = deriveAccentTokens('#010203', 'light')
    expect(lowLight).toEqual({
      accent: '#010203',
      hover: '#010203',
      muted: 'rgba(1, 2, 3, 0.12)'
    })
    expect(lowLight.hover).toMatch(/^#[0-9a-f]{6}$/)

    const lowDark = deriveAccentTokens('#010203', 'dark')
    expect(lowDark).toEqual({
      accent: '#010203',
      hover: '#2f3030',
      muted: 'rgba(1, 2, 3, 0.16)'
    })
    expect(lowDark.hover).toMatch(/^#[0-9a-f]{6}$/)

    expect(deriveAccentTokens('#000509', 'light').hover).toBe('#000408')

    expect(() => deriveAccentTokens('not-a-color', 'light')).toThrow(Error)
    expect(() => deriveAccentTokens('', 'dark')).toThrow(Error)
    expect(() => deriveAccentTokens('#123', 'light')).toThrow(Error)
  })
})

describe('buildMacAccentCss', () => {
  it('MA-05 CSS 构造 — 仅覆盖默认深浅主题且不污染裸 :root 或其他 11 套内置主题', () => {
    const css = buildMacAccentCss('#007aff')
    const blocks = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map((m) => ({
      selector: m[1].trim(),
      body: m[2]
    }))

    expect(blocks).toHaveLength(2)
    expect(blocks.map((b) => b.selector)).toEqual([
      "[data-theme='default-light']",
      "[data-theme='default-dark']"
    ])

    expect(blocks[0].body).toContain('--theme-accent: #007aff;')
    expect(blocks[0].body).toContain('--theme-accent-hover: #0069db;')
    expect(blocks[0].body).toContain('--theme-accent-muted: rgba(0, 122, 255, 0.12);')

    expect(blocks[1].body).toContain('--theme-accent: #007aff;')
    expect(blocks[1].body).toContain('--theme-accent-hover: #2e92ff;')
    expect(blocks[1].body).toContain('--theme-accent-muted: rgba(0, 122, 255, 0.16);')

    for (const block of blocks) {
      expect(block.body).toMatch(/--theme-accent:\s*#[0-9a-f]{6};/)
      expect(block.body).toMatch(/--theme-accent-hover:\s*#[0-9a-f]{6};/)
      expect(block.body).toMatch(/--theme-accent-muted:\s*rgba\([^)]+\);/)
    }

    expect(css).not.toContain(':root')
    for (const themeId of OTHER_BUILTIN_THEMES) {
      expect(css).not.toContain(themeId)
    }
  })
})

describe('isAppRendererUrl', () => {
  it('MA-06 URL 白名单 — 放行生产 renderer/index.html（含 hash/query）与开发态同源 devUrl', () => {
    expect(isAppRendererUrl(APP_PROD_URL, undefined)).toBe(true)
    expect(isAppRendererUrl(`${APP_PROD_URL}#/settings`, undefined)).toBe(true)
    expect(isAppRendererUrl(`${APP_PROD_URL}?window=settings`, undefined)).toBe(true)
    expect(isAppRendererUrl(`${APP_PROD_URL}?tab=general#/settings`, undefined)).toBe(true)

    expect(isAppRendererUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
    expect(
      isAppRendererUrl('http://localhost:5173/index.html?x=1#chat', 'http://localhost:5173')
    ).toBe(true)

    // 省略 devUrl 时读取 process.env.ELECTRON_RENDERER_URL
    expect(isAppRendererUrl('http://localhost:5173/sub')).toBe(false)
    setRendererUrlEnv('http://localhost:5173')
    expect(isAppRendererUrl('http://localhost:5173/sub')).toBe(true)
  })

  it('MA-07 URL 白名单 — 拦截非应用页面、前缀/端口/协议欺骗与 opaque null origin 误匹配', () => {
    const devUrl = 'http://localhost:5173'
    const rejectedUrls = [
      'https://example.com',
      'http://127.0.0.1:8080',
      'devtools://devtools/bundled/inspector.html',
      'about:blank',
      'chrome://settings',
      'data:text/html,<h1>hi</h1>',
      'javascript:void(0)',
      '',
      'not a valid url',
      'http://[bad',
      'file:///etc/passwd',
      'file:///Users/demo/index.html',
      'file:///app/renderer/other.html',
      'http://localhost:5174/',
      'https://localhost:5173/',
      'http://localhost:5173.evil.com/',
      'http://localhost:51730/'
    ]

    for (const url of rejectedUrls) {
      expect(isAppRendererUrl(url, devUrl)).toBe(false)
    }

    // 非特殊协议 devUrl 产生 opaque 'null' origin 时，不得误放行其他 opaque origin URL
    for (const opaqueDevUrl of ['file:///tmp/a', 'data:text/html,dev']) {
      expect(isAppRendererUrl('about:blank', opaqueDevUrl)).toBe(false)
      expect(isAppRendererUrl('data:text/html,x', opaqueDevUrl)).toBe(false)
      expect(isAppRendererUrl('devtools://devtools/bundled/inspector.html', opaqueDevUrl)).toBe(
        false
      )
    }
  })

  it('MA-08 URL 白名单 — 畸形 devUrl 容错回退，不影响合法生产页且拒绝外部页', () => {
    expect(() => isAppRendererUrl(APP_PROD_URL, ':::bad')).not.toThrow()
    expect(isAppRendererUrl(APP_PROD_URL, ':::bad')).toBe(true)
    expect(isAppRendererUrl('https://example.com', ':::bad')).toBe(false)
    expect(isAppRendererUrl('about:blank', ':::bad')).toBe(false)
  })
})

describe('readMacSystemAccentHex', () => {
  it('MA-09 读取系统强调色 — darwin 规范化、异常/非法返 null、非 darwin 不调用 Electron API', () => {
    electronMocks.getAccentColor.mockReturnValueOnce('007affff')
    expect(readMacSystemAccentHex()).toBe('#007aff')
    expect(electronMocks.getAccentColor).toHaveBeenCalledTimes(1)

    electronMocks.getAccentColor.mockReturnValueOnce('not-hex')
    expect(readMacSystemAccentHex()).toBeNull()

    electronMocks.getAccentColor.mockImplementationOnce(() => {
      throw new Error('systemPreferences unavailable')
    })
    expect(readMacSystemAccentHex()).toBeNull()

    electronMocks.getAccentColor.mockClear()
    for (const platform of ['win32', 'linux'] as const) {
      setPlatform(platform)
      expect(readMacSystemAccentHex()).toBeNull()
      expect(electronMocks.getAccentColor).not.toHaveBeenCalled()
    }
  })
})

describe('attachMacWindowAppearance & window lifecycle', () => {
  it('MA-10 Vibrancy 窗口挂载 — dom-ready 设置 data-mac-vibrancy 并注入强调色 CSS', async () => {
    const { win, wc } = createFakeWindow()
    attachMacWindowAppearance(win, { vibrancy: true })

    wc.emit('dom-ready')
    await flushAsync()

    expect(wc.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(wc.executeJavaScript).toHaveBeenCalledWith(VIBRANCY_JS)
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
    expect(wc.insertCSS).toHaveBeenCalledWith(buildMacAccentCss('#007aff'))
  })

  it('MA-11 普通窗口挂载（无 vibrancy）— dom-ready 仅 insertCSS，不调 executeJavaScript', async () => {
    const { win: win1, wc: wc1 } = createFakeWindow()
    const { win: win2, wc: wc2 } = createFakeWindow()

    attachMacWindowAppearance(win1)
    attachMacWindowAppearance(win2, { vibrancy: false })

    wc1.emit('dom-ready')
    wc2.emit('dom-ready')
    await flushAsync()

    expect(wc1.executeJavaScript).not.toHaveBeenCalled()
    expect(wc1.insertCSS).toHaveBeenCalledTimes(1)
    expect(wc2.executeJavaScript).not.toHaveBeenCalled()
    expect(wc2.insertCSS).toHaveBeenCalledTimes(1)
  })

  it('MA-12 同窗口重复挂载幂等且 vibrancy 不降级', async () => {
    const { win, wc } = createFakeWindow()

    attachMacWindowAppearance(win, { vibrancy: true })
    attachMacWindowAppearance(win)
    attachMacWindowAppearance(win, { vibrancy: false })

    expect(wc.listenerCount('dom-ready')).toBe(1)
    expect(wc.listenerCount('destroyed')).toBe(1)

    wc.emit('dom-ready')
    await flushAsync()

    expect(wc.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(wc.executeJavaScript).toHaveBeenCalledWith(VIBRANCY_JS)
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
  })

  it('MA-13 普通窗口升级为 Vibrancy — 未加载 / 已加载应用页 / 已加载外部页三种状态', async () => {
    // ① 未加载页面时先普通后 vibrancy 升级：不立即执行 JS，dom-ready 时生效且仅 1 份监听
    const { win: win1, wc: wc1 } = createFakeWindow('')
    attachMacWindowAppearance(win1)
    attachMacWindowAppearance(win1, { vibrancy: true })

    expect(wc1.executeJavaScript).not.toHaveBeenCalled()
    expect(wc1.listenerCount('dom-ready')).toBe(1)

    wc1.url = APP_PROD_URL
    wc1.emit('dom-ready')
    await flushAsync()

    expect(wc1.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(wc1.executeJavaScript).toHaveBeenCalledWith(VIBRANCY_JS)
    expect(wc1.insertCSS).toHaveBeenCalledTimes(1)

    // ② 已加载应用页时升级：立即调 executeJavaScript
    const { win: win2, wc: wc2 } = createFakeWindow(APP_PROD_URL)
    attachMacWindowAppearance(win2)
    attachMacWindowAppearance(win2, { vibrancy: true })
    await flushAsync()

    expect(wc2.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(wc2.executeJavaScript).toHaveBeenCalledWith(VIBRANCY_JS)

    // ③ 已加载外部页时升级：不调 executeJavaScript
    const { win: win3, wc: wc3 } = createFakeWindow('https://example.com')
    attachMacWindowAppearance(win3)
    attachMacWindowAppearance(win3, { vibrancy: true })
    await flushAsync()

    expect(wc3.executeJavaScript).not.toHaveBeenCalled()
  })

  it('MA-14 窗口重载 / HMR（多次 dom-ready）— 同色重新注入且不移除旧文档 key，之后换色仅移除新 key', async () => {
    const { win, wc } = createFakeWindow()
    attachMacWindowAppearance(win, { vibrancy: true })

    wc.emit('dom-ready')
    await flushAsync()
    expect(wc.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)

    // 同色二次 dom-ready（重载 / HMR）
    wc.emit('dom-ready')
    await flushAsync()
    expect(wc.executeJavaScript).toHaveBeenCalledTimes(2)
    expect(wc.insertCSS).toHaveBeenCalledTimes(2)
    expect(wc.removeInsertedCSS).not.toHaveBeenCalled()

    // 换色刷新，仅移除新文档的 css-key-2，不动旧文档的 css-key-1
    electronMocks.getAccentColor.mockReturnValue('a550a7ff')
    refreshAllMacAccentCss()
    await flushAsync()

    expect(wc.insertCSS).toHaveBeenCalledTimes(3)
    expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(1)
    expect(wc.removeInsertedCSS).toHaveBeenCalledWith('css-key-2')
  })

  it('MA-15 窗口销毁清理与已销毁防卫', async () => {
    // 缺 webContents 或已销毁 webContents 安全无操作
    expect(() => attachMacWindowAppearance({} as BrowserWindow)).not.toThrow()
    const { win: deadWin, wc: deadWc } = createFakeWindow()
    deadWc.destroyed = true
    attachMacWindowAppearance(deadWin, { vibrancy: true })
    expect(deadWc.listenerCount('dom-ready')).toBe(0)
    expect(deadWc.listenerCount('destroyed')).toBe(0)

    // 触发 destroyed 后换色刷新不再操作该 wc
    const { win: win1, wc: wc1 } = createFakeWindow()
    attachMacWindowAppearance(win1)
    wc1.emit('dom-ready')
    await flushAsync()
    wc1.insertCSS.mockClear()
    wc1.removeInsertedCSS.mockClear()

    wc1.destroy()
    electronMocks.getAccentColor.mockReturnValue('a550a7ff')
    refreshAllMacAccentCss()
    await flushAsync()
    expect(wc1.insertCSS).not.toHaveBeenCalled()
    expect(wc1.removeInsertedCSS).not.toHaveBeenCalled()

    // 未触发 destroyed 事件但 isDestroyed() 为 true 时刷新静默清理
    electronMocks.getAccentColor.mockReturnValue('007affff')
    const { win: win2, wc: wc2 } = createFakeWindow()
    attachMacWindowAppearance(win2)
    wc2.emit('dom-ready')
    await flushAsync()
    wc2.insertCSS.mockClear()
    wc2.removeInsertedCSS.mockClear()

    wc2.destroyed = true
    electronMocks.getAccentColor.mockReturnValue('ff3b30ff')
    refreshAllMacAccentCss()
    await flushAsync()
    expect(wc2.insertCSS).not.toHaveBeenCalled()
    expect(wc2.removeInsertedCSS).not.toHaveBeenCalled()

    // 验证已被从 tracked 清理（即使假状态改回 false，也不再被刷新操作）
    wc2.destroyed = false
    electronMocks.getAccentColor.mockReturnValue('34c759ff')
    refreshAllMacAccentCss()
    await flushAsync()
    expect(wc2.insertCSS).not.toHaveBeenCalled()
  })
})

describe('installMacAppearanceListeners & global events', () => {
  it('MA-16 全局监听安装幂等、resetMacAppearanceForTests 正确解绑与自动跟踪新窗口', async () => {
    installMacAppearanceListeners()
    installMacAppearanceListeners()
    installMacAppearanceListeners()

    expect(electronMocks.app.listenerCount('browser-window-created')).toBe(1)
    expect(electronMocks.systemPreferences.listenerCount('accent-color-changed')).toBe(1)
    expect(electronMocks.nativeTheme.listenerCount('updated')).toBe(1)

    // reset 解绑所有全局监听，再安装不叠加
    resetMacAppearanceForTests()
    expect(electronMocks.app.listenerCount('browser-window-created')).toBe(0)
    expect(electronMocks.systemPreferences.listenerCount('accent-color-changed')).toBe(0)
    expect(electronMocks.nativeTheme.listenerCount('updated')).toBe(0)

    installMacAppearanceListeners()
    expect(electronMocks.app.listenerCount('browser-window-created')).toBe(1)
    expect(electronMocks.systemPreferences.listenerCount('accent-color-changed')).toBe(1)
    expect(electronMocks.nativeTheme.listenerCount('updated')).toBe(1)

    // browser-window-created 自动按普通窗口跟踪
    const { win, wc } = createFakeWindow()
    electronMocks.app.emit('browser-window-created', {}, win)
    wc.emit('dom-ready')
    await flushAsync()

    expect(wc.executeJavaScript).not.toHaveBeenCalled()
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
    expect(wc.insertCSS).toHaveBeenCalledWith(buildMacAccentCss('#007aff'))
  })

  it('MA-17 accent-color-changed 动态刷新多窗口并移除各自上一代 CSS key', async () => {
    installMacAppearanceListeners()
    const { win: winA, wc: wcA } = createFakeWindow()
    const { win: winB, wc: wcB } = createFakeWindow()
    attachMacWindowAppearance(winA, { vibrancy: true })
    attachMacWindowAppearance(winB)

    wcA.emit('dom-ready')
    wcB.emit('dom-ready')
    await flushAsync()
    expect(wcA.insertCSS).toHaveBeenCalledTimes(1)
    expect(wcB.insertCSS).toHaveBeenCalledTimes(1)

    // 第一次换色
    electronMocks.getAccentColor.mockReturnValue('a550a7ff')
    electronMocks.systemPreferences.emit('accent-color-changed')
    await flushAsync()

    const purpleCss = buildMacAccentCss('#a550a7')
    expect(wcA.insertCSS).toHaveBeenLastCalledWith(purpleCss)
    expect(wcB.insertCSS).toHaveBeenLastCalledWith(purpleCss)
    expect(wcA.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')
    expect(wcB.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')

    // 第二次换色：移除上一代 css-key-2
    electronMocks.getAccentColor.mockReturnValue('ff3b30ff')
    electronMocks.systemPreferences.emit('accent-color-changed')
    await flushAsync()

    const redCss = buildMacAccentCss('#ff3b30')
    expect(wcA.insertCSS).toHaveBeenLastCalledWith(redCss)
    expect(wcB.insertCSS).toHaveBeenLastCalledWith(redCss)
    expect(wcA.removeInsertedCSS).toHaveBeenLastCalledWith('css-key-2')
    expect(wcB.removeInsertedCSS).toHaveBeenLastCalledWith('css-key-2')
  })

  it('MA-18 nativeTheme.updated 刷新与同色去重', async () => {
    installMacAppearanceListeners()
    const { win, wc } = createFakeWindow()
    attachMacWindowAppearance(win)

    wc.emit('dom-ready')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)

    // 同色触发 nativeTheme.updated 不重复注入或移除
    electronMocks.nativeTheme.emit('updated')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
    expect(wc.removeInsertedCSS).not.toHaveBeenCalled()

    // 伴随色值变化时更新并清理旧 key
    electronMocks.getAccentColor.mockReturnValue('34c759ff')
    electronMocks.nativeTheme.emit('updated')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(2)
    expect(wc.insertCSS).toHaveBeenLastCalledWith(buildMacAccentCss('#34c759'))
    expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(1)
    expect(wc.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')

    // 再次同色触发不重复操作
    electronMocks.nativeTheme.emit('updated')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(2)
    expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(1)
  })

  it('MA-19 强调色从有效变为无效或抛错时清理旧 CSS，再次刷新不重复移除', async () => {
    // 子场景 A：返回非法色值
    const { win: winA, wc: wcA } = createFakeWindow()
    attachMacWindowAppearance(winA)
    wcA.emit('dom-ready')
    await flushAsync()
    expect(wcA.insertCSS).toHaveBeenCalledTimes(1)

    electronMocks.getAccentColor.mockReturnValue('invalid')
    refreshAllMacAccentCss()
    await flushAsync()
    expect(wcA.insertCSS).toHaveBeenCalledTimes(1)
    expect(wcA.removeInsertedCSS).toHaveBeenCalledTimes(1)
    expect(wcA.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')

    refreshAllMacAccentCss()
    await flushAsync()
    expect(wcA.removeInsertedCSS).toHaveBeenCalledTimes(1)

    // 子场景 B：getAccentColor 抛错
    resetMacAppearanceForTests()
    electronMocks.getAccentColor.mockReturnValue('007affff')
    const { win: winB, wc: wcB } = createFakeWindow()
    attachMacWindowAppearance(winB)
    wcB.emit('dom-ready')
    await flushAsync()
    expect(wcB.insertCSS).toHaveBeenCalledTimes(1)

    electronMocks.getAccentColor.mockImplementation(() => {
      throw new Error('boom')
    })
    refreshAllMacAccentCss()
    await flushAsync()
    expect(wcB.insertCSS).toHaveBeenCalledTimes(1)
    expect(wcB.removeInsertedCSS).toHaveBeenCalledTimes(1)
    expect(wcB.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')

    refreshAllMacAccentCss()
    await flushAsync()
    expect(wcB.removeInsertedCSS).toHaveBeenCalledTimes(1)
  })

  it('MA-20 外部页面与导航切走的安全隔离', async () => {
    for (const nonAppUrl of [
      'https://example.com',
      'devtools://devtools/bundled/inspector.html',
      'about:blank'
    ]) {
      const { win, wc } = createFakeWindow(nonAppUrl)
      attachMacWindowAppearance(win, { vibrancy: true })
      wc.emit('dom-ready')
      await flushAsync()
      expect(wc.executeJavaScript).not.toHaveBeenCalled()
      expect(wc.insertCSS).not.toHaveBeenCalled()
    }

    // 原应用窗口导航到外部页后，换色跳过该窗口，另一应用窗口正常更新
    const { win: winNavAway, wc: wcNavAway } = createFakeWindow()
    const { win: winStay, wc: wcStay } = createFakeWindow()
    attachMacWindowAppearance(winNavAway)
    attachMacWindowAppearance(winStay)

    wcNavAway.emit('dom-ready')
    wcStay.emit('dom-ready')
    await flushAsync()
    wcNavAway.insertCSS.mockClear()
    wcNavAway.removeInsertedCSS.mockClear()

    wcNavAway.url = 'https://example.com/outside'
    electronMocks.getAccentColor.mockReturnValue('a550a7ff')
    refreshAllMacAccentCss()
    await flushAsync()

    expect(wcNavAway.insertCSS).not.toHaveBeenCalled()
    expect(wcNavAway.removeInsertedCSS).not.toHaveBeenCalled()
    expect(wcStay.insertCSS).toHaveBeenCalledTimes(2)
    expect(wcStay.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')
  })

  it('MA-21 非 macOS 平台（win32/linux）全路径无操作，切回 darwin 后恢复正常', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      setPlatform(platform)
      const { win, wc } = createFakeWindow()

      expect(readMacSystemAccentHex()).toBeNull()
      expect(() => attachMacWindowAppearance(win, { vibrancy: true })).not.toThrow()
      expect(() => installMacAppearanceListeners()).not.toThrow()
      expect(() => refreshAllMacAccentCss()).not.toThrow()

      expect(wc.listenerCount('dom-ready')).toBe(0)
      expect(wc.listenerCount('destroyed')).toBe(0)
      expect(electronMocks.app.listenerCount('browser-window-created')).toBe(0)
      expect(electronMocks.systemPreferences.listenerCount('accent-color-changed')).toBe(0)
      expect(electronMocks.nativeTheme.listenerCount('updated')).toBe(0)
      expect(electronMocks.getAccentColor).not.toHaveBeenCalled()
      expect(wc.insertCSS).not.toHaveBeenCalled()
      expect(wc.executeJavaScript).not.toHaveBeenCalled()
    }

    // 切回 darwin 后仍可正常安装并生效
    setPlatform('darwin')
    installMacAppearanceListeners()
    expect(electronMocks.app.listenerCount('browser-window-created')).toBe(1)
    expect(electronMocks.systemPreferences.listenerCount('accent-color-changed')).toBe(1)
    expect(electronMocks.nativeTheme.listenerCount('updated')).toBe(1)

    const { win, wc } = createFakeWindow()
    electronMocks.app.emit('browser-window-created', {}, win)
    wc.emit('dom-ready')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
  })
})

describe('async error resilience & concurrency races', () => {
  it('MA-22 insertCSS 拒绝容错、单窗隔离与 prevKey 保留', async () => {
    await withUnhandledRejectionCheck(async () => {
      // 单窗隔离：窗口 A insertCSS 失败不影响窗口 B
      const { win: winA, wc: wcA } = createFakeWindow()
      const { win: winB, wc: wcB } = createFakeWindow()
      wcA.insertCSS.mockImplementationOnce(() => Promise.reject(new Error('insert failed on A')))

      attachMacWindowAppearance(winA)
      attachMacWindowAppearance(winB)
      wcA.emit('dom-ready')
      wcB.emit('dom-ready')
      await flushAsync()

      expect(wcB.insertCSS).toHaveBeenCalledTimes(1)
      expect(wcB.insertCSS).toHaveBeenCalledWith(buildMacAccentCss('#007aff'))

      // prevKey 保留：窗口 C 已有 css-key-1，换色时 insertCSS 失败后恢复再刷新成功，仍移除 css-key-1
      const { win: winC, wc: wcC } = createFakeWindow()
      attachMacWindowAppearance(winC)
      wcC.emit('dom-ready')
      await flushAsync()
      expect(wcC.insertCSS).toHaveBeenCalledTimes(1)

      electronMocks.getAccentColor.mockReturnValue('a550a7ff')
      wcC.insertCSS.mockImplementationOnce(() => Promise.reject(new Error('transient insert fail')))
      refreshAllMacAccentCss()
      await flushAsync()
      expect(wcC.removeInsertedCSS).not.toHaveBeenCalled()

      // 恢复后再次刷新（同目标色 a550a7ff 也能重试成功），必须清理旧的 css-key-1
      refreshAllMacAccentCss()
      await flushAsync()
      expect(wcC.insertCSS).toHaveBeenCalledTimes(3)
      expect(wcC.removeInsertedCSS).toHaveBeenCalledTimes(1)
      expect(wcC.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')
    })
  })

  it('MA-23 removeInsertedCSS 拒绝容错且新 cssKey 仍被记录', async () => {
    await withUnhandledRejectionCheck(async () => {
      const { win, wc } = createFakeWindow()
      attachMacWindowAppearance(win)
      wc.emit('dom-ready')
      await flushAsync()

      wc.removeInsertedCSS.mockImplementationOnce(() =>
        Promise.reject(new Error('remove css-key-1 failed'))
      )
      electronMocks.getAccentColor.mockReturnValue('a550a7ff')
      refreshAllMacAccentCss()
      await flushAsync()

      expect(wc.removeInsertedCSS).toHaveBeenCalledWith('css-key-1')

      // 再次换色，验证上一轮的 css-key-2 被正确记录并传入 removeInsertedCSS
      electronMocks.getAccentColor.mockReturnValue('ff3b30ff')
      refreshAllMacAccentCss()
      await flushAsync()

      expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(2)
      expect(wc.removeInsertedCSS).toHaveBeenLastCalledWith('css-key-2')
    })
  })

  it('MA-24 executeJavaScript 拒绝容错（dom-ready 与升级路径），不阻断同次 insertCSS', async () => {
    await withUnhandledRejectionCheck(async () => {
      // dom-ready 路径
      const { win: win1, wc: wc1 } = createFakeWindow()
      wc1.executeJavaScript.mockImplementationOnce(() =>
        Promise.reject(new Error('dom-ready js failed'))
      )
      attachMacWindowAppearance(win1, { vibrancy: true })
      wc1.emit('dom-ready')
      await flushAsync()

      expect(wc1.executeJavaScript).toHaveBeenCalledTimes(1)
      expect(wc1.insertCSS).toHaveBeenCalledTimes(1)
      expect(wc1.insertCSS).toHaveBeenCalledWith(buildMacAccentCss('#007aff'))

      // 升级路径（已加载应用页时由普通窗口升级为 vibrancy）
      const { win: win2, wc: wc2 } = createFakeWindow(APP_PROD_URL)
      wc2.executeJavaScript.mockImplementationOnce(() =>
        Promise.reject(new Error('upgrade js failed'))
      )
      attachMacWindowAppearance(win2)
      attachMacWindowAppearance(win2, { vibrancy: true })
      await flushAsync()

      expect(wc2.executeJavaScript).toHaveBeenCalledTimes(1)
    })
  })

  it('MA-25(a) 异步 insertCSS 在途期间窗口销毁后 resolve：不调 removeInsertedCSS 且无未处理拒绝', async () => {
    await withUnhandledRejectionCheck(async () => {
      const { win, wc } = createFakeWindow()
      const deferred = createDeferred<string>()
      wc.insertCSS.mockImplementationOnce(() => deferred.promise)

      attachMacWindowAppearance(win)
      wc.emit('dom-ready')
      expect(wc.insertCSS).toHaveBeenCalledTimes(1)

      wc.destroy()
      deferred.resolve('key-after-destroy')
      await flushAsync()

      expect(wc.removeInsertedCSS).not.toHaveBeenCalled()
    })
  })

  it('MA-25(b) 同色并发刷新：前一次 insertCSS 仍在途时只发 1 次 insertCSS', async () => {
    const { win, wc } = createFakeWindow()
    const deferred = createDeferred<string>()
    wc.insertCSS.mockImplementationOnce(() => deferred.promise)

    attachMacWindowAppearance(win)
    wc.emit('dom-ready')
    refreshAllMacAccentCss()
    refreshAllMacAccentCss()

    expect(wc.insertCSS).toHaveBeenCalledTimes(1)

    deferred.resolve('key-single')
    await flushAsync()
    expect(wc.insertCSS).toHaveBeenCalledTimes(1)
    expect(wc.removeInsertedCSS).not.toHaveBeenCalled()
  })

  it('MA-25(c) 异色并发乱序：后发先至获 keyB，过期 keyA 立即被 removeInsertedCSS 回收且最终保留 keyB', async () => {
    await withUnhandledRejectionCheck(async () => {
      const { win, wc } = createFakeWindow()
      const deferredA = createDeferred<string>()
      const deferredB = createDeferred<string>()

      wc.insertCSS
        .mockImplementationOnce(() => deferredA.promise)
        .mockImplementationOnce(() => deferredB.promise)
        .mockImplementationOnce(async () => 'keyC')

      attachMacWindowAppearance(win)

      // 发起色 A（挂起）
      electronMocks.getAccentColor.mockReturnValue('007affff')
      wc.emit('dom-ready')
      expect(wc.insertCSS).toHaveBeenCalledTimes(1)

      // 未等 A 返回即换色 B 并发刷新（挂起）
      electronMocks.getAccentColor.mockReturnValue('a550a7ff')
      refreshAllMacAccentCss()
      expect(wc.insertCSS).toHaveBeenCalledTimes(2)

      // B 先 resolve 获 keyB
      deferredB.resolve('keyB')
      await flushAsync()
      expect(wc.removeInsertedCSS).not.toHaveBeenCalled()

      // 随后过期 A resolve 获 keyA：必须立刻回收 keyA
      deferredA.resolve('keyA')
      await flushAsync()
      expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(1)
      expect(wc.removeInsertedCSS).toHaveBeenCalledWith('keyA')

      // 再换色 C 验证当前生效保留的是 keyB（会移除 keyB 而非 keyA）
      electronMocks.getAccentColor.mockReturnValue('ff3b30ff')
      refreshAllMacAccentCss()
      await flushAsync()
      expect(wc.removeInsertedCSS).toHaveBeenCalledTimes(2)
      expect(wc.removeInsertedCSS).toHaveBeenLastCalledWith('keyB')
    })
  })
})
