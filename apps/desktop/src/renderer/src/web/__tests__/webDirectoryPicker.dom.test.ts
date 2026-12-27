// @vitest-environment jsdom
/**
 * `web/WebDirectoryPicker.tsx`（server mode phase D）—— web 客户端代替原生「选择文件夹」框的目录浏览器。由
 * `webDirectoryPick` 的仓库驱动（`requestDirectoryPick` 挂起一次、组件 settle）；列的是服务端的目录
 * （`window.api.fs.listDirectories`，这里是一个受控的假件：每次调用记下参数，回一个由用例来结束的 Promise）。
 *
 *   DP-1 没有挂起的选择 → 什么也不渲染；挂起 → `[data-web-directory-picker]` role=dialog aria-modal；第一次请求
 *        {path:'/start', showHidden:false}；没给起点 → {showHidden:false}（没有 path 键）
 *   DP-2 子目录按回包顺序渲染成 `[data-web-dir-entry=<名字>]`；路径框是 listing.path；「上一层」只在 parent 为 null 时
 *        禁用；没有子目录 / 截断时各有一句
 *   DP-3 点一行 → {path: entry.path}；上一层 → parent；主目录 → 不带 path；输入 `  /typed  ` 回车 → '/typed'；空白 →
 *        不带 path；隐藏开关 → {path: 当前, showHidden:true}，之后的跳转一直带着它
 *   DP-4 读不了的目录 → `[data-web-dir-error="ENOENT"]`（pickFolderError），「选择」禁用，「上一层」照用
 *   DP-5 「选择」交回 listing.path 并收起；请求在途时「选择」禁用
 *   DP-6 取消 / Esc / 在遮罩上按下 → null；在对话框里按下不取消
 *   DP-7 慢的 A 与后发的 B：先回 B 再回 A → 留下的是 B
 *   DP-8 请求本身失败 → `[data-web-dir-error="request"]`（pickFolderFailed），「选择」禁用、取消照用；之后一次成功的跳转
 *        把它清掉
 *   DP-9 开着时又来一次挂起 → 上一次以 null 结束，对话框重挂、按新的起点重新请求
 *
 * 渲染层的 vitest 只收 `*.test.ts`、没有 react 插件：一律 createElement。i18n 用真的 en 资源；不引 `@shuvix/chat-ui`。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import type {
  CreateDirectoryParams,
  CreateDirectoryResult,
  DirectoryListing,
  ListDirectoriesParams
} from '../../../../shared/serverFs'
import { WebDirectoryPicker } from '../WebDirectoryPicker'
import {
  currentDirectoryPick,
  requestDirectoryPick,
  settleDirectoryPick,
  type DirectoryPickOptions
} from '../webDirectoryPick'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const W = en.web

interface Call {
  params: ListDirectoriesParams
  resolve: (listing: DirectoryListing) => void
  reject: (error: unknown) => void
}

let calls: Call[]
let container: HTMLDivElement
let root: Root

const listDirectories = vi.fn((params: ListDirectoriesParams) => {
  return new Promise<DirectoryListing>((resolve, reject) => {
    calls.push({ params, resolve, reject })
  })
})

/** 一份回包 */
const listing = (
  path: string,
  names: string[],
  extra: Partial<DirectoryListing> = {}
): DirectoryListing => ({
  path,
  parent: path === '/' ? null : path.replace(/\/[^/]+$/, '') || '/',
  home: '/home/u',
  entries: names.map((name) => ({ name, path: `${path === '/' ? '' : path}/${name}` })),
  ...extra
})

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** 结束第 n 次请求（缺省最后一次） */
async function answer(value: DirectoryListing, index = calls.length - 1): Promise<void> {
  await act(async () => {
    calls[index].resolve(value)
    await flush()
  })
}

async function fail(index = calls.length - 1): Promise<void> {
  await act(async () => {
    calls[index].reject(new Error('socket closed'))
    await flush()
  })
}

/** 挂起一次选择（结果收在返回的盒子里） */
function request(startPathOrOptions?: string | DirectoryPickOptions): {
  value: string | null | 'pending'
} {
  const box: { value: string | null | 'pending' } = { value: 'pending' }
  act(() => {
    void requestDirectoryPick(startPathOrOptions).then((value) => (box.value = value))
  })
  return box
}

const $ = <T extends Element = HTMLElement>(selector: string): T | null =>
  container.querySelector<T>(selector)

function must<T extends Element = HTMLElement>(selector: string): T {
  const el = $<T>(selector)
  if (!el) throw new Error(`${selector} not rendered`)
  return el
}

async function click(selector: string): Promise<void> {
  await act(async () => {
    must(selector).click()
    await flush()
  })
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

const entryNames = (): string[] =>
  [...container.querySelectorAll<HTMLElement>('[data-web-dir-entry]')].map(
    (el) => el.dataset.webDirEntry ?? ''
  )
const pathInput = (): HTMLInputElement => must<HTMLInputElement>('[data-web-dir-path]')
const chooseButton = (): HTMLButtonElement => must<HTMLButtonElement>('[data-web-dir-choose]')
const upButton = (): HTMLButtonElement => must<HTMLButtonElement>('[data-web-dir-up]')
const lastParams = (): ListDirectoriesParams => calls[calls.length - 1].params

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  calls = []
  listDirectories.mockClear()
  ;(window as unknown as { api: unknown }).api = { fs: { listDirectories } }
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(createElement(WebDirectoryPicker)))
})

