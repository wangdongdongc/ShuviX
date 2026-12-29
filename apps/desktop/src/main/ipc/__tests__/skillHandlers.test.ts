/**
 * skillHandlers —— `skill:removeExternalDir` 只在**真的移除了一条外部目录**时连带删承载项目：
 *
 *   IPC-SK-1 共用目录的组键（`claude` / `agents`，含带空白的写法）拼得出同形的承载 id
 *            （`__skills:claude__`），但它们移不掉 —— 不调 dropExternalSkillCarrier，那一组的笔记会话留着；
 *            不在配置里的名字同样不调；
 *   IPC-SK-2 一个真的外部目录：按 **trim 过的** 名字删它的载体（落库与承载 id 都按 trim 过的名字算）；
 *   IPC-SK-3 早先版本里叫 `claude` 的外部目录：它是真的外部目录，移除时照删 `__skills:claude__` ——
 *            那些笔记指着它的旧路径，共用的 claude 组之后按需重建载体。
 *   IPC-SK-4/5 `skill:addExternalDir` 的拒绝不是异常而是 `{ success: false, reason }`：原因原样回到
 *            渲染端（同一目录换个写法时，原因里是调用方填的那个路径）。
 *   NH-9     `skill:pickExternalDir` 从网络客户端来（server mode phase B）→ `{ success: false, reason: 'unavailable' }`，
 *            目录选择器不弹（它会弹在这台电脑上）。
 *
 * electron 是替身（handle 收进 Map）；skillNotes 是替身（只看调没调、拿什么调）；**skillService 是真的**
 * —— 「这个名字算不算移除了一条」正是它的判定，替身验不出来。paths 打桩到夹具根下（假 home 不碰
 * 跑测试那台机器的家目录）。
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const state = vi.hoisted(() => {
  const base = process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp'
  const root = `${base.replace(/\/+$/, '')}/shuvix-skill-ipc-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`
  return {
    handlers: new Map<string, Handler>(),
    dropExternalSkillCarrier: vi.fn(async (_dirName: string, _envId?: string) => {}),
    openSkillNote: vi.fn(async (_name: string, _title?: string, _envId?: string) => ({
      id: 'note-1'
    })),
    dirs: {
      root,
      builtin: `${root}/builtin`,
      user: `${root}/user`,
      ext: `${root}/ext`,
      legacy: `${root}/legacy`,
      claude: `${root}/home/.claude/skills`,
      agents: `${root}/home/.agents/skills`
    }
  }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: Handler) => {
      state.handlers.set(channel, handler)
    }
  },
  dialog: { showOpenDialog: vi.fn() }
}))
vi.mock('../../utils/paths', () => ({
  getBuiltinSkillsDir: () => state.dirs.builtin,
  getDefaultSkillsDir: () => state.dirs.user,
  getSharedSkillsDirs: () => ({ claude: state.dirs.claude, agents: state.dirs.agents })
}))
vi.mock('../../services/skillNotes', () => ({
  dropExternalSkillCarrier: state.dropExternalSkillCarrier,
  openSkillNote: state.openSkillNote
}))

import { registerSkillHandlers } from '../skillHandlers'
import { attachIpcAdapter } from '../ipcAdapter'
import { listDefinitions } from '../registry'
import { dialog } from 'electron'
import { skillService } from '../../services/skillService'
import { netCtx } from '../../frontend/network/__tests__/support/fakeNetworkConnection'

const DIRS = state.dirs
const CONFIG_PATH = join(DIRS.user, '.config.json')

const writeSkill = (dir: string, dirEntry: string): void => {
  mkdirSync(join(dir, dirEntry), { recursive: true })
  writeFileSync(
    join(dir, dirEntry, 'SKILL.md'),
    `---\nname: ${dirEntry}\ndescription: d\n---\n\nB\n`
  )
}
const readConfig = (): string => (existsSync(CONFIG_PATH) ? readFileSync(CONFIG_PATH, 'utf8') : '')

// 注册一次（同一通道再定义会抛错），经 IPC 适配器挂到替身 ipcMain 上
registerSkillHandlers()
attachIpcAdapter()

const invoke = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = state.handlers.get(channel)
  if (!fn) throw new Error(`no handler for ${channel}`)
  return Promise.resolve(fn({ sender: { id: 1 } }, ...args))
}

beforeEach(() => {
  rmSync(DIRS.root, { recursive: true, force: true })
  for (const dir of [DIRS.builtin, DIRS.user, DIRS.ext, DIRS.legacy]) {
    mkdirSync(dir, { recursive: true })
  }
  state.dropExternalSkillCarrier.mockClear()
  state.openSkillNote.mockClear()
})

afterAll(() => {
  rmSync(DIRS.root, { recursive: true, force: true })
})

describe('skill:removeExternalDir —— 承载项目的级联', () => {
  it('IPC-SK-1 共用目录的组键（与不在配置里的名字）：回 success，但不删承载项目、配置不动', async () => {
    writeSkill(DIRS.agents, 'pdf')
    writeSkill(DIRS.claude, 'review')
    await invoke('skill:setGroupEnabled', { dirName: 'agents', isEnabled: true })
    const before = readConfig()

    for (const name of ['claude', 'agents', ' agents ', 'nope']) {
      await expect(invoke('skill:removeExternalDir', name), name).resolves.toEqual({
        success: true
      })
    }
    expect(state.dropExternalSkillCarrier).not.toHaveBeenCalled()
    expect(readConfig()).toBe(before)
  })

  it('IPC-SK-2 真的外部目录：移除它，并按 trim 过的名字删它的载体', async () => {
    writeSkill(DIRS.ext, 'tool')
    await expect(
      invoke('skill:addExternalDir', { name: ' ext ', path: DIRS.ext })
    ).resolves.toEqual({ success: true })

    await expect(invoke('skill:removeExternalDir', ' ext ')).resolves.toEqual({ success: true })
    expect(state.dropExternalSkillCarrier.mock.calls).toEqual([['ext', undefined]])
    expect(JSON.parse(readConfig()).dirs).toEqual([])
  })

  it('IPC-SK-3 早先版本里叫 claude 的外部目录：照常移除并删 `claude` 的载体', async () => {
    writeSkill(DIRS.legacy, 'old')
    writeSkill(DIRS.claude, 'review')
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify({
        disabled: [],
        disabledDirs: [],
        dirs: [{ name: 'claude', path: DIRS.legacy }]
      })
    )

    await expect(invoke('skill:removeExternalDir', 'claude')).resolves.toEqual({ success: true })
    expect(state.dropExternalSkillCarrier.mock.calls).toEqual([['claude', undefined]])
    expect(JSON.parse(readConfig()).dirs).toEqual([])

    // 再移一次：此时 claude 是共用目录的组键，不再删任何东西
    state.dropExternalSkillCarrier.mockClear()
    await invoke('skill:removeExternalDir', 'claude')
    expect(state.dropExternalSkillCarrier).not.toHaveBeenCalled()
  })

  it('IPC-SK-4 加一个在列的共用目录：原因原样回到渲染端（success: false），配置不动', async () => {
    mkdirSync(DIRS.agents, { recursive: true })
    const before = readConfig()
    const result = (await invoke('skill:addExternalDir', {
      name: 'skills',
      path: DIRS.agents
    })) as {
      success: boolean
      reason?: string
    }
    expect(result.success).toBe(false)
    expect(result.reason).toBe(
      '~/.agents/skills is a shared skills directory that ShuviX lists by itself'
    )
    expect(readConfig()).toBe(before)
  })

  it('IPC-SK-5 同一目录换个写法（尾斜杠）：already added 的原因原样回到渲染端、带着调用方写的路径；默认目录的尾斜杠写法同样拒；配置不动', async () => {
    await expect(invoke('skill:addExternalDir', { name: 'ext', path: DIRS.ext })).resolves.toEqual({
      success: true
    })
    const before = readConfig()

    type AddResult = { success: boolean; reason?: string }
    const dup = (await invoke('skill:addExternalDir', {
      name: 'other',
      path: `${DIRS.ext}/`
    })) as AddResult
    expect(dup.success).toBe(false)
    expect(dup.reason).toMatch(/already added/)
    expect(dup.reason).toContain(`"${DIRS.ext}/"`)

    const def = (await invoke('skill:addExternalDir', {
      name: 'other',
      path: `${DIRS.user}/`
    })) as AddResult
    expect(def.success).toBe(false)
    expect(def.reason).toMatch(/Cannot add the default skills directory/)

    expect(readConfig()).toBe(before)
    expect(JSON.parse(readConfig()).dirs).toEqual([{ name: 'ext', path: DIRS.ext }])
  })
})

describe('skill:pickExternalDir —— 网络客户端', () => {
  it("NH-9 从网络来 → { success: false, reason: 'unavailable' }，不弹目录选择器", async () => {
    const definition = listDefinitions().find((d) => d.channel === 'skill:pickExternalDir')
    if (!definition) throw new Error('skill:pickExternalDir not defined')
    await expect(Promise.resolve(definition.fn(netCtx(1)))).resolves.toEqual({
      success: false,
      reason: 'unavailable'
    })
    expect(vi.mocked(dialog.showOpenDialog)).not.toHaveBeenCalled()
  })
})

describe('IPC-01 skillHandlers 全通道多环境透传与兼容', () => {
  it('IPC-01 listBuiltin / listByEnv / getDefaultDir / listExternalDirs / update / setGroupEnabled / addExternalDir / openNote / deleteDefault / removeExternalDir 完整透传', async () => {
    const findBuiltinSpy = vi.spyOn(skillService, 'findBuiltinGrouped').mockReturnValueOnce([
      {
        dirName: 'builtin',
        dirPath: DIRS.builtin,
        isDefault: false,
        isShared: false,
        isEnabled: true,
        skills: []
      }
    ])
    const listByEnvSpy = vi.spyOn(skillService, 'listByEnvAsync').mockResolvedValueOnce({
      envId: 'uk-1',
      state: 'offline',
      groups: []
    })
    const getDefaultDirSpy = vi
      .spyOn(skillService, 'getDefaultSkillsDirAsync')
      .mockResolvedValueOnce('/home/guest/.shuvix/skills')
    const listExternalDirsSpy = vi
      .spyOn(skillService, 'listExternalDirs')
      .mockReturnValueOnce([{ name: 'team', path: '/opt/team' }])
    const updateSpy = vi.spyOn(skillService, 'updateAsync').mockResolvedValueOnce(undefined)
    const setGroupSpy = vi.spyOn(skillService, 'setGroupEnabled').mockReturnValueOnce(undefined)
    const addExtSpy = vi.spyOn(skillService, 'addExternalDirAsync').mockResolvedValueOnce(undefined)
    const deleteDefSpy = vi
      .spyOn(skillService, 'deleteDefaultSkillAsync')
      .mockResolvedValue(undefined)
    const removeExtSpy = vi.spyOn(skillService, 'removeExternalDir')

    try {
      await expect(invoke('skill:listBuiltin')).resolves.toHaveLength(1)
      expect(findBuiltinSpy).toHaveBeenCalledTimes(1)

      await expect(invoke('skill:listByEnv', { envId: 'uk-1' })).resolves.toEqual({
        envId: 'uk-1',
        state: 'offline',
        groups: []
      })
      expect(listByEnvSpy).toHaveBeenCalledWith('uk-1')

      await expect(invoke('skill:getDefaultDir', 'uk-1')).resolves.toBe(
        '/home/guest/.shuvix/skills'
      )
      expect(getDefaultDirSpy).toHaveBeenCalledWith('uk-1')

      await expect(invoke('skill:listExternalDirs', 'uk-1')).resolves.toEqual([
        { name: 'team', path: '/opt/team' }
      ])
      expect(listExternalDirsSpy).toHaveBeenCalledWith('uk-1')

      await expect(
        invoke('skill:update', { name: 'deploy', isEnabled: false, envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(updateSpy).toHaveBeenCalledWith({
        name: 'deploy',
        isEnabled: false,
        envId: 'uk-1'
      })

      await expect(
        invoke('skill:setGroupEnabled', { dirName: 'claude', isEnabled: true, envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(setGroupSpy).toHaveBeenCalledWith('claude', true, 'uk-1')

      await expect(
        invoke('skill:addExternalDir', { name: 'team', path: '/opt/team', envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(addExtSpy).toHaveBeenCalledWith({ name: 'team', path: '/opt/team' }, 'uk-1')

      await expect(
        invoke('skill:openNote', { name: 'deploy', title: 'Deploy', envId: 'uk-1' })
      ).resolves.toEqual({ id: 'note-1' })
      expect(state.openSkillNote).toHaveBeenCalledWith('deploy', 'Deploy', 'uk-1')

      // deleteDefault 兼容 string 与 { name, envId }
      await expect(invoke('skill:deleteDefault', 'legacy-skill')).resolves.toEqual({
        success: true
      })
      await expect(
        invoke('skill:deleteDefault', { name: 'vm-skill', envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(deleteDefSpy.mock.calls).toEqual([
        ['legacy-skill', undefined],
        ['vm-skill', 'uk-1']
      ])

      // removeExternalDir 兼容 { name, envId }，仅在 removeExternalDir 返回 true 时调 dropExternalSkillCarrier
      removeExtSpy.mockReturnValueOnce(false)
      await expect(
        invoke('skill:removeExternalDir', { name: 'missing', envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(state.dropExternalSkillCarrier).not.toHaveBeenCalled()

      removeExtSpy.mockReturnValueOnce(true)
      await expect(
        invoke('skill:removeExternalDir', { name: ' team ', envId: 'uk-1' })
      ).resolves.toEqual({ success: true })
      expect(removeExtSpy).toHaveBeenLastCalledWith(' team ', 'uk-1')
      expect(state.dropExternalSkillCarrier).toHaveBeenCalledWith('team', 'uk-1')
    } finally {
      findBuiltinSpy.mockRestore()
      listByEnvSpy.mockRestore()
      getDefaultDirSpy.mockRestore()
      listExternalDirsSpy.mockRestore()
      updateSpy.mockRestore()
      setGroupSpy.mockRestore()
      addExtSpy.mockRestore()
      deleteDefSpy.mockRestore()
      removeExtSpy.mockRestore()
    }
  })
})
