// @vitest-environment jsdom
/**
 * RE-01 ~ RE-16 —— RuntimeEnvPanel DOM 单元测试（含 DEF-5 回归验证 RE-15 / RE-16）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import {
  HOST_ENVIRONMENT_ID,
  type RuntimeEnvironment,
  type RuntimeEnvironmentStatus
} from '@shuvix/chat-protocol/runtimeEnvironment'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import type { EnvSkillsResult, Skill, SkillGroup } from '../../../../../main/types/skill'

const rec = vi.hoisted(() => ({
  menus: [] as ContextMenuItem[][],
  pick: null as string | null,
  appEvents: new Map<string, Set<() => void>>(),
  chatState: {
    activeSessionId: null as string | null,
    sessions: [] as Array<{
      id: string
      projectId?: string | null
      settings?: { notebookPath?: string }
    }>
  },
  setSessions: vi.fn(),
  sessionList: vi.fn(async () => [] as unknown[]),
  statusListeners: new Set<(s: RuntimeEnvironmentStatus) => void>(),
  changedListeners: new Set<() => void>(),
  offStatusSpies: [] as Array<ReturnType<typeof vi.fn>>,
  offChangedSpies: [] as Array<ReturnType<typeof vi.fn>>
}))

vi.mock('@shuvix/app-shell', async () => {
  const { createElement: h } = await import('react')
  return {
    AnimatedCollapse: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
      open ? h('div', { 'data-collapse-open': 'true' }, children) : null,
    RowMenuButton: ({
      onOpen,
      className
    }: {
      onOpen: (e: React.MouseEvent) => void
      className?: string
    }) =>
      h(
        'button',
        {
          type: 'button',
          'data-row-menu': '',
          className,
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation()
            onOpen(e)
          }
        },
        '...'
      ),
    SessionGroup: ({
      label,
      nav
    }: {
      label: string
      nav?: { key: string; count: number; onOpen: () => void }
    }) =>
      nav
        ? h(
            'button',
            {
              type: 'button',
              'data-group-nav': nav.key,
              onClick: nav.onOpen
            },
            h('span', { 'data-group-label': '' }, label),
            h('span', { 'data-group-count': '' }, String(nav.count))
          )
        : null,
    useContextMenu:
      () =>
      async (
        _e: React.MouseEvent,
        items: ContextMenuItem[],
        onSelect: (action: string) => void
      ) => {
        rec.menus.push(items)
        if (rec.pick !== null && items.some((it) => it.id === rec.pick)) {
          onSelect(rec.pick)
        }
      },
    useFocusDim: () => ({ focusMode: false, dim: false })
  }
})

vi.mock('@shuvix/chat-ui', async () => {
  const { useEffect, useRef } = await import('react')
  const getState = (): {
    activeSessionId: string | null
    sessions: typeof rec.chatState.sessions
    setSessions: (sessions: typeof rec.chatState.sessions) => void
  } => ({
    ...rec.chatState,
    setSessions: (sessions: typeof rec.chatState.sessions): void => {
      rec.chatState.sessions = sessions
      rec.setSessions(sessions)
    }
  })
  return {
    useChatStore: Object.assign(
      (selector: (s: ReturnType<typeof getState>) => unknown) => selector(getState()),
      { getState }
    ),
    getChatApi: () => ({
      session: { list: rec.sessionList }
    }),
    useAppEvent: (type: string, handler: () => void) => {
      const ref = useRef(handler)
      ref.current = handler
      useEffect(() => {
        const fn = (): void => ref.current()
        if (!rec.appEvents.has(type)) rec.appEvents.set(type, new Set())
        rec.appEvents.get(type)!.add(fn)
        return () => {
          rec.appEvents.get(type)?.delete(fn)
        }
      }, [type])
    },
    useDialogClose: (onClose: () => void) => ({
      closing: false,
      handleClose: onClose
    })
  }
})

vi.mock('../../common/ConfirmDialog', async () => {
  const { createElement: h } = await import('react')
  return {
    ConfirmDialog: ({
      title,
      description,
      confirmText,
      cancelText,
      onConfirm,
      onCancel
    }: {
      title: string
      description?: string
      confirmText?: string
      cancelText?: string
      onConfirm: () => void
      onCancel: () => void
    }) =>
      h(
        'div',
        { 'data-confirm-dialog': '' },
        h('div', { 'data-confirm-title': '' }, title),
        description ? h('div', { 'data-confirm-desc': '' }, description) : null,
        h('button', { type: 'button', 'data-confirm-cancel': '', onClick: onCancel }, cancelText),
        h('button', { type: 'button', 'data-confirm-ok': '', onClick: onConfirm }, confirmText)
      )
  }
})

import { useRuntimeEnvStore } from '../../../stores/runtimeEnvStore'
import { RuntimeEnvPanel, type RuntimeEnvPanelProps } from '../RuntimeEnvPanel'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const makeHostEnv = (): RuntimeEnvironment => ({
  id: HOST_ENVIRONMENT_ID,
  name: 'Local Host',
  kind: 'host',
  builtin: true,
  isolated: false,
  capabilities: { mcpViaHost: true },
  createdAt: 1,
  updatedAt: 1
})

const makeRemoteEnv = (over: Partial<RuntimeEnvironment> = {}): RuntimeEnvironment => ({
  id: 'remote-1',
  name: 'Remote Runner',
  kind: 'remote',
  builtin: true,
  isolated: true,
  remoteConfig: {
    endpoint: 'tcp://runner.internal:7767',
    authMode: 'psk',
    isolated: true,
    workspaceRoot: '/srv/workspaces',
    // 故意在对象里附带敏感字段以验证详情弹窗绝不泄漏
    ...({ psk: 'SUPER-SECRET-PSK-999' } as Record<string, unknown>)
  },
  capabilities: { mcpViaHost: true },
  createdAt: 1,
  updatedAt: 1,
  ...over
})

const makeUnkernelEnv = (
  id = 'uk-1',
  name = 'Alpine Dev',
  over: Partial<RuntimeEnvironment> = {}
): RuntimeEnvironment => ({
  id,
  name,
  kind: 'unkernel',
  builtin: false,
  isolated: true,
  config: {
    distro: 'alpine',
    memoryMiB: 1024,
    diskSizeMiB: 4096,
    mountMode: 'rw',
    networkMode: 'host-proxy'
  },
  capabilities: { mcpViaHost: true },
  createdAt: 1,
  updatedAt: 1,
  ...over
})

const makeSkill = (name: string, basePath: string, over: Partial<Skill> = {}): Skill => ({
  name,
  description: `${name} desc`,
  content: 'body',
  basePath,
  isEnabled: true,
  source: 'default',
  ...over
})

const makeGroup = (over: Partial<SkillGroup> & Pick<SkillGroup, 'dirName'>): SkillGroup => ({
  dirPath: `/skills/${over.dirName}`,
  isDefault: false,
  isShared: false,
  isEnabled: true,
  skills: [],
  ...over
})

interface MockWindowApi {
  runtimeEnv: {
    list: ReturnType<typeof vi.fn>
    setDefault: ReturnType<typeof vi.fn>
    create?: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
    prepare: ReturnType<typeof vi.fn>
    importImage?: ReturnType<typeof vi.fn>
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
    onStatus: ReturnType<typeof vi.fn>
    onChanged: ReturnType<typeof vi.fn>
  }
  skill: {
    listByEnv: ReturnType<typeof vi.fn>
    openNote: ReturnType<typeof vi.fn>
    update: ReturnType<typeof vi.fn>
    setGroupEnabled: ReturnType<typeof vi.fn>
    deleteDefault: ReturnType<typeof vi.fn>
    removeExternalDir: ReturnType<typeof vi.fn>
    addExternalDir: ReturnType<typeof vi.fn>
    pickExternalDir: ReturnType<typeof vi.fn>
  }
  app: {
    openFolder: ReturnType<typeof vi.fn>
  }
}

let api: MockWindowApi
let container: HTMLDivElement
let root: Root
let clipboardWrite: ReturnType<typeof vi.fn>

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function mount(props: Partial<RuntimeEnvPanelProps> = {}): Promise<void> {
  const fullProps: RuntimeEnvPanelProps = {
    active: true,
    onSelectSession: vi.fn(),
    ...props
  }
  await act(async () => {
    root.render(createElement(RuntimeEnvPanel, fullProps))
  })
  await flush()
}

function emitAppEvent(type: string): void {
  act(() => {
    for (const fn of rec.appEvents.get(type) ?? []) fn()
  })
}

function emitStatus(status: RuntimeEnvironmentStatus): void {
  act(() => {
    for (const fn of rec.statusListeners) fn(status)
  })
}

function emitChanged(): void {
  act(() => {
    for (const fn of rec.changedListeners) fn()
  })
}

const el = (sel: string): HTMLElement => {
  const found = container.querySelector(sel) as HTMLElement | null
  if (!found) throw new Error(`Expected element ${sel} to exist`)
  return found
}

async function openContextMenu(
  target: Element,
  pickId: string | null = null
): Promise<ContextMenuItem[]> {
  rec.pick = pickId
  const before = rec.menus.length
  await act(async () => {
    target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  })
  await flush()
  expect(rec.menus.length).toBe(before + 1)
  return rec.menus[rec.menus.length - 1]
}

const menuIds = (items: ContextMenuItem[]): string[] => items.map((it) => it.id ?? it.type ?? '?')

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  rec.menus.length = 0
  rec.pick = null
  rec.appEvents.clear()
  rec.chatState.activeSessionId = null
  rec.chatState.sessions = []
  rec.setSessions.mockClear()
  rec.sessionList.mockReset().mockResolvedValue([])
  rec.statusListeners.clear()
  rec.changedListeners.clear()
  rec.offStatusSpies.length = 0
  rec.offChangedSpies.length = 0

  useRuntimeEnvStore.setState({
    environments: [],
    defaultEnvironmentId: HOST_ENVIRONMENT_ID,
    statuses: {},
    loaded: false
  })

  api = {
    runtimeEnv: {
      list: vi.fn(async () => ({
        environments: [makeHostEnv()],
        defaultEnvironmentId: HOST_ENVIRONMENT_ID,
        statuses: {
          [HOST_ENVIRONMENT_ID]: {
            envId: HOST_ENVIRONMENT_ID,
            phase: 'running',
            mountedProjects: []
          }
        }
      })),
      setDefault: vi.fn(async () => ({ defaultEnvironmentId: HOST_ENVIRONMENT_ID })),
      create: vi.fn(async (p: { name: string }) => makeUnkernelEnv('uk-new', p.name)),
      update: vi.fn(async (p: { id: string; name: string }) => makeUnkernelEnv(p.id, p.name)),
      delete: vi.fn(async () => ({ success: true })),
      prepare: vi.fn(async (id: string) => ({
        envId: id,
        phase: 'stopped',
        readiness: 'ready',
        mountedProjects: []
      })),
      importImage: vi.fn(async () => ({ imported: true, filePath: '/tmp/alpine.erofs' })),
      start: vi.fn(async (id: string) => ({
        envId: id,
        phase: 'running',
        readiness: 'ready',
        mountedProjects: []
      })),
      stop: vi.fn(async (id: string) => ({
        envId: id,
        phase: 'stopped',
        readiness: 'ready',
        mountedProjects: []
      })),
      onStatus: vi.fn((cb: (s: RuntimeEnvironmentStatus) => void) => {
        rec.statusListeners.add(cb)
        const off = vi.fn(() => {
          rec.statusListeners.delete(cb)
        })
        rec.offStatusSpies.push(off)
        return off
      }),
      onChanged: vi.fn((cb: () => void) => {
        rec.changedListeners.add(cb)
        const off = vi.fn(() => {
          rec.changedListeners.delete(cb)
        })
        rec.offChangedSpies.push(off)
        return off
      })
    },
    skill: {
      listByEnv: vi.fn(
        async ({ envId }: { envId?: string }): Promise<EnvSkillsResult> => ({
          envId: envId ?? HOST_ENVIRONMENT_ID,
          state: 'ready',
          defaultDir: '/home/u/.shuvix/skills',
          groups: [
            makeGroup({
              dirName: 'default',
              dirPath: '/home/u/.shuvix/skills',
              isDefault: true,
              skills: []
            })
          ]
        })
      ),
      openNote: vi.fn(async () => ({ id: 'note-1' })),
      update: vi.fn(async () => ({ success: true })),
      setGroupEnabled: vi.fn(async () => ({ success: true })),
      deleteDefault: vi.fn(async () => ({ success: true })),
      removeExternalDir: vi.fn(async () => ({ success: true })),
      addExternalDir: vi.fn(async () => ({ success: true })),
      pickExternalDir: vi.fn(async () => ({ success: true, path: '/Users/u/ext-skills' }))
    },
    app: {
      openFolder: vi.fn(async () => ({ success: true }))
    }
  }
  ;(window as unknown as { api: unknown }).api = api

  clipboardWrite = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWrite }
  })

  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('RuntimeEnvPanel（RE-01..16）', () => {
  it('RE-01 统一展示 host / remote / unkernel、状态点、默认徽标，且无 Experimental 标记', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeRemoteEnv(), makeUnkernelEnv('uk-1', 'Alpine Dev')],
      defaultEnvironmentId: 'uk-1',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'remote-1': { envId: 'remote-1', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'stopped', readiness: 'ready', mountedProjects: [] }
      }
    })

    await mount()

    expect(container.querySelector('[data-runtime-env-row="host"]')).not.toBeNull()
    expect(container.querySelector('[data-runtime-env-row="remote-1"]')).not.toBeNull()
    expect(container.querySelector('[data-runtime-env-row="uk-1"]')).not.toBeNull()
    expect(
      el('[data-runtime-env-row="host"] [data-runtime-env-phase]').getAttribute(
        'data-runtime-env-phase'
      )
    ).toBe('running')
    expect(
      el('[data-runtime-env-row="uk-1"] [data-runtime-env-phase]').getAttribute(
        'data-runtime-env-phase'
      )
    ).toBe('stopped')
    expect(container.querySelector('[data-runtime-env-default-badge="uk-1"]')).not.toBeNull()
    expect(container.querySelector('[data-runtime-env-default-badge="host"]')).toBeNull()
    expect(container.textContent).not.toContain(en.experimental.tag)
  })

  it('RE-02 默认环境初始展开拉取 listByEnv，展示共用/外部/默认目录、禁用样式与空提示', async () => {
    api.skill.listByEnv.mockResolvedValueOnce({
      envId: 'host',
      state: 'ready',
      defaultDir: '/home/u/.shuvix/skills',
      groups: [
        makeGroup({
          dirName: 'default',
          dirPath: '/home/u/.shuvix/skills',
          isDefault: true,
          skills: [makeSkill('deploy', '/home/u/.shuvix/skills/deploy', { isEnabled: false })]
        }),
        makeGroup({
          dirName: 'claude',
          dirPath: '/home/u/.claude/skills',
          isShared: true,
          label: '~/.claude/skills',
          isEnabled: false,
          skills: [
            makeSkill('claude:review', '/home/u/.claude/skills/review', {
              source: 'shared',
              dirName: 'claude'
            })
          ]
        }),
        makeGroup({
          dirName: 'team',
          dirPath: '/opt/team',
          isEnabled: true,
          skills: [
            makeSkill('team:lint', '/opt/team/lint', { source: 'external', dirName: 'team' })
          ]
        })
      ]
    })

    await mount()

    // 默认环境展开后呈现「技能」集合（默认收起，不提前拉取），点击「技能」才懒加载 listByEnv
    expect(api.skill.listByEnv).not.toHaveBeenCalled()
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
    })
    await flush()

    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'host' })
    expect(el('[data-env-skill-folder="host:claude"]').hasAttribute('data-skill-off')).toBe(true)
    expect(el('[data-env-skill-folder="host:team"]').hasAttribute('data-skill-off')).toBe(false)
    expect(el('[data-env-skill-folder="host:team"]').className).toContain('sb-depth-1')
    expect(el('[data-env-skill-row="host:deploy"]').hasAttribute('data-skill-off')).toBe(true)
    expect(el('[data-env-skill-row="host:deploy"]').className).toContain('sb-depth-1')

    // 展开 team 目录看到其技能（缩进 2 级，深于文件夹）
    await act(async () => {
      el('[data-env-skill-folder="host:team"]').click()
    })
    const nestedRow = el('[data-env-skill-row="host:team:lint"]')
    expect(nestedRow.className).toContain('sb-depth-2')

    // 空环境显示 skillsEmpty 提示
    api.skill.listByEnv.mockResolvedValueOnce({
      envId: 'host',
      state: 'ready',
      defaultDir: '/home/u/.shuvix/skills',
      groups: [makeGroup({ dirName: 'default', isDefault: true, skills: [] })]
    })
    emitAppEvent('skill.changed')
    await flush()
    expect(container.textContent).toContain(en.runtimeEnv.skillsEmpty)
  })

  it('RE-03 离线非默认环境展开绝不冷启，展示离线提示、启动按钮与离线外部目录并支持确认移除（带 envId）', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'stopped', readiness: 'ready', mountedProjects: [] }
      }
    })
    api.skill.listByEnv.mockImplementation(async ({ envId }: { envId: string }) =>
      envId === 'uk-1'
        ? {
            envId: 'uk-1',
            state: 'offline',
            groups: [makeGroup({ dirName: 'oldExt', dirPath: '/opt/old', skills: [] })]
          }
        : { envId: 'host', state: 'ready', groups: [] }
    )

    await mount()

    // 展开 uk-1 → 绝不调 start，直接展示离线提示与启动按钮
    await act(async () => {
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()

    expect(api.runtimeEnv.start).not.toHaveBeenCalled()
    expect(container.textContent).toContain(en.runtimeEnv.skillsOfflineHint)
    expect(container.querySelector('[data-runtime-env-start="uk-1"]')).not.toBeNull()

    // 展开 uk-1 内的「技能」集合 → 仍不调 start，展示离线外部目录
    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
    })
    await flush()
    expect(api.runtimeEnv.start).not.toHaveBeenCalled()
    expect(container.querySelector('[data-env-skill-folder="uk-1:oldExt"]')).not.toBeNull()

    // 右键离线外部目录选移除 → 弹出确认框 → 确认调 removeExternalDir({ name: 'oldExt', envId: 'uk-1' })
    await openContextMenu(el('[data-env-skill-folder="uk-1:oldExt"]'), 'remove')
    expect(container.querySelector('[data-confirm-dialog]')).not.toBeNull()
    await act(async () => {
      el('[data-confirm-ok]').click()
    })
    await flush()
    expect(api.skill.removeExternalDir).toHaveBeenCalledWith({ name: 'oldExt', envId: 'uk-1' })
  })

  it('RE-04 unprepared / error 状态展示准备/重试按钮与错误详情，点击调 prepare', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': {
          envId: 'uk-1',
          phase: 'stopped',
          readiness: 'error',
          prepareError: 'Image checksum mismatch',
          mountedProjects: []
        }
      }
    })
    api.skill.listByEnv.mockImplementation(async ({ envId }: { envId: string }) =>
      envId === 'uk-1'
        ? { envId: 'uk-1', state: 'offline', groups: [] }
        : { envId: 'host', state: 'ready', groups: [] }
    )

    await mount()
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()
    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
    })
    await flush()

    expect(container.textContent).toContain('Image checksum mismatch')
    const prepBtn = el('[data-runtime-env-prepare="uk-1"]')
    expect(prepBtn.textContent).toContain(en.runtimeEnv.retryPrepare)

    await act(async () => {
      prepBtn.click()
    })
    await flush()
    expect(api.runtimeEnv.prepare).toHaveBeenCalledWith('uk-1')
  })

  it('RE-05 listByEnv 返回 error 或 reject 时展示错误并支持重试', async () => {
    api.skill.listByEnv
      .mockResolvedValueOnce({
        envId: 'host',
        state: 'error',
        groups: [],
        error: 'execd unreachable'
      })
      .mockRejectedValueOnce(new Error('IPC broken'))
      .mockResolvedValueOnce({
        envId: 'host',
        state: 'ready',
        groups: [
          makeGroup({
            dirName: 'default',
            isDefault: true,
            skills: [makeSkill('ok-skill', '/home/u/.shuvix/skills/ok-skill')]
          })
        ]
      })

    await mount()
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
    })
    await flush()
    expect(container.textContent).toContain('execd unreachable')

    const retryBtn1 = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(en.runtimeEnv.retryPrepare)
    )!
    await act(async () => {
      retryBtn1.click()
    })
    await flush()
    expect(container.textContent).toContain('IPC broken')

    const retryBtn2 = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes(en.runtimeEnv.retryPrepare)
    )!
    await act(async () => {
      retryBtn2.click()
    })
    await flush()
    expect(container.querySelector('[data-env-skill-row="host:ok-skill"]')).not.toBeNull()
  })

  it('RE-06 环境菜单：设为默认、准备、导入镜像成功后跟进准备、启停、配置/详情、删除', async () => {
    const ukReady = makeUnkernelEnv('uk-ready', 'Ready VM')
    const ukErr = makeUnkernelEnv('uk-err', 'Broken VM')
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), ukReady, ukErr],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-ready': {
          envId: 'uk-ready',
          phase: 'stopped',
          readiness: 'ready',
          mountedProjects: []
        },
        'uk-err': { envId: 'uk-err', phase: 'stopped', readiness: 'error', mountedProjects: [] }
      }
    })

    await mount()

    // host 菜单有 details 无 delete/configure
    const hostItems = await openContextMenu(el('[data-runtime-env-row="host"]'), 'details')
    expect(menuIds(hostItems)).toContain('details')
    expect(menuIds(hostItems)).not.toContain('delete')
    expect(container.querySelector('[data-runtime-env-details-dialog]')).not.toBeNull()

    // uk-ready: set-default / start / configure / delete
    await openContextMenu(el('[data-runtime-env-row="uk-ready"]'), 'set-default')
    expect(api.runtimeEnv.setDefault).toHaveBeenCalledWith('uk-ready')

    await openContextMenu(el('[data-runtime-env-row="uk-ready"]'), 'start')
    expect(api.runtimeEnv.start).toHaveBeenCalledWith('uk-ready')

    // 启动后变为 running → 菜单提供 stop
    await openContextMenu(el('[data-runtime-env-row="uk-ready"]'), 'stop')
    expect(api.runtimeEnv.stop).toHaveBeenCalledWith('uk-ready')

    // uk-err: import-image 成功后自动跟进 prepare
    await openContextMenu(el('[data-runtime-env-row="uk-err"]'), 'import-image')
    expect(api.runtimeEnv.importImage).toHaveBeenCalledWith('alpine')
    expect(api.runtimeEnv.prepare).toHaveBeenCalledWith('uk-err')

    // uk-ready: delete → 弹出确认框 → 确认调 runtimeEnv.delete
    await openContextMenu(el('[data-runtime-env-row="uk-ready"]'), 'delete')
    expect(container.querySelector('[data-confirm-dialog]')).not.toBeNull()
    await act(async () => {
      el('[data-confirm-ok]').click()
    })
    await flush()
    expect(api.runtimeEnv.delete).toHaveBeenCalledWith('uk-ready')
  })

  it('RE-07 点击技能打开带 envId 的笔记本会话并高亮活跃态（同名跨环境不高亮），openNote 失败重扫', async () => {
    const onSelectSession = vi.fn()
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] }
      }
    })
    api.skill.listByEnv.mockImplementation(async ({ envId }: { envId: string }) => ({
      envId,
      state: 'ready',
      defaultDir: envId === 'host' ? '/home/host/.shuvix/skills' : '/home/guest/.shuvix/skills',
      groups: [
        makeGroup({
          dirName: 'default',
          isDefault: true,
          skills: [
            makeSkill(
              'deploy',
              envId === 'host'
                ? '/home/host/.shuvix/skills/deploy'
                : '/home/guest/.shuvix/skills/deploy'
            )
          ]
        })
      ]
    }))

    // 活跃会话是 uk-1 的 deploy 技能笔记
    rec.chatState.activeSessionId = 'sess-uk-deploy'
    rec.chatState.sessions = [
      {
        id: 'sess-uk-deploy',
        projectId: '__skills:uk-1:default__',
        settings: { notebookPath: 'deploy/SKILL.md' }
      }
    ]

    await mount({ onSelectSession })
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()
    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
    })
    await flush()

    // 只有 uk-1 的 deploy 高亮，host 同名 deploy 不高亮
    expect(el('[data-env-skill-row="uk-1:deploy"]').className).toContain('bg-bg-active')
    expect(el('[data-env-skill-row="host:deploy"]').className).not.toContain('bg-bg-active')

    // 点击 uk-1 的 deploy → 调 openNote({ name, title, envId }) + session.list + onSelectSession
    api.skill.openNote.mockResolvedValueOnce({ id: 'sess-new' })
    rec.sessionList.mockResolvedValueOnce([{ id: 'sess-new' }])
    await act(async () => {
      el('[data-env-skill-row="uk-1:deploy"]').click()
    })
    await flush()
    expect(api.skill.openNote).toHaveBeenCalledWith({
      name: 'deploy',
      title: 'deploy',
      envId: 'uk-1'
    })
    expect(onSelectSession).toHaveBeenCalledWith('sess-new')

    // openNote 失败时重扫 listByEnv('uk-1')
    api.skill.listByEnv.mockClear()
    api.skill.openNote.mockRejectedValueOnce(new Error('not found'))
    await act(async () => {
      el('[data-env-skill-row="uk-1:deploy"]').click()
    })
    await flush()
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'uk-1' })
  })

  it('RE-08 技能/目录开关、默认技能删除确认、host 打开目录 vs unkernel 复制路径、共用目录无移除项', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] }
      }
    })
    api.skill.listByEnv.mockImplementation(async ({ envId }: { envId: string }) => ({
      envId,
      state: 'ready',
      defaultDir: envId === 'host' ? '/host/skills' : '/guest/skills',
      groups: [
        makeGroup({
          dirName: 'default',
          dirPath: envId === 'host' ? '/host/skills' : '/guest/skills',
          isDefault: true,
          skills: [
            makeSkill('deploy', envId === 'host' ? '/host/skills/deploy' : '/guest/skills/deploy')
          ]
        }),
        makeGroup({
          dirName: 'claude',
          dirPath: envId === 'host' ? '/host/.claude/skills' : '/guest/.claude/skills',
          isShared: true,
          label: '~/.claude/skills',
          skills: []
        })
      ]
    }))

    await mount()
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()
    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
    })
    await flush()

    // host 共用目录菜单：无 remove，open-or-copy 调 openFolder
    const hostSharedMenu = await openContextMenu(
      el('[data-env-skill-folder="host:claude"]'),
      'open-or-copy'
    )
    expect(menuIds(hostSharedMenu)).toEqual(['toggle', 'open-or-copy'])
    expect(api.app.openFolder).toHaveBeenCalledWith('/host/.claude/skills')

    // uk-1 共用目录菜单：open-or-copy 调 clipboard.writeText，toggle 透传 envId='uk-1'
    await openContextMenu(el('[data-env-skill-folder="uk-1:claude"]'), 'open-or-copy')
    expect(clipboardWrite).toHaveBeenCalledWith('/guest/.claude/skills')

    await openContextMenu(el('[data-env-skill-folder="uk-1:claude"]'), 'toggle')
    expect(api.skill.setGroupEnabled).toHaveBeenCalledWith({
      dirName: 'claude',
      isEnabled: false,
      envId: 'uk-1'
    })

    // uk-1 默认技能开关 + 删除确认
    await openContextMenu(el('[data-env-skill-row="uk-1:deploy"]'), 'toggle')
    expect(api.skill.update).toHaveBeenCalledWith({
      name: 'deploy',
      isEnabled: false,
      envId: 'uk-1'
    })

    await openContextMenu(el('[data-env-skill-row="uk-1:deploy"]'), 'delete')
    expect(container.querySelector('[data-confirm-dialog]')).not.toBeNull()
    await act(async () => {
      el('[data-confirm-ok]').click()
    })
    await flush()
    expect(api.skill.deleteDefault).toHaveBeenCalledWith({ name: 'deploy', envId: 'uk-1' })
  })

  it('RE-09 添加外部技能目录：host 走 pickExternalDir（成功/canceled/unavailable 降级手动），unkernel 直接开手动路径弹窗并透传 envId', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] }
      }
    })

    await mount()
    await act(async () => {
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()

    // 1. host + pickExternalDir canceled → 不开弹窗
    api.skill.pickExternalDir.mockResolvedValueOnce({ success: false, reason: 'canceled' })
    await openContextMenu(el('[data-env-skills-group="host"]'), 'add-skill-dir')
    expect(container.querySelector('[data-skill-dir-dialog]')).toBeNull()

    // 2. host + pickExternalDir 成功 → 打开只读路径弹窗（1 个输入框）
    api.skill.pickExternalDir.mockResolvedValueOnce({ success: true, path: '/Users/u/my-pack' })
    await openContextMenu(el('[data-env-skills-group="host"]'), 'add-skill-dir')
    const hostDialog = el('[data-skill-dir-dialog]')
    expect(hostDialog.querySelectorAll('input')).toHaveLength(1)
    expect(hostDialog.querySelector('input')!.value).toBe('my-pack')
    // 关闭弹窗
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()

    // 3. host + pickExternalDir unavailable → 降级手动路径弹窗（2 个输入框）
    api.skill.pickExternalDir.mockResolvedValueOnce({ success: false, reason: 'unavailable' })
    await openContextMenu(el('[data-env-skills-group="host"]'), 'add-skill-dir')
    expect(el('[data-skill-dir-dialog]').querySelectorAll('input')).toHaveLength(2)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    await flush()

    // 4. unkernel 直接开手动路径弹窗，不调 pickExternalDir，提交时透传 envId='uk-1'
    api.skill.pickExternalDir.mockClear()
    await openContextMenu(el('[data-env-skills-group="uk-1"]'), 'add-skill-dir')
    expect(api.skill.pickExternalDir).not.toHaveBeenCalled()
    const ukDialog = el('[data-skill-dir-dialog]')
    const [pathInput, nameInput] = [...ukDialog.querySelectorAll('input')]
    setInputValue(pathInput, '/opt/uk-skills')
    expect(nameInput.value).toBe('uk-skills')
    const addBtn = [...ukDialog.querySelectorAll('button')].find(
      (b) => b.textContent === en.settings.skillDirAdd
    )!
    await act(async () => {
      addBtn.click()
    })
    await flush()
    expect(api.skill.addExternalDir).toHaveBeenCalledWith({
      name: 'uk-skills',
      path: '/opt/uk-skills',
      envId: 'uk-1'
    })
  })

  it('RE-10 新建环境弹窗：remote-builtin 隐藏按钮，普通模式可建、失败停留、成功刷新并自动展开新环境', async () => {
    // 1. remote-builtin 存在时隐藏新建按钮
    api.runtimeEnv.list.mockResolvedValueOnce({
      environments: [makeRemoteEnv()],
      defaultEnvironmentId: 'remote-1',
      statuses: {}
    })
    await mount()
    expect(container.querySelector('[data-runtime-env-add]')).toBeNull()

    // 2. 非 remote-builtin 模式可见
    act(() => root.unmount())
    root = createRoot(container)
    const createdEnv = makeUnkernelEnv('uk-created', 'Rust Box')
    api.runtimeEnv.list
      .mockResolvedValueOnce({
        environments: [makeHostEnv()],
        defaultEnvironmentId: 'host',
        statuses: { host: { envId: 'host', phase: 'running', mountedProjects: [] } }
      })
      .mockResolvedValue({
        environments: [makeHostEnv(), createdEnv],
        defaultEnvironmentId: 'host',
        statuses: {
          host: { envId: 'host', phase: 'running', mountedProjects: [] },
          'uk-created': {
            envId: 'uk-created',
            phase: 'stopped',
            readiness: 'ready',
            mountedProjects: []
          }
        }
      })

    await mount()
    await act(async () => {
      el('[data-runtime-env-add]').click()
    })
    const form = el('[data-runtime-env-create-dialog]')
    const nameInput = form.querySelector('input')!
    setInputValue(nameInput, 'Rust Box')

    // 先模拟失败 → 报错且不关窗
    api.runtimeEnv.create!.mockRejectedValueOnce(new Error('Disk full'))
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
    expect(form.textContent).toContain('Disk full')
    expect(container.querySelector('[data-runtime-env-create-dialog]')).not.toBeNull()

    // 再提交成功 → 关窗、刷新列表、自动展开 uk-created
    api.runtimeEnv.create!.mockResolvedValueOnce(createdEnv)
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()
    expect(container.querySelector('[data-runtime-env-create-dialog]')).toBeNull()
    expect(container.querySelector('[data-runtime-env-row="uk-created"]')).not.toBeNull()
    expect(
      container.querySelector('[data-runtime-env-card="uk-created"] [data-collapse-open="true"]')
    ).not.toBeNull()
  })

  it('RE-11 编辑环境弹窗：dirty 态控制保存按钮、运行中改启动项显示 restarting 文案、左下角删除切确认框', async () => {
    const uk = makeUnkernelEnv('uk-1', 'Alpine Dev')
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), uk],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] }
      }
    })

    await mount()
    await openContextMenu(el('[data-runtime-env-row="uk-1"]'), 'configure')
    const dialog = el('[data-runtime-env-edit-dialog]')
    const saveBtn = (): HTMLButtonElement =>
      [...dialog.querySelectorAll('button')].find(
        (b) =>
          b.textContent?.includes(en.runtimeEnv.save) ||
          b.textContent?.includes(en.runtimeEnv.restarting) ||
          b.textContent?.includes(en.runtimeEnv.saving)
      )!

    // 初始未修改 → 保存按钮禁用
    expect(saveBtn().disabled).toBe(true)

    // 修改内存配置（启动项）→ 保存按钮启用
    const memBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent === '2 GB')!
    await act(async () => {
      memBtn.click()
    })
    expect(saveBtn().disabled).toBe(false)

    // 挂起 update，验证运行中改启动项显示 restarting 文案
    let resolveUpdate!: (v: RuntimeEnvironment) => void
    api.runtimeEnv.update.mockImplementationOnce(
      () =>
        new Promise<RuntimeEnvironment>((r) => {
          resolveUpdate = r
        })
    )
    act(() => {
      saveBtn().click()
    })
    await flush()
    expect(saveBtn().textContent).toContain(en.runtimeEnv.restarting)

    resolveUpdate({ ...uk, config: { ...uk.config!, memoryMiB: 2048 } })
    await flush()
    expect(container.querySelector('[data-runtime-env-edit-dialog]')).toBeNull()

    // 再次打开编辑弹窗 → 点左下角删除切到确认框
    await openContextMenu(el('[data-runtime-env-row="uk-1"]'), 'configure')
    await act(async () => {
      el('[data-runtime-env-delete="uk-1"]').click()
    })
    expect(container.querySelector('[data-runtime-env-edit-dialog]')).toBeNull()
    expect(container.querySelector('[data-confirm-dialog]')).not.toBeNull()
  })

  it('RE-12 内置环境只读详情弹窗展示 endpoint / authMode / workspaceRoot，绝不展示 PSK', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeRemoteEnv()],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'remote-1': { envId: 'remote-1', phase: 'running', mountedProjects: [] }
      }
    })

    await mount()

    await openContextMenu(el('[data-runtime-env-row="host"]'), 'details')
    const hostDetails = el('[data-runtime-env-details-dialog]')
    expect(hostDetails.textContent).toContain(en.runtimeEnv.kindHost)
    expect(hostDetails.textContent).toContain('/home/u/.shuvix/skills')
    act(() => {
      ;[...hostDetails.querySelectorAll('button')]
        .find((b) => b.textContent === en.common.close)!
        .click()
    })
    await flush()

    await openContextMenu(el('[data-runtime-env-row="remote-1"]'), 'details')
    const remoteDetails = el('[data-runtime-env-details-dialog]')
    expect(remoteDetails.textContent).toContain('tcp://runner.internal:7767')
    expect(remoteDetails.textContent).toContain('psk')
    expect(remoteDetails.textContent).toContain('/srv/workspaces')
    expect(remoteDetails.textContent).not.toContain('SUPER-SECRET-PSK-999')
  })

  it('RE-13 事件联动：onStatus 仅刷已展开环境、onChanged 刷列表、skill.changed 刷已展开环境、卸载清理监听', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'stopped', readiness: 'ready', mountedProjects: [] }
      }
    })

    await mount()
    // 展开 host 的「技能」子集合后开始订阅联动
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
    })
    await flush()
    api.runtimeEnv.list.mockClear()
    api.skill.listByEnv.mockClear()

    // 未展开 uk-1 的 status 变更 → 不刷 uk-1 的技能
    emitStatus({ envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] })
    await flush()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    // 已展开 host 的 status 变更 → 刷 host 的技能
    emitStatus({ envId: 'host', phase: 'running', mountedProjects: [] })
    await flush()
    expect(api.skill.listByEnv).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'host' })

    // onChanged → 刷环境列表
    emitChanged()
    await flush()
    expect(api.runtimeEnv.list).toHaveBeenCalledTimes(1)

    // skill.changed → 仅刷已展开环境（host）
    api.skill.listByEnv.mockClear()
    emitAppEvent('skill.changed')
    await flush()
    expect(api.skill.listByEnv).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'host' })

    // 卸载清理监听
    act(() => root.unmount())
    expect(rec.offStatusSpies.some((fn) => fn.mock.calls.length > 0)).toBe(true)
    expect(rec.offChangedSpies.some((fn) => fn.mock.calls.length > 0)).toBe(true)
  })

  it('RE-14 手机 drill 三态：null 仅导航行且不扫描，其他 scope 返回 null，environments 渲染完整面板并拉取', async () => {
    useRuntimeEnvStore.setState({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1')],
      defaultEnvironmentId: 'host',
      statuses: {},
      loaded: true
    })
    const onOpen = vi.fn()

    // 1. scope = null → 仅导航行，不触发 list / listByEnv
    await mount({ drill: { scope: null, onOpen } })
    const nav = el('[data-group-nav="environments"]')
    expect(nav.querySelector('[data-group-count]')?.textContent).toBe('2')
    expect(container.querySelector('[data-runtime-env-panel]')).toBeNull()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    await act(async () => {
      nav.click()
    })
    expect(onOpen).toHaveBeenCalledWith('environments', en.runtimeEnv.title)

    // 2. 其他 scope → 返回 null
    await mount({ drill: { scope: 'skills', onOpen } })
    expect(container.innerHTML).toBe('')
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()

    // 3. scope = 'environments' → 渲染完整面板并拉取环境列表，点击「技能」才拉取技能
    await mount({ drill: { scope: 'environments', onOpen } })
    expect(container.querySelector('[data-runtime-env-panel]')).not.toBeNull()
    expect(api.runtimeEnv.list).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).not.toHaveBeenCalled()
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
    })
    await flush()
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'host' })
  })

  it('RE-15 【回归 DEF-5】非激活态（active=false 或 drill.scope !== "environments"）完全静默，含 focus 与 skill.changed 均不扫描', async () => {
    await mount({ active: false })
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    emitAppEvent('skill.changed')
    await flush()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    // drill.scope !== 'environments' 同样静默
    await mount({ active: true, drill: { scope: null, onOpen: vi.fn() } })
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    emitAppEvent('skill.changed')
    await flush()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()
  })

  it('RE-16 【回归 DEF-5】展开新环境仅发 1 次该环境 listByEnv，不重复刷已展开环境与 runtimeEnv.list；折叠环境零请求', async () => {
    api.runtimeEnv.list.mockResolvedValue({
      environments: [makeHostEnv(), makeUnkernelEnv('uk-1', 'Alpine')],
      defaultEnvironmentId: 'host',
      statuses: {
        host: { envId: 'host', phase: 'running', mountedProjects: [] },
        'uk-1': { envId: 'uk-1', phase: 'running', readiness: 'ready', mountedProjects: [] }
      }
    })

    await mount()
    expect(api.runtimeEnv.list).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    // 展开 host「技能」→ 发 1 次 listByEnv({ envId: 'host' })
    await act(async () => {
      el('[data-env-skills-group="host"]').click()
    })
    await flush()
    expect(api.skill.listByEnv).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'host' })

    api.runtimeEnv.list.mockClear()
    api.skill.listByEnv.mockClear()

    // 展开 uk-1 环境 → 不发 listByEnv，再展开 uk-1「技能」→ 只发 1 次 listByEnv({ envId: 'uk-1' })，不刷 host
    await act(async () => {
      el('[data-runtime-env-row="uk-1"]').click()
    })
    await flush()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()

    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
    })
    await flush()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).toHaveBeenCalledTimes(1)
    expect(api.skill.listByEnv).toHaveBeenCalledWith({ envId: 'uk-1' })

    // 折叠技能集合与环境 → 零请求
    api.runtimeEnv.list.mockClear()
    api.skill.listByEnv.mockClear()
    await act(async () => {
      el('[data-env-skills-group="uk-1"]').click()
      el('[data-runtime-env-row="uk-1"]').click()
      el('[data-runtime-env-row="host"]').click()
    })
    await flush()
    expect(api.runtimeEnv.list).not.toHaveBeenCalled()
    expect(api.skill.listByEnv).not.toHaveBeenCalled()
  })
})
