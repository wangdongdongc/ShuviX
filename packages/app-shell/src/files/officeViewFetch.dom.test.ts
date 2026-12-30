// @vitest-environment jsdom
/**
 * OfficeView 流式自取（useMediaUrl + fetch）与兼容 base64 分支 DOM 单测（任务 A，jsdom）。
 *
 *  - OF-01 有 dataBase64 时不 fetch、不解析 URL，直接解码渲染进 Shadow DOM
 *  - OF-02 无 dataBase64 时经 MediaUrlProvider + fetch 拉字节渲染 docx / sheet
 *  - OF-03 fetch 挂起时只出 spinner，renderAsync 尚未调用
 *  - OF-04 切 path 取消前一次 fetch 且迟到响应不覆盖新结果（核心竞态）
 *  - OF-05 卸载取消 in-flight fetch 且无 unhandled rejection
 *  - OF-06 fetch !ok / reject 网络错误均落错误占位且不无限转圈；!ok 不读 arrayBuffer
 *  - OF-07 reloadKey 变化重 fetch 并 abort 旧请求
 *  - OF-08 远端在途切到 dataBase64：abort 旧请求、立即渲染 base64、旧迟到响应不覆盖
 *
 * 文件是 .ts（app-shell 单测只收 *.test.ts），一律 createElement 不写 JSX。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { ResolveMediaUrl } from '@shuvix/chat-ui'

// 用 automock 而非 manual factory：切 path / inline 切换会让 DocxView 并发触发两次 import('docx-preview')，
// Vitest 4 manual mock 的共享 callstack 在并发 import 下会穿透到真库；automock 走 cachedRequest 可并发去重。
vi.mock('docx-preview')
vi.mock('xlsx', () => ({
  read: vi.fn(() => ({
    SheetNames: ['Sheet1'],
    Sheets: { Sheet1: { '!ref': 'A1:B2' } }
  })),
  utils: {
    decode_range: (ref: string) =>
      ref ? { s: { r: 0, c: 0 }, e: { r: 1, c: 1 } } : { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } },
    sheet_to_json: () => [
      ['cellA', 'cellB'],
      ['cellC', 'cellD']
    ]
  }
}))

import { renderAsync as rawRenderAsync } from 'docx-preview'
import { read as rawXlsxRead } from 'xlsx'

const renderAsyncMock = rawRenderAsync as unknown as Mock
const xlsxReadMock = rawXlsxRead as unknown as Mock

import { MediaUrlProvider } from '@shuvix/chat-ui'
import { OfficeView } from './OfficeView'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

interface Props {
  officeKind: 'docx' | 'sheet'
  dataBase64?: string
  path?: string
  sessionId?: string
  reloadKey?: number
}

let container: HTMLDivElement
let root: Root

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function okRes(bytes: Uint8Array): {
  ok: boolean
  status: number
  arrayBuffer: () => Promise<ArrayBuffer>
} {
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => bytes.slice().buffer
  }
}

function shadowText(): string {
  for (const el of Array.from(container.querySelectorAll('div'))) {
    if (el.shadowRoot) return el.shadowRoot.textContent ?? ''
  }
  return ''
}

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

function render(props: Props, resolver: ResolveMediaUrl): void {
  act(() => {
    root.render(
      createElement(MediaUrlProvider, { value: resolver }, createElement(OfficeView, props))
    )
  })
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  vi.clearAllMocks()
  renderAsyncMock.mockImplementation(async (data: Uint8Array, mount: HTMLElement) => {
    mount.textContent = 'docx:' + Array.from(data).join(',')
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('OfficeView fetch 流式自取与取消', () => {
  it('OF-01 有 dataBase64 时不 fetch 不调 resolver，直接 base64 解码渲染', async () => {
    const bytes = [80, 75, 3, 4]
    const b64 = Buffer.from(bytes).toString('base64')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const resolver = vi.fn(({ path }: { path: string }) => ({ url: 'https://media.test' + path }))
    render({ officeKind: 'docx', dataBase64: b64, path: '/a.docx', sessionId: 's1' }, resolver)
    await flush()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(resolver).not.toHaveBeenCalled()
    expect(renderAsyncMock).toHaveBeenCalledTimes(1)
    const arg = renderAsyncMock.mock.calls[0][0]
    expect(Array.from(arg)).toEqual(bytes)
    expect(shadowText()).toContain('docx:80,75,3,4')
    expect(container.textContent).not.toContain(en.panel.preview.error)
  })

  it('OF-02 无 dataBase64 时经 useMediaUrl + fetch 拉取并渲染（docx 与 sheet）', async () => {
    const bytes = new Uint8Array([10, 20, 30, 40])
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => okRes(bytes))
    vi.stubGlobal('fetch', fetchMock)
    const resolver: ResolveMediaUrl = ({ path }) => ({ url: 'https://media.test' + path })

    render({ officeKind: 'docx', path: '/remote/a.docx', sessionId: 's1' }, resolver)
    await flush()

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://media.test/remote/a.docx')
    expect(fetchMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(renderAsyncMock).toHaveBeenCalledTimes(1)
    expect(Array.from(renderAsyncMock.mock.calls[0][0])).toEqual([10, 20, 30, 40])
    expect(container.textContent).not.toContain(en.panel.preview.error)
    expect(container.querySelector('.animate-spin')).toBeNull()

    // sheet 分支（换 key 重挂载）
    act(() => {
      root.render(
        createElement(
          MediaUrlProvider,
          { value: resolver },
          createElement(OfficeView, {
            key: 'sheet',
            officeKind: 'sheet',
            path: '/remote/b.xlsx',
            sessionId: 's1'
          })
        )
      )
    })
    await flush()
    expect(xlsxReadMock).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('cellA')
  })

  it('OF-03 fetch 挂起时显示 spinner 且 renderAsync 尚未调用', async () => {
    const pending = deferred<ReturnType<typeof okRes>>()
    const fetchMock = vi.fn(() => pending.promise)
    vi.stubGlobal('fetch', fetchMock)
    render({ officeKind: 'docx', path: '/slow.docx', sessionId: 's1' }, ({ path }) => ({
      url: 'https://media.test' + path
    }))
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(renderAsyncMock).not.toHaveBeenCalled()
    expect(container.textContent).not.toContain(en.panel.preview.error)
  })

  it('OF-04 切换 path abort 前一个 fetch，迟到响应不覆盖新结果', async () => {
    const A_BYTES = new Uint8Array([1, 1, 1, 1])
    const B_BYTES = new Uint8Array([2, 2, 2, 2])
    const dA = deferred<ReturnType<typeof okRes>>()
    const dB = deferred<ReturnType<typeof okRes>>()
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      return url.includes('/a.docx') ? dA.promise : dB.promise
    })
    vi.stubGlobal('fetch', fetchMock)
    const resolver: ResolveMediaUrl = ({ path }) => ({ url: 'https://media.test' + path })

    render({ officeKind: 'docx', path: '/a.docx', sessionId: 's1' }, resolver)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    render({ officeKind: 'docx', path: '/b.docx', sessionId: 's1' }, resolver)
    await flush(5)
    // useMediaUrl 切 path 首帧仍回旧 url 会多发一次旧 URL 请求并立即 abort，因此只钉：
    // 最后一次 fetch 是 B 的 URL 且其 signal 未 abort；此前所有请求的 signal 均已 abort
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]).toBe(
      'https://media.test/b.docx'
    )
    expect(signals[signals.length - 1].aborted).toBe(false)
    for (const s of signals.slice(0, -1)) expect(s.aborted).toBe(true)

    await act(async () => {
      dB.resolve(okRes(B_BYTES))
    })
    await flush(10)
    expect(renderAsyncMock).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.any(HTMLElement),
      expect.any(HTMLElement)
    )
    expect(shadowText()).toContain('docx:2,2,2,2')

    await act(async () => {
      dA.resolve(okRes(A_BYTES))
    })
    await flush(12)
    for (const call of renderAsyncMock.mock.calls) {
      expect(Array.from(call[0])).toEqual([2, 2, 2, 2])
    }
    expect(shadowText()).toContain('docx:2,2,2,2')
  })

  it('OF-05 卸载取消 in-flight fetch，随后 resolve / reject 均无 unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      unhandled.push(e)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const d = deferred<ReturnType<typeof okRes>>()
      let capturedSignal: AbortSignal | undefined
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined
        return d.promise
      })
      vi.stubGlobal('fetch', fetchMock)
      render({ officeKind: 'docx', path: '/u.docx', sessionId: 's1' }, ({ path }) => ({
        url: 'https://media.test' + path
      }))
      await flush()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      act(() => root.unmount())
      expect(capturedSignal?.aborted).toBe(true)

      await act(async () => {
        d.resolve(okRes(new Uint8Array([9])))
      })
      await flush(10)
      expect(renderAsyncMock).not.toHaveBeenCalled()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('OF-06 fetch !ok 与 reject 网络错误均落错误占位，!ok 不读 arrayBuffer', async () => {
    const arrayBuffer = vi.fn()
    const fetch404 = vi.fn(async () => ({ ok: false, status: 404, arrayBuffer }))
    vi.stubGlobal('fetch', fetch404)
    const resolver: ResolveMediaUrl = ({ path }) => ({ url: 'https://media.test' + path })
    render({ officeKind: 'docx', path: '/404.docx', sessionId: 's1' }, resolver)
    await flush()
    expect(container.textContent).toContain(en.panel.preview.error)
    expect(container.textContent).toContain('HTTP 404')
    expect(arrayBuffer).not.toHaveBeenCalled()
    expect(container.querySelector('.animate-spin')).toBeNull()

    const fetchErr = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchErr)
    act(() => {
      root.render(
        createElement(
          MediaUrlProvider,
          { value: resolver },
          createElement(OfficeView, {
            key: 'neterr',
            officeKind: 'docx',
            path: '/err.docx',
            sessionId: 's1'
          })
        )
      )
    })
    await flush()
    expect(container.textContent).toContain(en.panel.preview.error)
    expect(container.textContent).toContain('network down')
    expect(container.querySelector('.animate-spin')).toBeNull()
  })

  it('OF-07 reloadKey 变化触发第 2 次 fetch 并 abort 第 1 次 signal', async () => {
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal)
      return okRes(new Uint8Array([7, 7]))
    })
    vi.stubGlobal('fetch', fetchMock)
    const resolver: ResolveMediaUrl = ({ path }) => ({ url: 'https://media.test' + path })
    render({ officeKind: 'docx', path: '/r.docx', sessionId: 's1', reloadKey: 0 }, resolver)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(signals[0].aborted).toBe(false)

    render({ officeKind: 'docx', path: '/r.docx', sessionId: 's1', reloadKey: 1 }, resolver)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
  })

  it('OF-08 远端在途切到 dataBase64：abort 在途请求、立即渲染 base64，旧迟到响应不覆盖', async () => {
    const pending = deferred<ReturnType<typeof okRes>>()
    let capturedSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined
      return pending.promise
    })
    vi.stubGlobal('fetch', fetchMock)
    const resolver: ResolveMediaUrl = ({ path }) => ({ url: 'https://media.test' + path })

    render({ officeKind: 'docx', path: '/sw.docx', sessionId: 's1' }, resolver)
    await flush()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const inlineBytes = [80, 75, 3, 4]
    const b64 = Buffer.from(inlineBytes).toString('base64')
    render({ officeKind: 'docx', path: '/sw.docx', sessionId: 's1', dataBase64: b64 }, resolver)
    await flush()
    expect(capturedSignal?.aborted).toBe(true)
    expect(shadowText()).toContain('docx:80,75,3,4')

    await act(async () => {
      pending.resolve(okRes(new Uint8Array([99, 99, 99])))
    })
    await flush(10)
    const last = renderAsyncMock.mock.calls[renderAsyncMock.mock.calls.length - 1]
    expect(Array.from(last[0])).toEqual(inlineBytes)
    expect(shadowText()).toContain('docx:80,75,3,4')
  })
})
