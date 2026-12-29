// @vitest-environment jsdom
/**
 * 设置页运行环境管理面板 RuntimeEnvSettings DOM 测试（SET-01..07）：
 *
 *   - SET-01：iOS 受限宿主（无 create/update/importImage，仅内置 ios-alpine）不渲染 [data-runtime-env-add]，卡片展示名称/类型/内置/默认标记与运行状态
 *   - SET-02：iOS 内置 unikernel 卡片点击不展开编辑表单，无 [data-runtime-env-delete]
 *   - SET-03：iOS 启停与准备按钮（start/stop/prepare）点击调用对应 API 并更新状态
 *   - SET-04：readiness === 'error' 且宿主无 importImage → 展示 [data-runtime-env-retry]，不展示 [data-runtime-env-import]
 *   - SET-05：回归 · 桌面完整能力（提供 create/update/importImage/delete）渲染 [data-runtime-env-add]，非内置卡片可展开含 [data-runtime-env-delete]，host 卡片不可展开
 *   - SET-06：回归 · 桌面 readiness === 'error' 且提供 importImage → 同时展示重试与导入按钮，导入成功衔接 prepare，未导入不调用 prepare
 *   - SET-07：实时状态推送（onStatus）与列表变更订阅（onChanged）更新 UI 且卸载时注销
 */