afterEach(() => {
  // 仓库是模块级的：没结束的那一次按取消收掉，下一条用例从空开始
  const pending = currentDirectoryPick()
  if (pending) act(() => settleDirectoryPick(pending.id, null))
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

describe('DP-1 挂起与第一次请求', () => {
  it('DP-1 没有挂起 → 什么也不渲染；挂起 → 对话框；第一次请求带起点', () => {
    expect(container.innerHTML).toBe('')
    expect(listDirectories).not.toHaveBeenCalled()

    request('/start')
    const dialog = must('[data-web-directory-picker]')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe(W.pickFolderTitle)
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(lastParams()).toStrictEqual({ path: '/start', showHidden: false })
  })

  it('DP-1 没给起点 → {showHidden:false}，没有 path 键', () => {
    request()
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(lastParams()).toStrictEqual({ showHidden: false })
    expect('path' in lastParams()).toBe(false)
  })
})

describe('DP-2 渲染回包', () => {
  it('DP-2 子目录按顺序；路径框是 listing.path；上一层只在 parent 为 null 时禁用', async () => {
    request('/srv')
    await answer(listing('/srv', ['zeta', 'alpha', 'Beta']))
    expect(entryNames()).toStrictEqual(['zeta', 'alpha', 'Beta'])
    expect(pathInput().value).toBe('/srv')
    expect(upButton().disabled).toBe(false)

    await click('[data-web-dir-home]')
    await answer(listing('/', ['srv', 'home']))
    expect(pathInput().value).toBe('/')
    expect(upButton().disabled).toBe(true)
  })

  it('DP-2 没有子目录 → pickFolderEmpty；截断 → pickFolderTruncated', async () => {
    request('/empty')
    await answer(listing('/empty', []))
    expect(container.textContent).toContain(W.pickFolderEmpty)
    expect(container.textContent).not.toContain('Only the first')

    await click('[data-web-dir-home]')
    await answer(listing('/big', ['a', 'b'], { truncated: true }))
    expect(entryNames()).toStrictEqual(['a', 'b'])
    expect(container.textContent).toContain('Only the first 2 folders are shown')
    expect(container.textContent).not.toContain(W.pickFolderEmpty)
  })
})

describe('DP-3 跳转', () => {
  it('DP-3 点一行 / 上一层 / 主目录', async () => {
    request('/srv')
    await answer(listing('/srv', ['proj']))

    await click('[data-web-dir-entry="proj"]')
    expect(lastParams()).toStrictEqual({ path: '/srv/proj', showHidden: false })
    await answer(listing('/srv/proj', []))

    await click('[data-web-dir-up]')
    expect(lastParams()).toStrictEqual({ path: '/srv', showHidden: false })
    await answer(listing('/srv', ['proj']))

    await click('[data-web-dir-home]')
    expect(lastParams()).toStrictEqual({ showHidden: false })
  })

  it('DP-3 输入路径回车：去首尾空白；空白 → 不带 path', async () => {
    request('/srv')
    await answer(listing('/srv', []))

    await typeInto(pathInput(), '  /typed  ')
    await click('[data-web-dir-go]')
    expect(lastParams()).toStrictEqual({ path: '/typed', showHidden: false })
    await answer(listing('/typed', []))

    await typeInto(pathInput(), '   ')
    await click('[data-web-dir-go]')
    expect(lastParams()).toStrictEqual({ showHidden: false })
  })

  it('DP-3 隐藏开关 → {path: 当前, showHidden:true}；之后的跳转一直带着它', async () => {
    request('/srv')
    await answer(listing('/srv', ['proj']))

    await click('[data-web-dir-hidden]')
    expect(must<HTMLInputElement>('[data-web-dir-hidden]').checked).toBe(true)
    expect(lastParams()).toStrictEqual({ path: '/srv', showHidden: true })
    await answer(listing('/srv', ['.cache', 'proj']))
    expect(entryNames()).toStrictEqual(['.cache', 'proj'])

    await click('[data-web-dir-entry="proj"]')
    expect(lastParams()).toStrictEqual({ path: '/srv/proj', showHidden: true })
    await answer(listing('/srv/proj', []))
    await click('[data-web-dir-up]')
    expect(lastParams()).toStrictEqual({ path: '/srv', showHidden: true })
    await answer(listing('/srv', ['proj']))
    await click('[data-web-dir-home]')
    expect(lastParams()).toStrictEqual({ showHidden: true })
  })
})

describe('DP-4 读不了的目录', () => {
  it('DP-4 error → [data-web-dir-error=ENOENT]，选择禁用，上一层照用', async () => {
    request('/srv/nope')
    await answer(listing('/srv/nope', [], { error: 'ENOENT' }))
    const error = must('[data-web-dir-error]')
    expect(error.getAttribute('data-web-dir-error')).toBe('ENOENT')
    expect(error.textContent).toBe("Can't open this folder (ENOENT)")
    expect(chooseButton().disabled).toBe(true)
    expect(upButton().disabled).toBe(false)

    await click('[data-web-dir-up]')
    expect(lastParams()).toStrictEqual({ path: '/srv', showHidden: false })
  })
})

describe('DP-5 选择', () => {
  it('DP-5 请求在途时禁用；「选择」交回 listing.path 并收起', async () => {
    const box = request('/srv')
    expect(chooseButton().disabled).toBe(true)
    await answer(listing('/srv', ['proj']))
    expect(chooseButton().disabled).toBe(false)

    await click('[data-web-dir-entry="proj"]')
    expect(chooseButton().disabled).toBe(true)
    await answer(listing('/srv/proj', []))
    expect(chooseButton().disabled).toBe(false)

    await click('[data-web-dir-choose]')
    expect(box.value).toBe('/srv/proj')
    expect($('[data-web-directory-picker]')).toBeNull()
    expect(currentDirectoryPick()).toBeNull()
  })
})

describe('DP-6 取消', () => {
  it('DP-6 取消按钮 → null', async () => {
    const box = request('/srv')
    await answer(listing('/srv', []))
    await click('[data-web-dir-cancel]')
    expect(box.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()
  })

  it('DP-6 Esc → null', async () => {
    const box = request('/srv')
    await answer(listing('/srv', []))
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flush()
    })
    expect(box.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()
  })

  it('DP-6 在遮罩上按下 → null；在对话框里按下不取消', async () => {
    const box = request('/srv')
    await answer(listing('/srv', ['proj']))
    const dialog = must('[data-web-directory-picker]')
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      must('[data-web-dir-entry="proj"]').dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true })
      )
      await flush()
    })
    expect(box.value).toBe('pending')
    expect($('[data-web-directory-picker]')).not.toBeNull()

    const backdrop = dialog.parentElement!
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      await flush()
    })
    expect(box.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()
  })
})

