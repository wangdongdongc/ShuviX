/**
 * fileServing 预览 / 流式目标分流单测（任务 A：#4 文件预览流式化）：
 * resolvePreviewTarget / resolveAbsoluteStreamTarget / resolvePreviewFilePath。
 *
 * 全部依赖以间谍注入，不碰数据库 / Electron / 真实执行环境；只钉归属（local vs exec）、
 * POSIX 路径解析口径、懒加载 getClient 与安全不变量（会话不存在绝不调 resolveProjectConfig）。
 */
import { posix } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecClient } from '@shuvix/exec-client'
import { resolveReadPath } from '../../utils/toolUtils/pathUtils'

const fx = vi.hoisted(() => ({
  getById: vi.fn(),
  resolveProjectConfig: vi.fn(),
  sessionRuntimeEnvId: vi.fn(),
  resolveSessionExecEnv: vi.fn(),
  isExternalDefaultExecd: vi.fn(),
  getDefaultExecClient: vi.fn(),
  isControlPlanePath: vi.fn(),
  libraryPathOfRef: vi.fn(),
  shownImagePathOfRef: vi.fn()
}))

vi.mock('../sessionService', () => ({ sessionService: { getById: fx.getById } }))
vi.mock('../toolContext', () => ({ resolveProjectConfig: fx.resolveProjectConfig }))
vi.mock('../sessionExecEnv', () => ({
  sessionRuntimeEnvId: fx.sessionRuntimeEnvId,
  resolveSessionExecEnv: fx.resolveSessionExecEnv
}))
vi.mock('../../utils/toolUtils/controlPlaneFsPort', () => ({
  isControlPlanePath: fx.isControlPlanePath
}))
vi.mock('../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: fx.getDefaultExecClient,
  isExternalDefaultExecd: fx.isExternalDefaultExecd
}))
vi.mock('../../utils/paths', () => ({ getSandboxLibsDir: () => '/tmp/sandbox-libs' }))
vi.mock('../shownImages', () => ({ shownImagePathOfRef: fx.shownImagePathOfRef }))
vi.mock('../fileLibrary', () => ({ libraryPathOfRef: fx.libraryPathOfRef }))

import {
  resolveAbsoluteStreamTarget,
  resolvePreviewFilePath,
  resolvePreviewTarget
} from '../fileServing'

const sessionClient = { marker: 'session-exec-client' } as unknown as ExecClient
const defaultClient = { marker: 'default-exec-client' } as unknown as ExecClient

beforeEach(() => {
  vi.clearAllMocks()
  fx.getById.mockReturnValue({ id: 's1', workingDirectory: '/ws' })
  fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '/ws' })
  fx.sessionRuntimeEnvId.mockReturnValue('host')
  fx.resolveSessionExecEnv.mockResolvedValue({ client: sessionClient })
  fx.isExternalDefaultExecd.mockReturnValue(false)
  fx.getDefaultExecClient.mockResolvedValue(defaultClient)
  fx.isControlPlanePath.mockReturnValue(false)
  fx.libraryPathOfRef.mockReturnValue(undefined)
  fx.shownImagePathOfRef.mockReturnValue(undefined)
})