import { act } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import {
  DEFAULT_UNKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { RuntimeEnvSettings } from '../RuntimeEnvSettings'
import {
  flush,
  initEnI18n,
  installFakeApi,
  mountInto,
  type Mounted
} from '../../browser/__tests__/browserDomSupport'

const IOS_ENV_ID = 'ios-alpine'
const IOS_ENV_NAME = 'Alpine Linux (shuvix-execd)'
const CUSTOM_ENV_ID = 'vm-custom'

function makeIosEnv(): RuntimeEnvironment {
  return {
    id: IOS_ENV_ID,
    name: IOS_ENV_NAME,
    kind: 'unkernel',
    builtin: true,
    config: { ...DEFAULT_UNKERNEL_CONFIG, memoryMiB: 256 },
    capabilities: { mcpViaHost: true },
    createdAt: 0,
    updatedAt: 0
  }
}

function makeHostEnv(): RuntimeEnvironment {
  return {
    id: HOST_ENVIRONMENT_ID,
    name: 'Host',
    kind: 'host',
    builtin: true,
    capabilities: { mcpViaHost: true },
    createdAt: 0,
    updatedAt: 0
  }
}

function makeRemoteBuiltinEnv(over: Partial<RuntimeEnvironment> = {}): RuntimeEnvironment {
  return {
    id: HOST_ENVIRONMENT_ID,
    name: 'External shuvix-execd',
    kind: 'remote',
    builtin: true,
    isolated: false,
    remoteConfig: {
      endpoint: 'tcp://shuvix-runner:7767',
      authMode: 'psk',
      isolated: false,
      workspaceRoot: '/workspace'
    },
    capabilities: { mcpViaHost: true },
    createdAt: 0,
    updatedAt: 0,
    ...over
  }
}

function makeCustomEnv(over: Partial<RuntimeEnvironment> = {}): RuntimeEnvironment {
  return {
    id: CUSTOM_ENV_ID,
    name: 'My Alpine VM',
    kind: 'unkernel',
    builtin: false,
    config: { ...DEFAULT_UNKERNEL_CONFIG },
    capabilities: { mcpViaHost: true },
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
}

function makeStatus(
  envId: string,
  over: Partial<RuntimeEnvironmentStatus> = {}
): RuntimeEnvironmentStatus {
  return {
    envId,
    phase: 'stopped',
    readiness: 'ready',
    mountedProjects: [],
    ...over
  }
}

interface RuntimeEnvListResult {
  environments: RuntimeEnvironment[]
  defaultEnvironmentId: string
  statuses: Record<string, RuntimeEnvironmentStatus>
}

interface MockRuntimeEnvApi {
  list: Mock<() => Promise<RuntimeEnvListResult>>
  setDefault: Mock<(id: string) => Promise<{ defaultEnvironmentId: string }>>
  start: Mock<(id: string) => Promise<RuntimeEnvironmentStatus>>
  stop: Mock<(id: string) => Promise<RuntimeEnvironmentStatus>>
  prepare: Mock<(id: string) => Promise<RuntimeEnvironmentStatus>>
  onStatus: Mock<(cb: (st: RuntimeEnvironmentStatus) => void) => () => void>
  onChanged: Mock<(cb: () => void) => () => void>
  create?: Mock
  update?: Mock
  delete?: Mock
  importImage?: Mock
}

let m: Mounted | null = null
let statusListeners: Set<(st: RuntimeEnvironmentStatus) => void>
let changedListeners: Set<() => void>
let offStatusSpy: Mock<() => void>
let offChangedSpy: Mock<() => void>

function installRuntimeEnvApi(
  listResult: RuntimeEnvListResult,
  opts: { desktopCapabilities?: boolean } = {}
): MockRuntimeEnvApi {
  statusListeners = new Set()
  changedListeners = new Set()
  offStatusSpy = vi.fn()
  offChangedSpy = vi.fn()

  const runtimeEnv: MockRuntimeEnvApi = {
    list: vi.fn(async () => listResult),
    setDefault: vi.fn(async (id: string) => ({ defaultEnvironmentId: id })),
    start: vi.fn(async (id: string) => makeStatus(id, { phase: 'running', readiness: 'ready' })),
    stop: vi.fn(async (id: string) => makeStatus(id, { phase: 'stopped', readiness: 'ready' })),
    prepare: vi.fn(async (id: string) => makeStatus(id, { phase: 'stopped', readiness: 'ready' })),
    onStatus: vi.fn((cb: (st: RuntimeEnvironmentStatus) => void) => {
      statusListeners.add(cb)
      return () => {
        statusListeners.delete(cb)
        offStatusSpy()
      }
    }),
    onChanged: vi.fn((cb: () => void) => {
      changedListeners.add(cb)
      return () => {
        changedListeners.delete(cb)
        offChangedSpy()
      }
    })
  }

  if (opts.desktopCapabilities) {
    runtimeEnv.create = vi.fn(async () => makeCustomEnv())
    runtimeEnv.update = vi.fn(async () => makeCustomEnv())
    runtimeEnv.delete = vi.fn(async () => ({ success: true }))
    runtimeEnv.importImage = vi.fn(async () => ({ imported: false }))
  }

  const fakeApi = installFakeApi() as unknown as Record<string, unknown>
  fakeApi.runtimeEnv = runtimeEnv
  return runtimeEnv
}

async function mount(): Promise<void> {
  m = await mountInto(RuntimeEnvSettings, {})
  await flush()
}

async function clickAndFlush(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function card(id: string): HTMLElement | null {
  return m!.container.querySelector(`[data-runtime-env-card="${id}"]`)
}

beforeAll(async () => {
  await initEnI18n()
})

beforeEach(() => {
  m = null
})

afterEach(() => {
  m?.unmount()
  m = null
  document.body.innerHTML = ''
})

describe('RuntimeEnvSettings', () => {
  it('SET-01 iOS 受限宿主不渲染 [data-runtime-env-add]，卡片展示名称、类型、内置/默认标记与运行状态', async () => {
    installRuntimeEnvApi({
      environments: [makeIosEnv()],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, { phase: 'stopped', readiness: 'ready' })
      }
    })

    await mount()

    expect(m!.container.querySelector('[data-runtime-env-add]')).toBeNull()

    const c = card(IOS_ENV_ID)
    expect(c).not.toBeNull()
    expect(c!.textContent).toContain(IOS_ENV_NAME)
    expect(c!.textContent).toContain(en.runtimeEnv.kindUnkernel)
    expect(c!.textContent).toContain(en.runtimeEnv.builtinBadge)
    expect(c!.querySelector(`[data-runtime-env-default-badge="${IOS_ENV_ID}"]`)).not.toBeNull()

    const phaseEl = c!.querySelector('[data-runtime-env-phase]')
    expect(phaseEl).not.toBeNull()
    expect(phaseEl!.getAttribute('data-runtime-env-phase')).toBe('stopped')
    expect(phaseEl!.textContent).toContain(en.runtimeEnv.statusStopped)
  })

  it('SET-02 iOS 内置 unikernel 卡片点击不展开编辑表单，无 [data-runtime-env-delete]', async () => {
    installRuntimeEnvApi({
      environments: [makeIosEnv()],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, { phase: 'stopped', readiness: 'ready' })
      }
    })

    await mount()

    const c = card(IOS_ENV_ID)!
    const header = c.firstElementChild!
    await clickAndFlush(header)

    expect(c.querySelector(`[data-runtime-env-delete="${IOS_ENV_ID}"]`)).toBeNull()
    expect(c.querySelector('input')).toBeNull()
  })

  it('SET-03 iOS 启停与准备按钮（start / stop / prepare）点击调用对应 API 并更新状态', async () => {
    // 1. unprepared -> prepare -> ready (stopped)
    const rt = installRuntimeEnvApi({
      environments: [makeIosEnv()],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, { phase: 'stopped', readiness: 'unprepared' })
      }
    })

    await mount()

    const prepareBtn = m!.container.querySelector(`[data-runtime-env-prepare="${IOS_ENV_ID}"]`)
    expect(prepareBtn).not.toBeNull()
    await clickAndFlush(prepareBtn!)
    expect(rt.prepare).toHaveBeenCalledTimes(1)
    expect(rt.prepare).toHaveBeenCalledWith(IOS_ENV_ID)
    expect(
      card(IOS_ENV_ID)!
        .querySelector('[data-runtime-env-phase]')!
        .getAttribute('data-runtime-env-phase')
    ).toBe('stopped')

    // 2. stopped -> start -> running
    const startBtn = m!.container.querySelector(`[data-runtime-env-start="${IOS_ENV_ID}"]`)
    expect(startBtn).not.toBeNull()
    await clickAndFlush(startBtn!)
    expect(rt.start).toHaveBeenCalledTimes(1)
    expect(rt.start).toHaveBeenCalledWith(IOS_ENV_ID)
    expect(
      card(IOS_ENV_ID)!
        .querySelector('[data-runtime-env-phase]')!
        .getAttribute('data-runtime-env-phase')
    ).toBe('running')

    // 3. running -> stop -> stopped
    const stopBtn = m!.container.querySelector(`[data-runtime-env-stop="${IOS_ENV_ID}"]`)
    expect(stopBtn).not.toBeNull()
    await clickAndFlush(stopBtn!)
    expect(rt.stop).toHaveBeenCalledTimes(1)
    expect(rt.stop).toHaveBeenCalledWith(IOS_ENV_ID)
    expect(
      card(IOS_ENV_ID)!
        .querySelector('[data-runtime-env-phase]')!
        .getAttribute('data-runtime-env-phase')
    ).toBe('stopped')
  })

  it('SET-04 readiness === "error" 且宿主无 importImage → 展示 [data-runtime-env-retry]，不展示 [data-runtime-env-import]', async () => {
    const rt = installRuntimeEnvApi({
      environments: [makeIosEnv()],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, {
          phase: 'error',
          readiness: 'error',
          error: 'Boot failed'
        })
      }
    })

    await mount()

    const retryBtn = m!.container.querySelector(`[data-runtime-env-retry="${IOS_ENV_ID}"]`)
    const importBtn = m!.container.querySelector(`[data-runtime-env-import="${IOS_ENV_ID}"]`)
    expect(retryBtn).not.toBeNull()
    expect(importBtn).toBeNull()

    await clickAndFlush(retryBtn!)
    expect(rt.prepare).toHaveBeenCalledTimes(1)
    expect(rt.prepare).toHaveBeenCalledWith(IOS_ENV_ID)
  })

  it('SET-05 回归：桌面完整能力渲染 [data-runtime-env-add]，非内置卡片可展开含 [data-runtime-env-delete]，host 卡片不可展开', async () => {
    installRuntimeEnvApi(
      {
        environments: [makeHostEnv(), makeCustomEnv()],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, { phase: 'running' }),
          [CUSTOM_ENV_ID]: makeStatus(CUSTOM_ENV_ID, { phase: 'stopped' })
        }
      },
      { desktopCapabilities: true }
    )

    await mount()

    expect(m!.container.querySelector('[data-runtime-env-add]')).not.toBeNull()

    // host 卡片点击不可展开
    const hostCard = card(HOST_ENVIRONMENT_ID)!
    await clickAndFlush(hostCard.firstElementChild!)
    expect(hostCard.querySelector(`[data-runtime-env-delete="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(hostCard.querySelector('input')).toBeNull()

    // 非内置卡片点击可展开，含删除按钮
    const customCard = card(CUSTOM_ENV_ID)!
    await clickAndFlush(customCard.firstElementChild!)
    expect(customCard.querySelector(`[data-runtime-env-delete="${CUSTOM_ENV_ID}"]`)).not.toBeNull()
    expect(customCard.querySelector('input')).not.toBeNull()
  })

  it('SET-06 回归：桌面 readiness === "error" 且提供 importImage → 同时展示重试与导入按钮，导入成功衔接 prepare，未导入不调用 prepare', async () => {
    const rt = installRuntimeEnvApi(
      {
        environments: [makeHostEnv(), makeCustomEnv()],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, { phase: 'running' }),
          [CUSTOM_ENV_ID]: makeStatus(CUSTOM_ENV_ID, {
            phase: 'error',
            readiness: 'error',
            prepareError: 'Image missing'
          })
        }
      },
      { desktopCapabilities: true }
    )

    await mount()

    const retryBtn = m!.container.querySelector(`[data-runtime-env-retry="${CUSTOM_ENV_ID}"]`)
    const importBtn = m!.container.querySelector(`[data-runtime-env-import="${CUSTOM_ENV_ID}"]`)
    expect(retryBtn).not.toBeNull()
    expect(importBtn).not.toBeNull()

    // 取消导入：不调用 prepare
    rt.importImage!.mockResolvedValueOnce({ imported: false })
    await clickAndFlush(importBtn!)
    expect(rt.importImage).toHaveBeenCalledTimes(1)
    expect(rt.prepare).not.toHaveBeenCalled()

    // 导入成功：自动衔接 prepare
    rt.importImage!.mockResolvedValueOnce({ imported: true })
    await clickAndFlush(importBtn!)
    expect(rt.importImage).toHaveBeenCalledTimes(2)
    expect(rt.prepare).toHaveBeenCalledTimes(1)
    expect(rt.prepare).toHaveBeenCalledWith(CUSTOM_ENV_ID)
  })

  it('SET-07 实时状态推送（onStatus）与列表变更订阅（onChanged）更新 UI 且卸载时注销', async () => {
    let currentList: RuntimeEnvListResult = {
      environments: [makeIosEnv()],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, { phase: 'stopped', readiness: 'ready' })
      }
    }
    const rt = installRuntimeEnvApi(currentList)
    rt.list.mockImplementation(async () => currentList)

    await mount()

    expect(rt.onStatus).toHaveBeenCalledTimes(1)
    expect(rt.onChanged).toHaveBeenCalledTimes(1)
    expect(
      card(IOS_ENV_ID)!
        .querySelector('[data-runtime-env-phase]')!
        .getAttribute('data-runtime-env-phase')
    ).toBe('stopped')

    // 推送 running 状态
    await act(async () => {
      for (const fn of statusListeners) {
        fn(makeStatus(IOS_ENV_ID, { phase: 'running', readiness: 'ready' }))
      }
    })
    await flush()

    expect(
      card(IOS_ENV_ID)!
        .querySelector('[data-runtime-env-phase]')!
        .getAttribute('data-runtime-env-phase')
    ).toBe('running')

    // 推送列表变更（onChanged）触发重新拉取并渲染新环境
    currentList = {
      environments: [makeIosEnv(), makeCustomEnv({ id: 'vm-2', name: 'Added VM' })],
      defaultEnvironmentId: IOS_ENV_ID,
      statuses: {
        [IOS_ENV_ID]: makeStatus(IOS_ENV_ID, { phase: 'running', readiness: 'ready' }),
        'vm-2': makeStatus('vm-2', { phase: 'stopped', readiness: 'ready' })
      }
    }
    await act(async () => {
      for (const fn of changedListeners) {
        fn()
      }
    })
    await flush()

    expect(rt.list).toHaveBeenCalledTimes(2)
    expect(card('vm-2')).not.toBeNull()
    expect(card('vm-2')!.textContent).toContain('Added VM')

    // 卸载时注销两个订阅
    m!.unmount()
    m = null
    expect(offStatusSpy).toHaveBeenCalledTimes(1)
    expect(offChangedSpy).toHaveBeenCalledTimes(1)
    expect(statusListeners.size).toBe(0)
    expect(changedListeners.size).toBe(0)
  })

  it('UI-04 挂载模式仅保留 rw / ro（无 none），卡片摘要与编辑/新建表单均正确展示', async () => {
    const rwEnv = makeCustomEnv({
      id: 'vm-rw',
      name: 'RW VM',
      config: { ...DEFAULT_UNKERNEL_CONFIG, mountMode: 'rw' }
    })
    const roEnv = makeCustomEnv({
      id: 'vm-ro',
      name: 'RO VM',
      config: { ...DEFAULT_UNKERNEL_CONFIG, mountMode: 'ro' }
    })
    const rt = installRuntimeEnvApi(
      {
        environments: [makeHostEnv(), rwEnv, roEnv],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, { phase: 'running' }),
          'vm-rw': makeStatus('vm-rw', { phase: 'stopped' }),
          'vm-ro': makeStatus('vm-ro', { phase: 'stopped' })
        }
      },
      { desktopCapabilities: true }
    )

    await mount()

    // 1. 卡片摘要分别展示 rw / ro 挂载标签
    expect(card('vm-rw')!.textContent).toContain(en.runtimeEnv.summaryMountRw)
    expect(card('vm-ro')!.textContent).toContain(en.runtimeEnv.summaryMountRo)

    // 2. 展开编辑表单：挂载选项分段选择器恰好仅含 [mountRw, mountRo] 两项
    await clickAndFlush(card('vm-rw')!.firstElementChild!)
    const mountRowInEditor = [...card('vm-rw')!.querySelectorAll('div')].find(
      (el) =>
        el.textContent?.includes(en.runtimeEnv.mountLabel) &&
        el.querySelectorAll('button').length > 0 &&
        el.querySelectorAll('button').length <= 3
    )!
    expect(
      [...mountRowInEditor.querySelectorAll('button')].map((b) => b.textContent?.trim())
    ).toEqual([en.runtimeEnv.mountRw, en.runtimeEnv.mountRo])

    // 切换为 ro 并保存 -> update 收到 mountMode: 'ro'
    const roBtn = [...mountRowInEditor.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === en.runtimeEnv.mountRo
    )!
    await clickAndFlush(roBtn)
    const saveBtn = [...card('vm-rw')!.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === en.runtimeEnv.save
    )!
    await clickAndFlush(saveBtn)
    expect(rt.update).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'vm-rw',
        config: expect.objectContaining({ mountMode: 'ro' })
      })
    )

    // 3. 新建对话框：挂载选项分段选择器同样恰好仅含 [mountRw, mountRo] 两项
    await clickAndFlush(m!.container.querySelector('[data-runtime-env-add]')!)
    const dialog = m!.container.querySelector('[data-runtime-env-create-dialog]')!
    const mountRowInDialog = [...dialog.querySelectorAll('div')].find(
      (el) =>
        el.textContent?.includes(en.runtimeEnv.mountLabel) &&
        el.querySelectorAll('button').length > 0 &&
        el.querySelectorAll('button').length <= 3
    )!
    expect(
      [...mountRowInDialog.querySelectorAll('button')].map((b) => b.textContent?.trim())
    ).toEqual([en.runtimeEnv.mountRw, en.runtimeEnv.mountRo])
  })

  it('E-01 外部默认 remote 环境展示 kindRemote / remoteDesc、隐藏新建/启停/准备/编辑/删除按钮且无凭据泄露', async () => {
    const remoteEnv = makeRemoteBuiltinEnv()
    installRuntimeEnvApi(
      {
        environments: [remoteEnv],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, {
            phase: 'running',
            readiness: 'ready'
          })
        }
      },
      // 即使桌面 API 上存在 create/update/delete/importImage，外部 remote 内置环境激活时也应隐藏新建与编辑
      { desktopCapabilities: true }
    )

    await mount()

    // 隐藏新建按钮
    expect(m!.container.querySelector('[data-runtime-env-add]')).toBeNull()

    const c = card(HOST_ENVIRONMENT_ID)
    expect(c).not.toBeNull()
    expect(c!.textContent).toContain('External shuvix-execd')
    expect(c!.textContent).toContain(en.runtimeEnv.kindRemote)
    expect(c!.textContent).toContain(
      en.runtimeEnv.remoteDesc.replace('{{endpoint}}', 'tcp://shuvix-runner:7767')
    )
    expect(c!.textContent).toContain(en.runtimeEnv.builtinBadge)
    expect(
      c!.querySelector(`[data-runtime-env-default-badge="${HOST_ENVIRONMENT_ID}"]`)
    ).not.toBeNull()
    expect(
      c!.querySelector('[data-runtime-env-phase]')?.getAttribute('data-runtime-env-phase')
    ).toBe('running')

    // 隐藏启停/准备/重试/导入/删除按钮
    expect(c!.querySelector(`[data-runtime-env-start="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(c!.querySelector(`[data-runtime-env-stop="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(c!.querySelector(`[data-runtime-env-prepare="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(c!.querySelector(`[data-runtime-env-retry="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(c!.querySelector(`[data-runtime-env-import="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()
    expect(c!.querySelector(`[data-runtime-env-delete="${HOST_ENVIRONMENT_ID}"]`)).toBeNull()

    // 点击卡片头不展开编辑表单
    await clickAndFlush(c!.firstElementChild!)
    expect(c!.querySelector('input')).toBeNull()

    // DOM 中绝不含敏感凭据字段名
    const fullHtml = m!.container.innerHTML
    expect(fullHtml).not.toMatch(/pskHex|authToken/i)
  })

  it('E-02 unkernel 回归：渲染 kindUnkernel 名称且 DOM 中不出现旧拼写 unikernel', async () => {
    installRuntimeEnvApi(
      {
        environments: [makeHostEnv(), makeCustomEnv()],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: makeStatus(HOST_ENVIRONMENT_ID, { phase: 'running' }),
          [CUSTOM_ENV_ID]: makeStatus(CUSTOM_ENV_ID, { phase: 'stopped', readiness: 'ready' })
        }
      },
      { desktopCapabilities: true }
    )

    await mount()

    const customCard = card(CUSTOM_ENV_ID)!
    expect(customCard.textContent).toContain(en.runtimeEnv.kindUnkernel)
    expect(m!.container.textContent).not.toMatch(/unikernel/i)

    // 展开新建对话框同样不出现旧拼写
    await clickAndFlush(m!.container.querySelector('[data-runtime-env-add]')!)
    expect(m!.container.textContent).not.toMatch(/unikernel/i)
  })
})
