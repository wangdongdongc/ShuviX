/**
 * 跨端工作目录与路径映射契约（WS-01..WS-10）及三语 i18n 契约（I18N-01）。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  assertMountedGuestWorkspace,
  createWorkspacePathMapper,
  GUEST_WORKSPACE_ROOT,
  isSafeWorkspaceId,
  resolveSessionWorkingDirectory,
  resolveWorkspaceMountSpec,
  sanitizeWorkspaceMountKey,
  tempWorkspaceOwnerOf,
  tempWorkspacePathOf
} from '../sessionWorkspace'
import zh from '../i18n/locales/zh.json'
import en from '../i18n/locales/en.json'
import ja from '../i18n/locales/ja.json'

describe('sessionWorkspace（WS-01..WS-10）', () => {
  it('WS-01 isSafeWorkspaceId 区分合法与非法单段 ID', () => {
    for (const valid of [
      '019c8e49-31e3-709f-b34a-39e722b19cf3',
      'sess-1_a',
      'a.b',
      'session.v1_2-3'
    ]) {
      expect(isSafeWorkspaceId(valid), `valid=${valid}`).toBe(true)
    }

    for (const invalid of [
      '',
      '.',
      '..',
      'a..b',
      '../x',
      'a/b',
      'a\\b',
      '/abs',
      '\\abs',
      'foo/bar/baz'
    ]) {
      expect(isSafeWorkspaceId(invalid), `invalid=${JSON.stringify(invalid)}`).toBe(false)
    }
  })

  it('WS-02 resolveSessionWorkingDirectory 三级优先级与惰性求值', () => {
    const tempFor1 = vi.fn((sid: string) => `/tmp/tw/${sid}`)
    expect(
      resolveSessionWorkingDirectory({
        sessionId: 's1',
        projectPath: '  /proj/root  ',
        settingsWorkingDirectory: '/own/dir',
        tempWorkspaceFor: tempFor1
      })
    ).toBe('/proj/root')
    expect(tempFor1).not.toHaveBeenCalled()

    const tempFor2 = vi.fn((sid: string) => `/tmp/tw/${sid}`)
    expect(
      resolveSessionWorkingDirectory({
        sessionId: 's2',
        projectPath: '   ',
        settingsWorkingDirectory: '  /own/dir  ',
        tempWorkspaceFor: tempFor2
      })
    ).toBe('/own/dir')
    expect(tempFor2).not.toHaveBeenCalled()

    const tempFor3 = vi.fn((sid: string) => `/tmp/tw/${sid}`)
    expect(
      resolveSessionWorkingDirectory({
        sessionId: 's3',
        projectPath: null,
        settingsWorkingDirectory: '  ',
        tempWorkspaceFor: tempFor3
      })
    ).toBe('/tmp/tw/s3')
    expect(tempFor3).toHaveBeenCalledTimes(1)
    expect(tempFor3).toHaveBeenCalledWith('s3')
  })

  it('WS-03 tempWorkspacePathOf 支持 POSIX 根、/ 根、Windows 盘符根并拒绝非法输入', () => {
    expect(tempWorkspacePathOf('/tmp/tw', 's1')).toBe('/tmp/tw/s1')
    expect(tempWorkspacePathOf('/tmp/tw///', 's1')).toBe('/tmp/tw/s1')
    expect(tempWorkspacePathOf('/', 's1')).toBe('/s1')
    expect(tempWorkspacePathOf('///', 's1')).toBe('/s1')

    // Windows 路径与盘符根不产出双反斜杠
    expect(tempWorkspacePathOf('C:\\', 's1')).toBe('C:\\s1')
    expect(tempWorkspacePathOf('C:\\\\', 's1')).toBe('C:\\s1')
    expect(tempWorkspacePathOf('C:\\Users\\dev\\temp\\', 's1')).toBe('C:\\Users\\dev\\temp\\s1')
    expect(tempWorkspacePathOf('D:/temp/', 's1')).toBe('D:/temp/s1')

    expect(() => tempWorkspacePathOf('/tmp/tw', '')).toThrow(/Invalid sessionId/i)
    expect(() => tempWorkspacePathOf('/tmp/tw', '..')).toThrow(/Invalid sessionId/i)
    expect(() => tempWorkspacePathOf('/tmp/tw', 'a/b')).toThrow(/Invalid sessionId/i)
    expect(() => tempWorkspacePathOf('/tmp/tw', 'a..b')).toThrow(/Invalid sessionId/i)
    expect(() => tempWorkspacePathOf('', 's1')).toThrow(/cannot be empty/i)
    expect(() => tempWorkspacePathOf('   ', 's1')).toThrow(/cannot be empty/i)
  })

  it('WS-04 tempWorkspaceOwnerOf 临时区归属判定（POSIX/Windows/边界/非法段）', () => {
    // POSIX 正常与尾斜杠
    expect(tempWorkspaceOwnerOf('/tmp/tw/s1', '/tmp/tw')).toBe('s1')
    expect(tempWorkspaceOwnerOf('/tmp/tw/s1/', '/tmp/tw/')).toBe('s1')

    // `/` 根
    expect(tempWorkspaceOwnerOf('/s1', '/')).toBe('s1')
    expect(tempWorkspaceOwnerOf('/s1/nested', '/')).toBeUndefined()

    // Windows 路径与盘符根（含大小写不敏感）
    expect(tempWorkspaceOwnerOf('C:\\tw\\sess-1', 'C:\\tw')).toBe('sess-1')
    expect(tempWorkspaceOwnerOf('c:\\tw\\sess-1\\', 'C:/tw/')).toBe('sess-1')
    expect(tempWorkspaceOwnerOf('C:\\sess-1', 'C:\\')).toBe('sess-1')
    expect(tempWorkspaceOwnerOf('c:/sess-1', 'C:\\')).toBe('sess-1')

    // 前缀碰撞、深层路径、根自身
    expect(tempWorkspaceOwnerOf('/tmp/tw2/s1', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw/s1/sub', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw', '/tmp/tw')).toBeUndefined()

    // 非法段与 null / 空串
    expect(tempWorkspaceOwnerOf('/tmp/tw/..', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw/.', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw/a..b', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf(null, '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf(undefined, '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('', '/tmp/tw')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw/s1', null)).toBeUndefined()
    expect(tempWorkspaceOwnerOf('/tmp/tw/s1', '')).toBeUndefined()
    expect(tempWorkspaceOwnerOf('   ', '   ')).toBeUndefined()
  })

  it('WS-05 sanitizeWorkspaceMountKey 规范化、超长截断哈希与防碰撞', () => {
    expect(sanitizeWorkspaceMountKey('proj-1_abc')).toBe('proj-1_abc')
    expect(sanitizeWorkspaceMountKey('  sess_019c  ')).toBe('sess_019c')

    // 刚好 120 字符合法标识原样保留
    const exact120 = 'a'.repeat(120)
    expect(sanitizeWorkspaceMountKey(exact120)).toBe(exact120)

    // 超 120 字符截断并附加 8 位确定性 FNV-1a 十六进制后缀
    const longA = 'a'.repeat(121)
    const longB = 'a'.repeat(120) + 'b'
    const keyLongA = sanitizeWorkspaceMountKey(longA)
    const keyLongB = sanitizeWorkspaceMountKey(longB)
    expect(keyLongA).toMatch(/^[a-zA-Z0-9_-]+-[0-9a-f]{8}$/)
    expect(keyLongA).toBe(sanitizeWorkspaceMountKey(longA))
    expect(keyLongA.length).toBeLessThanOrEqual(73)
    expect(keyLongA).not.toBe(keyLongB)

    // 含非法字符的相似串不碰撞
    const dirty1 = sanitizeWorkspaceMountKey('my/proj name')
    const dirty2 = sanitizeWorkspaceMountKey('my:proj name')
    expect(dirty1).toMatch(/^my-proj-name-[0-9a-f]{8}$/)
    expect(dirty2).toMatch(/^my-proj-name-[0-9a-f]{8}$/)
    expect(dirty1).not.toBe(dirty2)

    // 纯非法字符与空串落为 ws-<hash>
    const symKey1 = sanitizeWorkspaceMountKey('中文目录')
    const symKey2 = sanitizeWorkspaceMountKey('!!!@@@')
    const emptyKey = sanitizeWorkspaceMountKey('   ')
    expect(symKey1).toMatch(/^ws-[0-9a-f]{8}$/)
    expect(symKey2).toMatch(/^ws-[0-9a-f]{8}$/)
    expect(emptyKey).toMatch(/^ws-[0-9a-f]{8}$/)
    expect(new Set([symKey1, symKey2, emptyKey]).size).toBe(3)
  })

  it('WS-06 resolveWorkspaceMountSpec 挂载规格优先级与空路径抛错', () => {
    // 1. projectId 最高优先级
    expect(
      resolveWorkspaceMountSpec({
        hostWorkingDirectory: '/tmp/tw/owner-1/',
        projectId: 'proj-42',
        sessionId: 'sess-9',
        tempWorkspaceBase: '/tmp/tw'
      })
    ).toEqual({
      mountKey: 'proj-42',
      hostPath: '/tmp/tw/owner-1',
      guestPath: `${GUEST_WORKSPACE_ROOT}/proj-42`
    })

    // 2. 临时区 owner 共享 session-<ownerId>（fork / 子会话复用父会话挂载键）
    expect(
      resolveWorkspaceMountSpec({
        hostWorkingDirectory: '/tmp/tw/owner-1/',
        sessionId: 'child-2',
        tempWorkspaceBase: '/tmp/tw'
      })
    ).toEqual({
      mountKey: 'session-owner-1',
      hostPath: '/tmp/tw/owner-1',
      guestPath: `${GUEST_WORKSPACE_ROOT}/session-owner-1`
    })

    // 3. 无项目非临时区目录有 sessionId -> session-<sessionId>
    expect(
      resolveWorkspaceMountSpec({
        hostWorkingDirectory: '/Users/dev/notes/',
        sessionId: 'sess-9',
        tempWorkspaceBase: '/tmp/tw'
      })
    ).toEqual({
      mountKey: 'session-sess-9',
      hostPath: '/Users/dev/notes',
      guestPath: `${GUEST_WORKSPACE_ROOT}/session-sess-9`
    })

    // 4. 无 projectId、非临时区且无 sessionId -> dir-<hash>（确定性且不同路径不碰撞）
    const dirA = resolveWorkspaceMountSpec({ hostWorkingDirectory: '/Users/dev/a' })
    const dirA2 = resolveWorkspaceMountSpec({ hostWorkingDirectory: '/Users/dev/a/' })
    const dirB = resolveWorkspaceMountSpec({ hostWorkingDirectory: '/Users/dev/b' })
    expect(dirA.mountKey).toMatch(/^dir-[0-9a-f]{8}$/)
    expect(dirA).toEqual(dirA2)
    expect(dirA.guestPath).toBe(`${GUEST_WORKSPACE_ROOT}/${dirA.mountKey}`)
    expect(dirA.mountKey).not.toBe(dirB.mountKey)

    // 空/空白 hostWorkingDirectory 抛错
    expect(() => resolveWorkspaceMountSpec({ hostWorkingDirectory: '' })).toThrow(/empty/i)
    expect(() => resolveWorkspaceMountSpec({ hostWorkingDirectory: '   ' })).toThrow(/empty/i)
  })

  it('WS-07 createWorkspacePathMapper POSIX 双向映射与空根恒等透传', () => {
    const mapper = createWorkspacePathMapper('/Users/dev/proj/', '/workspace/p1/')
    expect(mapper.toGuest('/Users/dev/proj')).toBe('/workspace/p1')
    expect(mapper.toGuest('/Users/dev/proj/')).toBe('/workspace/p1')
    expect(mapper.toGuest('/Users/dev/proj/src/app.ts')).toBe('/workspace/p1/src/app.ts')
    expect(mapper.toGuest('/Users/dev/proj/src/dir/')).toBe('/workspace/p1/src/dir')
    expect(mapper.toGuest('/etc/hosts')).toBe('/etc/hosts')

    expect(mapper.toHost('/workspace/p1')).toBe('/Users/dev/proj')
    expect(mapper.toHost('/workspace/p1/')).toBe('/Users/dev/proj')
    expect(mapper.toHost('/workspace/p1/src/app.ts')).toBe('/Users/dev/proj/src/app.ts')
    expect(mapper.toHost('/tmp/other.txt')).toBe('/tmp/other.txt')

    // 空根恒等透传
    for (const [h, g] of [
      [null, '/workspace/p1'],
      ['/Users/dev/proj', undefined],
      ['  ', '/workspace/p1'],
      ['/Users/dev/proj', '']
    ] as const) {
      const id = createWorkspacePathMapper(h, g)
      expect(id.toGuest('/Users/dev/proj/a.ts')).toBe('/Users/dev/proj/a.ts')
      expect(id.toHost('/workspace/p1/a.ts')).toBe('/workspace/p1/a.ts')
    }
  })

  it('WS-08 createWorkspacePathMapper 安全边界：前缀碰撞、.. 逃逸与内部规范化', () => {
    const mapper = createWorkspacePathMapper('/tmp/proj', '/workspace/p1')

    // 前缀碰撞不匹配
    expect(mapper.toGuest('/tmp/proj2/a.ts')).toBe('/tmp/proj2/a.ts')
    expect(mapper.toHost('/workspace/p10/a.ts')).toBe('/workspace/p10/a.ts')

    // `..` 逃逸原样透传
    expect(mapper.toGuest('/tmp/proj/../secret')).toBe('/tmp/proj/../secret')
    expect(mapper.toGuest('/tmp/proj/a/../../secret')).toBe('/tmp/proj/a/../../secret')
    expect(mapper.toHost('/workspace/p1/../etc/passwd')).toBe('/workspace/p1/../etc/passwd')
    expect(mapper.toHost('/workspace/p1/a/../../other')).toBe('/workspace/p1/a/../../other')

    // 内部非逃逸 `..` 规范化后正确映射
    expect(mapper.toGuest('/tmp/proj/a/b/../c.ts')).toBe('/workspace/p1/a/c.ts')
    expect(mapper.toGuest('/tmp/proj/a/..')).toBe('/workspace/p1')
    expect(mapper.toHost('/workspace/p1/a/b/../c.ts')).toBe('/tmp/proj/a/c.ts')
    expect(mapper.toHost('/workspace/p1/a/..')).toBe('/tmp/proj')
  })

  it('WS-09 createWorkspacePathMapper Windows 宿主路径映射（普通目录、盘符根、大小写、混合斜杠与安全边界）', () => {
    const repo = createWorkspacePathMapper('C:\\Users\\dev\\repo', '/workspace/win-repo')
    expect(repo.toGuest('C:\\Users\\dev\\repo')).toBe('/workspace/win-repo')
    expect(repo.toGuest('C:\\Users\\dev\\repo\\src\\index.ts')).toBe(
      '/workspace/win-repo/src/index.ts'
    )
    // 盘符大小写不敏感与混合斜杠
    expect(repo.toGuest('c:/Users/dev/repo/a.ts')).toBe('/workspace/win-repo/a.ts')
    expect(repo.toGuest('c:\\Users/dev\\repo/sub\\file.ts')).toBe('/workspace/win-repo/sub/file.ts')
    // 反向映射回到 Windows 反斜杠风格
    expect(repo.toHost('/workspace/win-repo')).toBe('C:\\Users\\dev\\repo')
    expect(repo.toHost('/workspace/win-repo/src/index.ts')).toBe(
      'C:\\Users\\dev\\repo\\src\\index.ts'
    )
    // 前缀碰撞与 `..` 逃逸
    expect(repo.toGuest('C:\\Users\\dev\\repo2\\x.ts')).toBe('C:\\Users\\dev\\repo2\\x.ts')
    expect(repo.toGuest('C:\\Users\\dev\\repo\\..\\secret.txt')).toBe(
      'C:\\Users\\dev\\repo\\..\\secret.txt'
    )
    expect(repo.toHost('/workspace/win-repo2/x.ts')).toBe('/workspace/win-repo2/x.ts')
    expect(repo.toHost('/workspace/win-repo/../escape')).toBe('/workspace/win-repo/../escape')

    // Windows 盘符根目录 `C:\`（不能产出双反斜杠）
    const driveRoot = createWorkspacePathMapper('C:\\', '/workspace/drive-c')
    expect(driveRoot.toGuest('C:\\')).toBe('/workspace/drive-c')
    expect(driveRoot.toGuest('c:/Windows/System32')).toBe('/workspace/drive-c/Windows/System32')
    expect(driveRoot.toHost('/workspace/drive-c')).toBe('C:\\')
    expect(driveRoot.toHost('/workspace/drive-c/Users/dev')).toBe('C:\\Users\\dev')
  })

  it('WS-10 assertMountedGuestWorkspace fail-closed 校验', () => {
    expect(assertMountedGuestWorkspace('/workspace/p1', '/host/p1')).toBe('/workspace/p1')
    expect(assertMountedGuestWorkspace('  /workspace/p1  ', '/host/p1')).toBe('/workspace/p1')

    const hostPath = '/Users/dev/my-project'
    for (const bad of [null, undefined, '', '   ', 'workspace/p1', './p1']) {
      expect(
        () => assertMountedGuestWorkspace(bad, hostPath),
        `bad=${JSON.stringify(bad)}`
      ).toThrow(hostPath)
    }
  })
})

describe('i18n 三语契约（I18N-01 / I18N-FP-01）', () => {
  const locales = [
    ['zh', zh],
    ['en', en],
    ['ja', ja]
  ] as const

  it('I18N-01 zh/en/ja 均包含非空 runtimeEnv.* 与 web.pickFolderNew* 键，且已移除 mountNone / summaryMountNone', () => {
    const requiredRuntimeEnvKeys = [
      'mountLabel',
      'mountRw',
      'mountRo',
      'mountHint',
      'summaryMountRw',
      'summaryMountRo'
    ] as const
    const requiredWebKeys = [
      'pickFolderNew',
      'pickFolderNewPlaceholder',
      'pickFolderNewCreate'
    ] as const

    for (const [lang, bundle] of locales) {
      const rt = bundle.runtimeEnv as Record<string, unknown>
      for (const key of requiredRuntimeEnvKeys) {
        expect(typeof rt[key], `${lang}.runtimeEnv.${key}`).toBe('string')
        expect((rt[key] as string).trim().length, `${lang}.runtimeEnv.${key}`).toBeGreaterThan(0)
      }
      expect('mountNone' in rt, `${lang}.runtimeEnv.mountNone should be removed`).toBe(false)
      expect(
        'summaryMountNone' in rt,
        `${lang}.runtimeEnv.summaryMountNone should be removed`
      ).toBe(false)

      const web = bundle.web as Record<string, unknown>
      for (const key of requiredWebKeys) {
        expect(typeof web[key], `${lang}.web.${key}`).toBe('string')
        expect((web[key] as string).trim().length, `${lang}.web.${key}`).toBeGreaterThan(0)
      }
    }
  })

  it('I18N-FP-01 zh/en/ja 均包含固定位置目录选择器与新建文件夹错误文案及一致插值占位符', () => {
    const requiredKeys = [
      'fixedPickTitle',
      'fixedPickLocation',
      'fixedPickEmpty',
      'fixedPickRetry',
      'pickFolderNew',
      'pickFolderNewPlaceholder',
      'pickFolderNewCreate',
      'pickFolderNewExists',
      'pickFolderNewInvalid',
      'pickFolderNewDenied',
      'pickFolderNewError'
    ] as const

    for (const [lang, bundle] of locales) {
      const web = bundle.web as Record<string, unknown>
      for (const key of requiredKeys) {
        expect(typeof web[key], `${lang}.web.${key}`).toBe('string')
        expect((web[key] as string).trim().length, `${lang}.web.${key}`).toBeGreaterThan(0)
      }
      expect(web.fixedPickLocation as string, `${lang}.web.fixedPickLocation`).toContain(
        '{{folder}}'
      )
      expect(web.pickFolderNewError as string, `${lang}.web.pickFolderNewError`).toContain(
        '{{code}}'
      )
    }
  })
})