describe('DP-7 乱序的回包', () => {
  it('DP-7 先发 A 后发 B，先回 B 再回 A → 留下的是 B', async () => {
    request('/srv')
    await answer(listing('/srv', ['a', 'b']))

    await click('[data-web-dir-entry="a"]')
    const slowA = calls.length - 1
    await click('[data-web-dir-entry="b"]')
    const fastB = calls.length - 1
    expect(calls[slowA].params).toStrictEqual({ path: '/srv/a', showHidden: false })
    expect(calls[fastB].params).toStrictEqual({ path: '/srv/b', showHidden: false })

    await answer(listing('/srv/b', ['in-b']), fastB)
    expect(pathInput().value).toBe('/srv/b')
    expect(entryNames()).toStrictEqual(['in-b'])

    await answer(listing('/srv/a', ['in-a']), slowA)
    expect(pathInput().value).toBe('/srv/b')
    expect(entryNames()).toStrictEqual(['in-b'])
  })
})

describe('DP-8 请求本身失败', () => {
  it('DP-8 → [data-web-dir-error=request]，选择禁用；之后一次成功的跳转清掉它', async () => {
    request('/srv')
    await fail()
    const error = must('[data-web-dir-error]')
    expect(error.getAttribute('data-web-dir-error')).toBe('request')
    expect(error.textContent).toBe(W.pickFolderFailed)
    expect(chooseButton().disabled).toBe(true)

    await click('[data-web-dir-home]')
    await answer(listing('/home/u', ['Documents']))
    expect($('[data-web-dir-error]')).toBeNull()
    expect(entryNames()).toStrictEqual(['Documents'])
    expect(chooseButton().disabled).toBe(false)
  })

  it('DP-8 跳转途中失败：前一份列表还在也显示失败、选择禁用', async () => {
    request('/srv')
    await answer(listing('/srv', ['proj']))
    await click('[data-web-dir-entry="proj"]')
    await fail()
    expect(must('[data-web-dir-error]').getAttribute('data-web-dir-error')).toBe('request')
    expect(chooseButton().disabled).toBe(true)
  })

  it('DP-8 失败之后取消照用', async () => {
    const box = request('/srv')
    await fail()
    await click('[data-web-dir-cancel]')
    expect(box.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()
  })
})

describe('DP-9 开着时又来一次', () => {
  it('DP-9 上一次以 null 结束；对话框重挂、按新起点重新请求', async () => {
    const first = request('/one')
    await answer(listing('/one', ['x']))
    expect(entryNames()).toStrictEqual(['x'])

    const second = request('/two')
    await act(async () => {
      await flush()
    })
    expect(first.value).toBeNull()
    expect(second.value).toBe('pending')
    expect(listDirectories).toHaveBeenCalledTimes(2)
    expect(lastParams()).toStrictEqual({ path: '/two', showHidden: false })
    // 重挂：上一份列表不在了，等新的回包
    expect(entryNames()).toStrictEqual([])

    await answer(listing('/two', ['y']))
    expect(entryNames()).toStrictEqual(['y'])
    expect(pathInput().value).toBe('/two')
  })
})

describe('UI-01 / UI-02 / UI-03 新建文件夹与向后兼容', () => {
  interface CreateCall {
    params: CreateDirectoryParams
    resolve: (res: CreateDirectoryResult) => void
    reject: (err: unknown) => void
  }

  let createCalls: CreateCall[]
  let createDirectory: ReturnType<
    typeof vi.fn<(params: CreateDirectoryParams) => Promise<CreateDirectoryResult>>
  >

  function installWithCreate(): void {
    createCalls = []
    createDirectory = vi.fn(
      (params: CreateDirectoryParams) =>
        new Promise<CreateDirectoryResult>((resolve, reject) => {
          createCalls.push({ params, resolve, reject })
        })
    )
    ;(window as unknown as { api: unknown }).api = {
      fs: { listDirectories, createDirectory }
    }
  }

  it('UI-01 新建文件夹正向流程：打开输入框、校验空白禁用、成功创建后自动进入新目录', async () => {
    installWithCreate()
    request('/srv')
    // 加载中按钮禁用
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(true)
    await answer(listing('/srv', ['existing']))
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(false)

    await click('[data-web-dir-new]')
    const input = must<HTMLInputElement>('[data-web-dir-new-input]')
    const submit = must<HTMLButtonElement>('[data-web-dir-new-submit]')
    expect(submit.disabled).toBe(true)

    await typeInto(input, '   ')
    expect(submit.disabled).toBe(true)

    await typeInto(input, '  my-folder  ')
    expect(submit.disabled).toBe(false)

    await click('[data-web-dir-new-submit]')
    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(createCalls[0].params).toStrictEqual({ parentPath: '/srv', name: 'my-folder' })

    await act(async () => {
      createCalls[0].resolve({ ok: true, path: '/srv/my-folder' })
      await flush()
    })

    // 创建成功后自动导航进入新目录并收起新建表单
    expect($('[data-web-dir-new-input]')).toBeNull()
    expect(lastParams()).toStrictEqual({ path: '/srv/my-folder', showHidden: false })
    await answer(listing('/srv/my-folder', []))
    expect(pathInput().value).toBe('/srv/my-folder')
  })

  it('UI-02 新建错误码、reject、禁用态与在途防并发重入', async () => {
    installWithCreate()
    request('/srv')
    await answer(listing('/srv', ['existing']))

    // 1. 在途禁用 + 重复提交防重入
    await click('[data-web-dir-new]')
    await typeInto(must<HTMLInputElement>('[data-web-dir-new-input]'), 'dup-test')
    const form = must<HTMLInputElement>('[data-web-dir-new-input]').closest('form')!

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    })
    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(true)
    expect(must<HTMLButtonElement>('[data-web-dir-new-submit]').disabled).toBe(true)

    // 在途再次 submit / 点击不应触发第二次 RPC
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      must<HTMLButtonElement>('[data-web-dir-new-submit]').click()
      await flush()
    })
    expect(createDirectory).toHaveBeenCalledTimes(1)

    // 返回错误码 EEXIST -> 展示错误、表单保留、恢复可输入、不触发 listDirectories 跳转
    const callsBeforeErr = listDirectories.mock.calls.length
    await act(async () => {
      createCalls[0].resolve({ ok: false, error: 'EEXIST' })
      await flush()
    })
    expect(must('[data-web-dir-new-error]').textContent).toBe('EEXIST')
    expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(false)
    expect(must<HTMLButtonElement>('[data-web-dir-new-submit]').disabled).toBe(false)
    expect(listDirectories).toHaveBeenCalledTimes(callsBeforeErr)

    // 2. createDirectory reject -> 展示 EIO、恢复可用
    await click('[data-web-dir-new-submit]')
    expect(createDirectory).toHaveBeenCalledTimes(2)
    await act(async () => {
      createCalls[1].reject(new Error('ipc disconnected'))
      await flush()
    })
    expect(must('[data-web-dir-new-error]').textContent).toBe('EIO')
    expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(false)

    // 3. 列表出错时新建按钮禁用
    await click('[data-web-dir-home]')
    await answer(listing('/nope', [], { error: 'EACCES' }))
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(true)
  })

  it('UI-03 宿主未提供 createDirectory 时隐藏新建按钮并保持浏览与选择可用', async () => {
    // 默认 beforeEach 仅挂 listDirectories，不含 createDirectory
    const box = request('/srv')
    await answer(listing('/srv', ['proj']))
    expect($('[data-web-dir-new]')).toBeNull()
    expect($('[data-web-dir-new-input]')).toBeNull()

    await click('[data-web-dir-choose]')
    expect(box.value).toBe('/srv')
  })
})