describe('resolvePreviewTarget：local / exec 分流', () => {
  it('FS-01 library:<ref> 恒 local，不碰会话 env / 配置 / execd 判定', () => {
    fx.libraryPathOfRef.mockImplementation((ref: string) =>
      ref === 'library:id-1' ? '/data/lib/a.png' : undefined
    )
    fx.getById.mockReturnValue(undefined)
    fx.sessionRuntimeEnvId.mockReturnValue('uk-non-host')
    fx.isExternalDefaultExecd.mockReturnValue(true)

    const t = resolvePreviewTarget('s1', 'library:id-1')
    expect(t).toEqual({ kind: 'local', absolutePath: '/data/lib/a.png' })
    expect(fx.resolveProjectConfig).not.toHaveBeenCalled()
    expect(fx.sessionRuntimeEnvId).not.toHaveBeenCalled()
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()
    expect('getClient' in t).toBe(false)
  })

  it('FS-02 shown: 快照恒 local；非法引用（undefined）不短路', () => {
    fx.shownImagePathOfRef.mockImplementation((sid: string, ref: string) =>
      sid === 's1' && ref === 'shown:abc.png' ? '/data/shown/s1/abc.png' : undefined
    )
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(false)

    const t = resolvePreviewTarget('s1', 'shown:abc.png')
    expect(t).toEqual({ kind: 'local', absolutePath: '/data/shown/s1/abc.png' })
    expect(fx.shownImagePathOfRef).toHaveBeenCalledWith('s1', 'shown:abc.png')
    expect(fx.isControlPlanePath).not.toHaveBeenCalled()
    expect(fx.resolveProjectConfig).not.toHaveBeenCalled()
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()

    // 非法引用返回 undefined：继续走普通会话路径解析（未走快照短路，正常解析 workingDirectory）
    const normal = resolvePreviewTarget('s1', 'shown:not-hex.png')
    expect(normal.absolutePath).toBe('/ws/shown:not-hex.png')
    expect(fx.resolveProjectConfig).toHaveBeenCalledTimes(1)
  })

  it('FS-03 host 本机模式普通文件 → local，isControlPlanePath 不生效也不调用', () => {
    fx.isControlPlanePath.mockReturnValue(true)
    const t = resolvePreviewTarget('s1', 'sub/pic.png')
    expect(t.kind).toBe('local')
    expect(t.absolutePath).toBe('/ws/sub/pic.png')
    expect(fx.isControlPlanePath).not.toHaveBeenCalled()
  })

  it('FS-04 非宿主环境：POSIX 解析 + exec target，严禁套用 isControlPlanePath，getClient 懒加载', () => {
    fx.sessionRuntimeEnvId.mockReturnValue('unkernel-x')
    fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '/remote/work' })
    fx.isControlPlanePath.mockReturnValue(true)

    const t = resolvePreviewTarget('s1', 'logs/../a/../out.pdf')
    expect(t.kind).toBe('exec')
    if (t.kind !== 'exec') return
    expect(t.absolutePath).toBe('/remote/work/out.pdf')
    expect(t.sessionId).toBe('s1')
    expect(t.policyPath).toBe(t.absolutePath)
    expect(typeof t.getClient).toBe('function')

    const t2 = resolvePreviewTarget('s1', '/abs/x.pdf')
    expect(t2.absolutePath).toBe('/abs/x.pdf')

    expect(fx.isControlPlanePath).not.toHaveBeenCalled()
    // 同步解析阶段未触发 resolveSessionExecEnv
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()
  })

  it('FS-05 非宿主 exec target.getClient() 每次经 resolveSessionExecEnv(s1) 取 client', async () => {
    fx.sessionRuntimeEnvId.mockReturnValue('unkernel-x')
    fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '/remote/work' })
    const t = resolvePreviewTarget('s1', 'a.bin')
    if (t.kind !== 'exec') throw new Error('expected exec target')
    const c1 = await t.getClient()
    const c2 = await t.getClient()
    expect(c1).toBe(sessionClient)
    expect(c2).toBe(sessionClient)
    expect(fx.resolveSessionExecEnv).toHaveBeenCalledTimes(2)
    expect(fx.resolveSessionExecEnv).toHaveBeenNthCalledWith(1, 's1')
    expect(fx.resolveSessionExecEnv).toHaveBeenNthCalledWith(2, 's1')
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()
  })

  it('FS-06 非宿主环境 POSIX 解析不混宿主反斜杠', () => {
    fx.sessionRuntimeEnvId.mockReturnValue('env-posix')
    fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '/home/u/proj' })
    const t = resolvePreviewTarget('s1', 'docs\\a.png')
    expect(t.kind).toBe('exec')
    expect(t.absolutePath).toBe(posix.resolve('/home/u/proj', 'docs\\a.png'))
    expect(t.absolutePath.startsWith('/home/u/proj/')).toBe(true)

    fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '' })
    const t2 = resolvePreviewTarget('s1', '/posix/abs.png')
    expect(t2.kind).toBe('exec')
    expect(t2.absolutePath).toBe(posix.resolve('', '/posix/abs.png'))
  })

  it('FS-07 host + 外部 execd + 控制面路径 → local，isControlPlanePath 收到绝对路径', () => {
    fx.resolveProjectConfig.mockReturnValue({ workingDirectory: '/config/work' })
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(true)
    const t = resolvePreviewTarget('s1', 'note.md')
    expect(t).toEqual({ kind: 'local', absolutePath: '/config/work/note.md' })
    expect(fx.isControlPlanePath).toHaveBeenCalledTimes(1)
    expect(fx.isControlPlanePath).toHaveBeenCalledWith('/config/work/note.md')
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()
  })

  it('FS-08 host + 外部 execd + 非控制面路径 → exec，getClient 直连默认 execd 且懒加载', async () => {
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(false)
    const t = resolvePreviewTarget('s1', '/remote/a.pdf')
    expect(t.kind).toBe('exec')
    if (t.kind !== 'exec') return
    expect(t.absolutePath).toBe('/remote/a.pdf')
    expect(t.sessionId).toBe('s1')
    expect(t.policyPath).toBe(t.absolutePath)
    expect(t.getClient).toBe(fx.getDefaultExecClient)
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()

    await expect(t.getClient()).resolves.toBe(defaultClient)
    expect(fx.getDefaultExecClient).toHaveBeenCalledTimes(1)
  })

  it('FS-09 会话不存在 → local 兼容解析，resolveProjectConfig 严格 0 次', () => {
    fx.getById.mockReturnValue(undefined)
    fx.sessionRuntimeEnvId.mockReturnValue('uk-1')
    fx.isExternalDefaultExecd.mockReturnValue(true)

    const t1 = resolvePreviewTarget('evil/../x', 'sub/a.txt')
    expect(t1).toEqual({ kind: 'local', absolutePath: resolveReadPath('sub/a.txt', '') })
    const t2 = resolvePreviewTarget('evil/../x', '/tmp/a.txt')
    expect(t2).toEqual({ kind: 'local', absolutePath: resolveReadPath('/tmp/a.txt', '') })

    expect(fx.resolveProjectConfig).not.toHaveBeenCalled()
    expect(fx.sessionRuntimeEnvId).not.toHaveBeenCalled()
    expect(fx.isExternalDefaultExecd).not.toHaveBeenCalled()
    expect(fx.isControlPlanePath).not.toHaveBeenCalled()
    expect(fx.resolveSessionExecEnv).not.toHaveBeenCalled()
  })

  it('FS-10 兼容包装 resolvePreviewFilePath 只回字符串路径且不触发 getClient', () => {
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(false)
    const p = resolvePreviewFilePath('s1', '/remote/a.pdf')
    expect(p).toBe('/remote/a.pdf')
    expect(typeof p).toBe('string')
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()
  })
})

