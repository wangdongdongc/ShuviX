// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let rejectPromise!: (error: unknown) => void
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  reset: vi.fn(),
  createHost: vi.fn(),
  createRoot: vi.fn(),
  render: vi.fn(),
  notifyReady: vi.fn(),
  installLayout: vi.fn(),
  installAppearance: vi.fn(),
  settleFirstPaint: vi.fn(),
  subscribe: vi.fn()
}))

vi.mock('../host/iosSqlite', () => ({
  resetIosSqliteConnections: mocks.reset
}))
vi.mock('../host/iosApiBridge', () => ({
  createIosWindowApi: mocks.createHost
}))
vi.mock('../host/iosLayoutMetrics', () => ({
  installIosLayoutMetricsBridge: mocks.installLayout,
  installIosAppearanceBridge: mocks.installAppearance,
  notifyIosAppReady: mocks.notifyReady
}))
vi.mock('@renderer/i18n', () => {
  mocks.order.push('i18n')
  return {}
})
vi.mock('@renderer/assets/main.css', () => {
  mocks.order.push('css')
  return {}
})
vi.mock('@renderer/web/firstPaintBackground', () => ({
  settleFirstPaintBackground: mocks.settleFirstPaint
}))
vi.mock('@renderer/App', () => ({ default: () => null }))
vi.mock('react-dom/client', () => ({ createRoot: mocks.createRoot }))

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.resetModules()
  mocks.order.length = 0
  for (const mock of Object.values(mocks)) {
    if (Array.isArray(mock)) continue
    mock.mockReset()
  }
  mocks.installLayout.mockImplementation(() => undefined)
  mocks.installAppearance.mockImplementation(() => undefined)
  mocks.settleFirstPaint.mockImplementation(() => {
    mocks.order.push('first-paint')
  })
  mocks.subscribe.mockReturnValue(() => undefined)
  mocks.createHost.mockImplementation(async () => {
    mocks.order.push('host')
    return { events: { subscribe: mocks.subscribe } }
  })
  mocks.createRoot.mockImplementation(() => {
    mocks.order.push('create-root')
    return { render: mocks.render }
  })
  mocks.render.mockImplementation(() => {
    mocks.order.push('render')
  })
  document.body.innerHTML = '<div id="root"><p>sentinel</p></div>'
  delete (window as unknown as { api?: unknown }).api
})

describe('iOS main · SQLite reset 启动闸门', () => {
  it('MS-1 reset 挂住时 createHost 与渲染都不开始；释放后严格按序启动', async () => {
    const reset = deferred<void>()
    mocks.reset.mockImplementation(async () => {
      mocks.order.push('reset:start')
      await reset.promise
      mocks.order.push('reset:end')
    })

    await import('../main')
    await flushMicrotasks()

    expect(mocks.reset).toHaveBeenCalledTimes(1)
    expect(mocks.createHost).not.toHaveBeenCalled()
    expect(mocks.createRoot).not.toHaveBeenCalled()
    expect(mocks.render).not.toHaveBeenCalled()
    expect(document.getElementById('root')?.textContent).toBe('sentinel')
    expect((window as unknown as { api?: unknown }).api).toBeUndefined()
    expect(mocks.notifyReady).not.toHaveBeenCalled()

    reset.resolve()
    await vi.waitFor(() => expect(mocks.render).toHaveBeenCalledTimes(1))

    expect(mocks.order).toEqual([
      'reset:start',
      'reset:end',
      'host',
      'i18n',
      'css',
      'first-paint',
      'create-root',
      'render'
    ])
    expect(mocks.installLayout).toHaveBeenCalledTimes(1)
    expect(mocks.installAppearance).toHaveBeenCalledWith(mocks.subscribe)
    expect((window as unknown as { api?: unknown }).api).toEqual({
      events: { subscribe: mocks.subscribe }
    })
    expect(mocks.notifyReady).not.toHaveBeenCalled()
  })

  it('MS-2 reset 拒绝走启动失败路径，不创建宿主、不加载渲染层', async () => {
    const failure = new Error('native reset failed')
    mocks.reset.mockRejectedValue(failure)

    await import('../main')
    await vi.waitFor(() => expect(mocks.notifyReady).toHaveBeenCalledTimes(1))

    expect(mocks.createHost).not.toHaveBeenCalled()
    expect(mocks.createRoot).not.toHaveBeenCalled()
    expect(mocks.render).not.toHaveBeenCalled()
    expect(mocks.order).toEqual([])
    expect(document.getElementById('root')?.textContent).toContain('ShuviX 启动失败')
    expect(document.getElementById('root')?.textContent).toContain('native reset failed')
    expect((window as unknown as { api?: unknown }).api).toBeUndefined()
  })
})