describe('FP-01..FP-09 固定位置目录选择器（FixedRootPickerDialog）', () => {
  interface CreateCall {
    params: CreateDirectoryParams
    resolve: (res: CreateDirectoryResult) => void
    reject: (err: unknown) => void
  }

  let createCalls: CreateCall[]
  let createDirectory: ReturnType<
    typeof vi.fn<(params: CreateDirectoryParams) => Promise<CreateDirectoryResult>>
  >

  function installFixedApi(opts?: {
    withCreate?: boolean
    capabilities?: Record<string, unknown>
  }): void {
    const withCreate = opts?.withCreate ?? true
    createCalls = []
    createDirectory = vi.fn(
      (params: CreateDirectoryParams) =>
        new Promise<CreateDirectoryResult>((resolve, reject) => {
          createCalls.push({ params, resolve, reject })
        })
    )
    ;(window as unknown as { api: unknown }).api = {
      ...(opts?.capabilities !== undefined ? { app: { capabilities: opts.capabilities } } : {}),
      fs: withCreate ? { listDirectories, createDirectory } : { listDirectories }
    }
  }

  const fixedListing = (
    names: string[],
    extra: Partial<DirectoryListing> = {}
  ): DirectoryListing => {
    const home = extra.home !== undefined ? extra.home : '/documents/Projects'
    const base = extra.path ?? (home || '/documents/Projects')
    return {
      path: base,
      parent: null,
      home,
      entries: names.map((name) => ({ name, path: `${base.replace(/\/+$/, '')}/${name}` })),
      ...extra
    }
  }

  async function submitNewFolderForm(): Promise<void> {
    const form = must<HTMLInputElement>('[data-web-dir-new-input]').closest('form')!
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    })
  }

  it('FP-01 模式优先级 request.mode > capabilities.projectDirectoryMode > arbitrary', async () => {
    // 1a) 无 request.mode 且无 capabilities -> 任意模式
    request('/start')
    expect($('[data-directory-picker-mode="fixed-root"]')).toBeNull()
    expect($('[data-web-dir-path]')).not.toBeNull()
    expect(lastParams()).toStrictEqual({ path: '/start', showHidden: false })
    await click('[data-web-dir-cancel]')

    // 1b) 无 request.mode 且 capabilities.projectDirectoryMode 为 undefined -> 任意模式
    installFixedApi({ capabilities: {} })
    request('/start2')
    expect($('[data-directory-picker-mode="fixed-root"]')).toBeNull()
    expect($('[data-web-dir-path]')).not.toBeNull()
    await click('[data-web-dir-cancel]')

    // 2) 无 request.mode 且 capabilities.projectDirectoryMode === 'fixed-root' -> 固定位置模式
    installFixedApi({ capabilities: { projectDirectoryMode: 'fixed-root' } })
    request()
    expect($('[data-directory-picker-mode="fixed-root"]')).not.toBeNull()
    expect($('[data-web-dir-path]')).toBeNull()
    expect(lastParams()).toStrictEqual({ showHidden: false })
    expect('path' in lastParams()).toBe(false)
    await click('[data-web-dir-cancel]')

    // 3) request.mode: 'fixed-root'（即使未设 capabilities）-> 固定位置模式，忽略 startPath
    installFixedApi({ capabilities: undefined })
    request({ mode: 'fixed-root', startPath: '/ignored/path' })
    expect($('[data-directory-picker-mode="fixed-root"]')).not.toBeNull()
    expect(lastParams()).toStrictEqual({ showHidden: false })
    expect('path' in lastParams()).toBe(false)
    await click('[data-web-dir-cancel]')

    // 4) request.mode: 'arbitrary'（即使 capabilities.projectDirectoryMode === 'fixed-root'）-> 任意模式
    installFixedApi({ capabilities: { projectDirectoryMode: 'fixed-root' } })
    request({ mode: 'arbitrary', startPath: '/explicit' })
    expect($('[data-directory-picker-mode="fixed-root"]')).toBeNull()
    expect($('[data-web-dir-path]')).not.toBeNull()
    expect(lastParams()).toStrictEqual({ path: '/explicit', showHidden: false })
  })

  it('FP-02 固定位置模式属性、人类可读根位置展示（不含绝对容器路径）与隐藏导航控件', async () => {
    installFixedApi()
    request({ mode: 'fixed-root' })

    const dialog = must('[data-web-directory-picker]')
    expect(dialog.getAttribute('data-directory-picker-mode')).toBe('fixed-root')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-label')).toBe(W.fixedPickTitle)

    // 不渲染任意浏览导航控件
    expect($('[data-web-dir-path]')).toBeNull()
    expect($('[data-web-dir-go]')).toBeNull()
    expect($('[data-web-dir-up]')).toBeNull()
    expect($('[data-web-dir-home]')).toBeNull()
    expect($('[data-web-dir-hidden]')).toBeNull()

    // iOS 容器绝对路径 -> 仅展示末尾人类可读目录名，不泄露容器路径与 UUID
    await answer(
      fixedListing(['alpha'], {
        path: '/var/mobile/Containers/Data/Application/UUID-123/Documents/Projects',
        home: '/var/mobile/Containers/Data/Application/UUID-123/Documents/Projects'
      })
    )
    expect(must('[data-web-dir-location]').textContent).toBe('Location: Projects')
    expect(container.textContent).not.toContain('/var/mobile/')
    expect(container.textContent).not.toContain('UUID-123')
    await click('[data-web-dir-cancel]')

    // 带尾斜杠的 home -> 仍展示 Projects
    request({ mode: 'fixed-root' })
    await answer(
      fixedListing(['alpha'], {
        path: '/documents/Projects/',
        home: '/documents/Projects/'
      })
    )
    expect(must('[data-web-dir-location]').textContent).toBe('Location: Projects')
    await click('[data-web-dir-cancel]')

    // home 为 '/' 或缺失 -> 兜底 Projects
    request({ mode: 'fixed-root' })
    await answer(
      fixedListing(['alpha'], {
        path: '/',
        home: '/'
      })
    )
    expect(must('[data-web-dir-location]').textContent).toBe('Location: Projects')
    await click('[data-web-dir-cancel]')

    request({ mode: 'fixed-root' })
    await answer(
      fixedListing(['alpha'], {
        path: '/',
        home: ''
      })
    )
    expect(must('[data-web-dir-location]').textContent).toBe('Location: Projects')
  })

  it('FP-03 单层子目录渲染、高亮切换不进入子目录、未选禁选根目录、确认返回绝对路径', async () => {
    installFixedApi()
    const box = request({ mode: 'fixed-root' })
    await answer(fixedListing(['zeta', 'alpha', 'beta']))

    expect(entryNames()).toStrictEqual(['zeta', 'alpha', 'beta'])
    for (const name of ['zeta', 'alpha', 'beta']) {
      const btn = must(`[data-web-dir-entry="${name}"]`)
      expect(btn.getAttribute('role')).toBe('option')
      expect(btn.getAttribute('aria-selected')).toBe('false')
      expect(btn.hasAttribute('data-selected')).toBe(false)
    }

    // 未选子目录时确认按钮禁用（不能选中根目录本身）
    expect(chooseButton().disabled).toBe(true)

    // 点击 alpha：仅选中高亮，不调用 listDirectories 进入子目录，确认按钮启用
    await click('[data-web-dir-entry="alpha"]')
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(must('[data-web-dir-entry="alpha"]').getAttribute('aria-selected')).toBe('true')
    expect(must('[data-web-dir-entry="alpha"]').hasAttribute('data-selected')).toBe(true)
    expect(chooseButton().disabled).toBe(false)

    // 点击 beta：切换选中与高亮，alpha 回到未选态
    await click('[data-web-dir-entry="beta"]')
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(must('[data-web-dir-entry="alpha"]').getAttribute('aria-selected')).toBe('false')
    expect(must('[data-web-dir-entry="alpha"]').hasAttribute('data-selected')).toBe(false)
    expect(must('[data-web-dir-entry="beta"]').getAttribute('aria-selected')).toBe('true')
    expect(must('[data-web-dir-entry="beta"]').hasAttribute('data-selected')).toBe(true)

    // 点击确认 -> resolve 为 beta 绝对路径并卸载对话框
    await click('[data-web-dir-choose]')
    expect(box.value).toBe('/documents/Projects/beta')
    expect($('[data-web-directory-picker]')).toBeNull()
    expect(currentDirectoryPick()).toBeNull()
  })

  it('FP-04 新建文件夹正向流程（停留→刷新→自动选中→手动确认）、home 缺失回落与卸载取消孤立刷新守卫', async () => {
    installFixedApi()
    const box = request({ mode: 'fixed-root' })
    // 首次加载中新建按钮禁用
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(true)
    await answer(fixedListing(['existing']))
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(false)

    // 展开表单输入带首尾空白的新目录名并提交
    await click('[data-web-dir-new]')
    await typeInto(must<HTMLInputElement>('[data-web-dir-new-input]'), '  my-app  ')
    await click('[data-web-dir-new-submit]')

    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(createCalls[0].params).toStrictEqual({
      parentPath: '/documents/Projects',
      name: 'my-app'
    })

    // 返回成功 -> 不关闭弹窗、收起表单、触发刷新且刷新在途确认按钮禁用
    await act(async () => {
      createCalls[0].resolve({ ok: true, path: '/documents/Projects/my-app' })
      await flush()
    })
    expect(box.value).toBe('pending')
    expect($('[data-web-directory-picker]')).not.toBeNull()
    expect($('[data-web-dir-new-input]')).toBeNull()
    expect(listDirectories).toHaveBeenCalledTimes(2)
    expect(lastParams()).toStrictEqual({ showHidden: false })
    expect(chooseButton().disabled).toBe(true)

    // 刷新返回包含 my-app 的列表 -> 自动选中并高亮 my-app，确认启用
    await answer(fixedListing(['existing', 'my-app']))
    expect(must('[data-web-dir-entry="my-app"]').getAttribute('aria-selected')).toBe('true')
    expect(must('[data-web-dir-entry="my-app"]').hasAttribute('data-selected')).toBe(true)
    expect(chooseButton().disabled).toBe(false)

    // 用户点击确认 -> resolve 新目录路径
    await click('[data-web-dir-choose]')
    expect(box.value).toBe('/documents/Projects/my-app')
    expect($('[data-web-directory-picker]')).toBeNull()

    // 补充验证 1：home 缺失时 parentPath 回落 listing.path
    request({ mode: 'fixed-root' })
    await answer(
      fixedListing(['a'], {
        path: '/fallback/Projects',
        home: ''
      })
    )
    await click('[data-web-dir-new]')
    await typeInto(must<HTMLInputElement>('[data-web-dir-new-input]'), 'sub1')
    await click('[data-web-dir-new-submit]')
    expect(createCalls[1].params).toStrictEqual({
      parentPath: '/fallback/Projects',
      name: 'sub1'
    })

    // 补充验证 2：卸载守卫 —— createDirectory 在途时取消弹窗，旧请求完成后不额外发起 listDirectories 刷新
    const listCallsBeforeCancel = listDirectories.mock.calls.length
    await click('[data-web-dir-cancel]')
    expect($('[data-web-directory-picker]')).toBeNull()
    await act(async () => {
      createCalls[1].resolve({ ok: true, path: '/fallback/Projects/sub1' })
      await flush()
    })
    expect(listDirectories).toHaveBeenCalledTimes(listCallsBeforeCancel)
  })

  it('FP-05 新建文件夹本地校验（零 RPC、EINVAL alert 文案与编辑输入清空错误）', async () => {
    installFixedApi()
    request({ mode: 'fixed-root' })
    await answer(fixedListing(['existing']))
    await click('[data-web-dir-new]')

    const input = must<HTMLInputElement>('[data-web-dir-new-input]')
    const submit = must<HTMLButtonElement>('[data-web-dir-new-submit]')

    // 空串 / 纯空白：提交按钮禁用且 form submit 零 RPC
    expect(submit.disabled).toBe(true)
    await submitNewFolderForm()
    await typeInto(input, '   ')
    expect(submit.disabled).toBe(true)
    await submitNewFolderForm()
    expect(createDirectory).not.toHaveBeenCalled()

    // 非法名称：前导点号、..、含 ..、含斜杠/反斜杠 -> 零 RPC + EINVAL alert
    for (const bad of ['.hidden', '.git', '  .env  ', '.', '..', 'a..b', 'a/b', 'a\\b']) {
      await typeInto(input, bad)
      expect(submit.disabled, `bad=${JSON.stringify(bad)}`).toBe(false)
      await submitNewFolderForm()

      const errEl = must('[data-web-dir-new-error="EINVAL"]')
      expect(errEl.getAttribute('role'), `bad=${JSON.stringify(bad)}`).toBe('alert')
      expect(errEl.textContent, `bad=${JSON.stringify(bad)}`).toBe(W.pickFolderNewInvalid)

      // 修改输入框内容后错误清空
      await typeInto(input, 'valid-name')
      expect($('[data-web-dir-new-error]')).toBeNull()
    }
    expect(createDirectory).not.toHaveBeenCalled()
  })

  it('FP-06 新建文件夹在途防重入、错误码映射与 reject 兜底 EIO（保留表单且不刷新列表）', async () => {
    installFixedApi()
    request({ mode: 'fixed-root' })
    await answer(fixedListing(['existing']))
    await click('[data-web-dir-new]')

    const input = must<HTMLInputElement>('[data-web-dir-new-input]')
    await typeInto(input, 'dup-app')
    await submitNewFolderForm()

    // 在途态：输入与提交禁用，重复提交 / 点击不发第二次 RPC
    expect(createDirectory).toHaveBeenCalledTimes(1)
    expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(true)
    expect(must<HTMLButtonElement>('[data-web-dir-new-submit]').disabled).toBe(true)
    await submitNewFolderForm()
    await act(async () => {
      must<HTMLButtonElement>('[data-web-dir-new-submit]').click()
      await flush()
    })
    expect(createDirectory).toHaveBeenCalledTimes(1)

    const listCallsBefore = listDirectories.mock.calls.length

    // 错误码映射表
    const errorCases: Array<{ code: string; expectedText: string }> = [
      { code: 'EEXIST', expectedText: W.pickFolderNewExists },
      { code: 'EINVAL', expectedText: W.pickFolderNewInvalid },
      { code: 'EACCES', expectedText: W.pickFolderNewDenied },
      { code: 'EPERM', expectedText: W.pickFolderNewDenied },
      { code: 'ENOSPC', expectedText: 'Failed to create folder (ENOSPC)' }
    ]

    for (let i = 0; i < errorCases.length; i++) {
      const { code, expectedText } = errorCases[i]
      if (i > 0) {
        await click('[data-web-dir-new-submit]')
      }
      const callIndex = createCalls.length - 1
      await act(async () => {
        createCalls[callIndex].resolve({ ok: false, error: code })
        await flush()
      })
      const errEl = must(`[data-web-dir-new-error="${code}"]`)
      expect(errEl.getAttribute('role'), code).toBe('alert')
      expect(errEl.textContent, code).toBe(expectedText)
      expect($('[data-web-dir-new-input]')).not.toBeNull()
      expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(false)
      expect(must<HTMLButtonElement>('[data-web-dir-new-submit]').disabled).toBe(false)
      expect(listDirectories).toHaveBeenCalledTimes(listCallsBefore)
    }

    // createDirectory reject -> 兜底 EIO，保留表单、恢复可用且不刷新列表
    await click('[data-web-dir-new-submit]')
    const rejectIndex = createCalls.length - 1
    await act(async () => {
      createCalls[rejectIndex].reject(new Error('host crashed'))
      await flush()
    })
    const eioEl = must('[data-web-dir-new-error="EIO"]')
    expect(eioEl.getAttribute('role')).toBe('alert')
    expect(eioEl.textContent).toBe('Failed to create folder (EIO)')
    expect($('[data-web-dir-new-input]')).not.toBeNull()
    expect(must<HTMLInputElement>('[data-web-dir-new-input]').disabled).toBe(false)
    expect(listDirectories).toHaveBeenCalledTimes(listCallsBefore)
  })

  it('FP-07 宿主缺失 fs.createDirectory 时隐藏新建入口并正常选择确认已有子目录', async () => {
    installFixedApi({ withCreate: false })
    const box = request({ mode: 'fixed-root' })
    await answer(fixedListing(['proj-a', 'proj-b']))

    expect($('[data-web-dir-new]')).toBeNull()
    expect($('[data-web-dir-new-input]')).toBeNull()

    await click('[data-web-dir-entry="proj-b"]')
    await click('[data-web-dir-choose]')
    expect(box.value).toBe('/documents/Projects/proj-b')
  })

  it('FP-08 加载态、空态、截断提示、POSIX 错误重试、reject 重试与已选中后刷新失败禁选', async () => {
    installFixedApi()
    request({ mode: 'fixed-root' })

    // 1. 加载态
    expect(container.textContent).toContain(W.pickFolderLoading)
    expect(chooseButton().disabled).toBe(true)

    // 2. 空态
    await answer(fixedListing([]))
    expect(container.textContent).toContain(W.fixedPickEmpty)
    expect(chooseButton().disabled).toBe(true)
    await click('[data-web-dir-cancel]')

    // 3. 截断提示
    request({ mode: 'fixed-root' })
    await answer(fixedListing(['a', 'b'], { truncated: true }))
    expect(entryNames()).toStrictEqual(['a', 'b'])
    expect(container.textContent).toContain('Only the first 2 folders are shown')
    await click('[data-web-dir-cancel]')

    // 4. 列表 POSIX 错误 + 重试恢复
    request({ mode: 'fixed-root' })
    await answer(fixedListing([], { error: 'EACCES' }))
    const posixErr = must('[data-web-dir-error="EACCES"]')
    expect(posixErr.textContent).toBe("Can't open this folder (EACCES)")
    expect(chooseButton().disabled).toBe(true)
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(true)

    await click('[data-web-dir-retry]')
    expect(lastParams()).toStrictEqual({ showHidden: false })
    await answer(fixedListing(['recovered']))
    expect($('[data-web-dir-error]')).toBeNull()
    expect(entryNames()).toStrictEqual(['recovered'])
    await click('[data-web-dir-cancel]')

    // 5. listDirectories reject + 重试恢复
    request({ mode: 'fixed-root' })
    await fail()
    const reqErr = must('[data-web-dir-error="request"]')
    expect(reqErr.textContent).toBe(W.pickFolderFailed)
    expect(chooseButton().disabled).toBe(true)
    expect(must<HTMLButtonElement>('[data-web-dir-new]').disabled).toBe(true)

    await click('[data-web-dir-retry]')
    await answer(fixedListing(['alpha', 'beta']))
    expect($('[data-web-dir-error]')).toBeNull()
    expect(entryNames()).toStrictEqual(['alpha', 'beta'])

    // 6. 已有选中项后触发刷新失败 -> 确认按钮必须禁用
    await click('[data-web-dir-entry="alpha"]')
    expect(chooseButton().disabled).toBe(false)
    await click('[data-web-dir-new]')
    await typeInto(must<HTMLInputElement>('[data-web-dir-new-input]'), 'gamma')
    await click('[data-web-dir-new-submit]')
    await act(async () => {
      createCalls[createCalls.length - 1].resolve({ ok: true, path: '/documents/Projects/gamma' })
      await flush()
    })
    await fail()
    expect(must('[data-web-dir-error="request"]').textContent).toBe(W.pickFolderFailed)
    expect(chooseButton().disabled).toBe(true)
  })

  it('FP-09 乱序回包丢弃、取消 / Esc / 点遮罩关闭（点对话框内不关）与并发重入重挂', async () => {
    installFixedApi()

    // 1. 乱序回包丢弃（先发慢 A 后发快 B，先回 B 再回 A -> 保留 B）
    request({ mode: 'fixed-root' })
    await answer(fixedListing([], { error: 'EACCES' }))
    await click('[data-web-dir-retry]')
    const slowA = calls.length - 1
    await click('[data-web-dir-retry]')
    const fastB = calls.length - 1
    expect(fastB).toBeGreaterThan(slowA)

    await answer(fixedListing(['fast-dir']), fastB)
    expect(entryNames()).toStrictEqual(['fast-dir'])

    await answer(fixedListing(['slow-dir']), slowA)
    expect(entryNames()).toStrictEqual(['fast-dir'])

    // 2. 点击对话框内与列表项不关闭；取消按钮关闭返回 null
    const cancelBox = request({ mode: 'fixed-root' })
    await act(async () => {
      await flush()
    })
    await answer(fixedListing(['item-a']))
    const dialog = must('[data-web-directory-picker]')
    await act(async () => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      must('[data-web-dir-entry="item-a"]').dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true })
      )
      await flush()
    })
    expect(cancelBox.value).toBe('pending')
    expect($('[data-web-directory-picker]')).not.toBeNull()

    await click('[data-web-dir-cancel]')
    expect(cancelBox.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()

    // 3. Esc 关闭返回 null
    const escBox = request({ mode: 'fixed-root' })
    await answer(fixedListing(['item-a']))
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flush()
    })
    expect(escBox.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()

    // 4. 点遮罩关闭返回 null
    const backdropBox = request({ mode: 'fixed-root' })
    await answer(fixedListing(['item-a']))
    const backdrop = must('[data-web-directory-picker]').parentElement!
    await act(async () => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      await flush()
    })
    expect(backdropBox.value).toBeNull()
    expect($('[data-web-directory-picker]')).toBeNull()

    // 5. 并发重入：前一次 resolve null，后一次重挂清空旧状态并重新请求
    const first = request({ mode: 'fixed-root' })
    await answer(fixedListing(['old-dir']))
    await click('[data-web-dir-entry="old-dir"]')
    expect(chooseButton().disabled).toBe(false)

    const listCallsBeforeReenter = listDirectories.mock.calls.length
    const second = request({ mode: 'fixed-root' })
    await act(async () => {
      await flush()
    })
    expect(first.value).toBeNull()
    expect(second.value).toBe('pending')
    expect(listDirectories).toHaveBeenCalledTimes(listCallsBeforeReenter + 1)
    expect(entryNames()).toStrictEqual([])
    expect(chooseButton().disabled).toBe(true)

    await answer(fixedListing(['new-dir']))
    expect(entryNames()).toStrictEqual(['new-dir'])
    await click('[data-web-dir-entry="new-dir"]')
    await click('[data-web-dir-choose]')
    expect(second.value).toBe('/documents/Projects/new-dir')
  })
})