describe('resolveAbsoluteStreamTarget 分流矩阵', () => {
  it('FS-11 四种分支：会话非宿主 exec / 会话不存在 local / 无 session 控制面 local / 无 session 非控制面 exec', async () => {
    // ① 非宿主会话
    fx.getById.mockReturnValue({ id: 's-uk' })
    fx.sessionRuntimeEnvId.mockReturnValue('env-uk')
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(false)
    const t1 = resolveAbsoluteStreamTarget('/remote/dir/a.bin', 's-uk')
    expect(t1).toMatchObject({
      kind: 'exec',
      absolutePath: '/remote/dir/a.bin',
      sessionId: 's-uk',
      policyPath: '/remote/dir/a.bin'
    })
    if (t1.kind !== 'exec') throw new Error('expected exec')
    await expect(t1.getClient()).resolves.toBe(sessionClient)
    expect(fx.resolveSessionExecEnv).toHaveBeenCalledWith('s-uk')
    expect(fx.getDefaultExecClient).not.toHaveBeenCalled()

    vi.clearAllMocks()
    fx.getById.mockReturnValue(undefined)
    fx.isExternalDefaultExecd.mockReturnValue(false)
    // ② 传入 sessionId 但会话不存在，外部默认 execd 关闭 → local
    const t2 = resolveAbsoluteStreamTarget('/remote/dir/a.bin', 'missing-s')
    expect(t2).toMatchObject({ kind: 'local', absolutePath: '/remote/dir/a.bin' })
    expect(fx.sessionRuntimeEnvId).not.toHaveBeenCalled()

    // ③ 无 sessionId + 外部 execd + 控制面路径 → local
    fx.getById.mockClear()
    fx.isExternalDefaultExecd.mockReturnValue(true)
    fx.isControlPlanePath.mockReturnValue(true)
    const t3 = resolveAbsoluteStreamTarget('/config/a.bin', undefined)
    expect(t3).toMatchObject({ kind: 'local', absolutePath: '/config/a.bin' })
    expect(fx.sessionRuntimeEnvId).not.toHaveBeenCalled()
    expect(fx.getById).not.toHaveBeenCalled()

    // ④ 同③但非控制面路径 → exec 且 sessionId 回退 ''
    fx.isControlPlanePath.mockReturnValue(false)
    const t4 = resolveAbsoluteStreamTarget('/remote/a.bin', undefined)
    expect(t4).toMatchObject({
      kind: 'exec',
      absolutePath: '/remote/a.bin',
      sessionId: '',
      policyPath: '/remote/a.bin'
    })
    expect(fx.sessionRuntimeEnvId).not.toHaveBeenCalled()
  })
})
