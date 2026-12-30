// @vitest-environment jsdom
/**
 * FilePreview 图片与 Office 流式分支 DOM 单测（任务 A：#4 文件预览流式化，jsdom）。
 *
 *  - FP-01 无 dataBase64 图片走 MediaUrlProvider 流式 URL，且带 &v=<reloadKey>-<size> 缓存击穿
 *  - FP-02 URL 无 query 用 ?v= 拼接；URL 未就绪显示 loading 占位
 *  - FP-03 / FP-04 dataBase64 存在（含空字符串）走 data: 分支且 enabled=false 不解析 URL、不 fetch
 *  - FP-05 files.changed 重读后 v 参数从 0-<size> 变为 1-<size>
 *  - FP-06 Office 分支把 path / sessionId / dataBase64 / officeKind / reloadKey 传给 OfficeView
 *
 * 文件是 .ts（app-shell 单测只收 *.test.ts），一律 createElement 不写 JSX。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type { SessionChannelApi } from '@shuvix/chat-protocol/chatApi'
import type { FileReadResult } from '@shuvix/chat-protocol/types/filePreview'

interface OfficeProps {
  path?: string
  sessionId?: string
  dataBase64?: string
  officeKind: 'docx' | 'sheet'
  reloadKey?: number
}

const h = vi.hoisted(() => ({
  readMock: vi.fn(),
  appEventCbs: new Map<string, (e: { paths?: string[] }) => void>(),
  officePropsLog: [] as Array<Record<string, unknown>>
}))

vi.mock('@shuvix/chat-ui', async (importOriginal) => {
  const React = await import('react')
  const orig = await importOriginal<typeof import('@shuvix/chat-ui')>()
  return {
    ...orig,
    CodeView: (props: { content: string; ext: string }) =>
      React.createElement('div', { 'data-code-view': props.ext }, props.content),
    useAppEvent: (type: string, cb: (e: { paths?: string[] }) => void) => {
      h.appEventCbs.set(type, cb)
    }
  }
})

vi.mock('../notebook/LivePreviewEditor', async () => {
  const React = await import('react')
  return {
    LivePreviewEditor: (props: { initialContent: string }) =>
      React.createElement('div', { 'data-md-view': '' }, props.initialContent)
  }
})

vi.mock('./OfficeView', async () => {
  const React = await import('react')
  return {
    SHEET_CONFIRM_BYTES: 2 * 1024 * 1024,
    DOCX_CONFIRM_BYTES: 5 * 1024 * 1024,
    OfficeView: (props: OfficeProps) => {
      h.officePropsLog.push(props as unknown as Record<string, unknown>)
      return React.createElement('div', { 'data-office-stub': '' }) as ReactNode
    }
  }
})

import { MediaUrlProvider, setSessionChannelApi } from '@shuvix/chat-ui'
import { FilePreview } from './FilePreview'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const API = {
  files: {
    read: (params: { sessionId: string; path: string }) => h.readMock(params),
    watch: async () => {},
    unwatch: async () => {}
  },
  events: { subscribe: () => () => {} }
} as unknown as SessionChannelApi

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })
  }
}

async function renderPreview(
  resolver: Parameters<typeof MediaUrlProvider>[0]['value'],
  path = '/remote/a.png'
): Promise<void> {
  act(() => {
    root.render(
      createElement(
        MediaUrlProvider,
        { value: resolver },
        createElement(FilePreview, { path, sessionId: 's1' })
      )
    )
  })
  await flush()
}

const img = (): HTMLImageElement | null => container.querySelector('img')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
  setSessionChannelApi(API)
})

beforeEach(() => {
  vi.clearAllMocks()
  h.appEventCbs.clear()
  h.officePropsLog.length = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('FilePreview 流式图片与 Office 分支', () => {
  it('FP-01 无 dataBase64 图片走流式 URL 并拼 &v=0-12345，query 参数不重复不串味', async () => {
    h.readMock.mockResolvedValue({
      kind: 'image',
      path: '/remote/a.png',
      mimeType: 'image/png',
      size: 12345,
      ext: '.png',
      pixelWidth: 800,
      pixelHeight: 600
    } satisfies FileReadResult)
    const resolver = vi.fn(({ path }: { path: string }) => ({
      url: `shuvix-preview://load/?session=s1&path=${encodeURIComponent(path)}`
    }))
    await renderPreview(resolver)
    const el = img()
    expect(el).not.toBeNull()
    const src = el!.getAttribute('src')!
    expect(src).not.toMatch(/^data:/)
    expect(src.startsWith('shuvix-preview://load/?session=s1&path=%2Fremote%2Fa.png')).toBe(true)
    expect(src.endsWith('&v=0-12345')).toBe(true)
    const u = new URL(src)
    expect(u.searchParams.get('path')).toBe('/remote/a.png')
    expect(u.searchParams.get('session')).toBe('s1')
    expect(u.searchParams.getAll('path')).toHaveLength(1)
    expect(u.searchParams.get('v')).toBe('0-12345')
    expect(resolver).toHaveBeenCalledWith({
      sessionId: 's1',
      path: '/remote/a.png',
      mimeType: 'image/png'
    })
  })

  it('FP-02 URL 不含 query 用 ?v= 拼接；pending Promise 期间显示 spinner 无 img', async () => {
    h.readMock.mockResolvedValue({
      kind: 'image',
      path: '/remote/a.png',
      mimeType: 'image/png',
      size: 2048,
      ext: '.png',
      pixelWidth: 800,
      pixelHeight: 600
    } satisfies FileReadResult)
    await renderPreview(() => ({ url: 'https://host/stream' }))
    expect(img()?.getAttribute('src')).toBe('https://host/stream?v=0-2048')

    // pending Promise：未就绪时只有 spinner
    act(() => root.unmount())
    root = createRoot(container)
    let resolveUrl: ((v: { url: string }) => void) | undefined
    const pending = new Promise<{ url: string }>((r) => {
      resolveUrl = r
    })
    await renderPreview(() => pending)
    expect(img()).toBeNull()
    expect(container.querySelector('.animate-spin')).not.toBeNull()

    await act(async () => {
      resolveUrl?.({ url: 'https://host/stream' })
    })
    await flush()
    expect(img()?.getAttribute('src')).toBe('https://host/stream?v=0-2048')
  })

  it('FP-03 dataBase64 提供时走 base64 分支，resolver 0 次调用且不 fetch', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    h.readMock.mockResolvedValue({
      kind: 'image',
      path: '/remote/a.png',
      mimeType: 'image/png',
      size: 5,
      ext: '.png',
      dataBase64: 'aGVsbG8=',
      pixelWidth: 800,
      pixelHeight: 600
    } satisfies FileReadResult)
    const resolver = vi.fn(() => ({ url: 'https://should-not-be-called.test' }))
    await renderPreview(resolver)
    expect(img()?.getAttribute('src')).toBe('data:image/png;base64,aGVsbG8=')
    expect(resolver).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('FP-04 空字符串 dataBase64 仍属于已提供 base64（!== undefined）分支', async () => {
    h.readMock.mockResolvedValue({
      kind: 'image',
      path: '/remote/a.png',
      mimeType: 'image/png',
      size: 0,
      ext: '.png',
      dataBase64: '',
      pixelWidth: 800,
      pixelHeight: 600
    } satisfies FileReadResult)
    const resolver = vi.fn(() => ({ url: 'https://should-not-be-called.test' }))
    await renderPreview(resolver)
    expect(img()?.getAttribute('src')).toBe('data:image/png;base64,')
    expect(resolver).not.toHaveBeenCalled()
  })

  it('FP-05 files.changed 重读后缓存击穿 v 参数从 0-<size> 变 1-<size>', async () => {
    h.readMock.mockResolvedValue({
      kind: 'image',
      path: '/remote/a.png',
      mimeType: 'image/png',
      size: 12345,
      ext: '.png',
      pixelWidth: 800,
      pixelHeight: 600
    } satisfies FileReadResult)
    const resolver = vi.fn(({ path }: { path: string }) => ({
      url: `shuvix-preview://load/?session=s1&path=${encodeURIComponent(path)}`
    }))
    await renderPreview(resolver)
    expect(new URL(img()!.getAttribute('src')!).searchParams.get('v')).toBe('0-12345')

    const cb = h.appEventCbs.get('files.changed')
    expect(cb).toBeDefined()
    await act(async () => {
      cb!({ paths: ['/remote/a.png'] })
    })
    await flush()
    expect(new URL(img()!.getAttribute('src')!).searchParams.get('v')).toBe('1-12345')
  })

  it('FP-06 Office 分支把 path / sessionId / dataBase64 / officeKind / reloadKey 传给 OfficeView', async () => {
    h.readMock.mockResolvedValueOnce({
      kind: 'office',
      path: '/remote/r.docx',
      officeKind: 'docx',
      size: 4096,
      ext: '.docx'
    } satisfies FileReadResult)
    await renderPreview(
      vi.fn(() => ({ url: '' })),
      '/remote/r.docx'
    )
    const p1 = h.officePropsLog[h.officePropsLog.length - 1] as unknown as OfficeProps
    expect(p1.path).toBe('/remote/r.docx')
    expect(p1.sessionId).toBe('s1')
    expect(p1.officeKind).toBe('docx')
    expect(p1.reloadKey).toBe(0)
    expect('dataBase64' in p1).toBe(true)
    expect(p1.dataBase64).toBeUndefined()

    h.readMock.mockResolvedValueOnce({
      kind: 'office',
      path: '/remote/r.xlsx',
      officeKind: 'sheet',
      size: 4096,
      ext: '.xlsx',
      dataBase64: 'QUJD'
    } satisfies FileReadResult)
    await renderPreview(
      vi.fn(() => ({ url: '' })),
      '/remote/r.xlsx'
    )
    const p2 = h.officePropsLog[h.officePropsLog.length - 1] as unknown as OfficeProps
    expect(p2.path).toBe('/remote/r.xlsx')
    expect(p2.officeKind).toBe('sheet')
    expect(p2.dataBase64).toBe('QUJD')
  })
})
