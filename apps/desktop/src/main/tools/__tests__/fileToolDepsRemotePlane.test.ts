/**
 * `fileToolDeps.ts` 控制面 vs 执行面路由边界与跨平面 rename EXDEV 保护单测（D-02 / D-03）：
 *
 * - D-02 外部默认 execd（`isRemote: true`, `runtimeEnvId: 'host'`）：
 *   - 控制面路径（`/config/...`）路由到 `controlPlaneFileSystemPort`（绝不发给远端 `ExecClient`）；
 *   - 工作区路径路由到远端 `ExecClient`；
 *   - 跨平面 `rename`（control-plane <-> execution-plane）抛出 `EXDEV`；
 *   - 同平面 `rename` 各自转发到对应 port。
 * - D-03 `unkernel`（`runtimeEnvId: 'uk-1'`, `mounted`）：
 *   - 不绕过挂载映射（即便是匹配控制面根的路径也走 `remotePort`）；
 *   - `resolvePath` 基于挂载工作目录解析，`security.enforcePath` 将 Guest 路径反向映射回宿主路径。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { HOST_ENVIRONMENT_ID } from '@shuvix/chat-protocol/runtimeEnvironment'
import type { FileSystemPort } from '@shuvix/agent-runtime'

const state = vi.hoisted(() => {
  const makePortSpy = (): Record<keyof Required<FileSystemPort>, ReturnType<typeof vi.fn>> => ({
    stat: vi.fn(async () => ({ isFile: true, isDirectory: false, size: 10, mtimeMs: 100 })),
    readTextLines: vi.fn(async function* () {
      yield 'line'
    }),
    readFile: vi.fn(async () => 'content'),
    readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    writeFile: vi.fn(async () => undefined),
    readdir: vi.fn(async () => []),
    readLink: vi.fn(async () => null),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined)
  })
  return {
    isRemote: true,
    runtimeEnvId: 'host' as string,
    workingDirectory: '/workspace/proj-1',
    expectedRemoteCwd: '/workspace/proj-1',
    controlPlanePort: makePortSpy(),
    remotePort: makePortSpy(),
    nodePort: makePortSpy(),
    enforcePath: vi.fn(async () => undefined)
  }
})

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }))
vi.mock('../../utils/toolUtils/controlPlaneFsPort', () => ({
  controlPlaneFileSystemPort: state.controlPlanePort,
  isControlPlanePath: (p: string) => p === '/config' || p.startsWith('/config/')
}))
vi.mock('../../utils/toolUtils/nodeFileSystemPort', () => ({
  nodeFileSystemPort: state.nodePort,
  createDesktopExecFileSystemPort: () => state.remotePort
}))
vi.mock('../toolExecEnv', () => ({
  isToolRemoteExecEnv: () => state.isRemote,
  toolRuntimeEnvId: () => state.runtimeEnvId,
  expectedToolRemoteCwd: () => state.expectedRemoteCwd,
  resolveToolExecEnv: vi.fn(async () => ({
    isRemote: state.isRemote,
    remoteCwd: state.expectedRemoteCwd,
    client: {}
  }))
}))
vi.mock('../../services/toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: state.workingDirectory }),
  getDesktopSecurityContext: () => ({
    enforcePath: state.enforcePath
  }),
  isSessionDocument: () => false,
  TOOL_ABORTED: 'Aborted'
}))
vi.mock('../../services/fileLibrary', () => ({
  describeLibraryItem: vi.fn(),
  forgetNoteLinks: vi.fn(),
  libraryFileOf: vi.fn(),
  recordNoteLinks: vi.fn(async () => undefined)
}))
vi.mock('../../services/knowledge/knowledgePaths', () => ({
  locateBundle: () => null,
  isBuiltinBundle: () => false
}))
vi.mock('../../utils/appEventBus', () => ({ appEventBus: { publish: vi.fn() } }))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}))

import { makeDesktopFileToolDeps } from '../fileToolDeps'
import type { ToolContext } from '../../services/toolContext'

beforeEach(() => {
  vi.clearAllMocks()
  state.isRemote = true
  state.runtimeEnvId = HOST_ENVIRONMENT_ID
  state.workingDirectory = '/workspace/proj-1'
  state.expectedRemoteCwd = '/workspace/proj-1'
})

describe('fileToolDeps 控制面 vs 执行面路由分离（D-02 / D-03）', () => {
  it('D-02 外部默认 execd：控制面路径路由到 controlPlaneFileSystemPort，工作区路径路由到 remotePort，跨平面 rename 抛 EXDEV', async () => {
    const deps = makeDesktopFileToolDeps({ sessionId: 'sess-remote-default' } as ToolContext)

    // 1. 控制面路径（/config/...）-> controlPlaneFileSystemPort
    await deps.port.readFile('/config/knowledge/guide.md')
    await deps.port.writeFile('/config/agents/custom.md', '# agent')
    await deps.port.stat('/config/agents/custom.md')
    await deps.port.readdir('/config/agents')
    await deps.port.remove!('/config/agents/old.md')

    expect(state.controlPlanePort.readFile).toHaveBeenCalledWith('/config/knowledge/guide.md')
    expect(state.controlPlanePort.writeFile).toHaveBeenCalledWith(
      '/config/agents/custom.md',
      '# agent'
    )
    expect(state.controlPlanePort.stat).toHaveBeenCalledWith('/config/agents/custom.md')
    expect(state.controlPlanePort.readdir).toHaveBeenCalledWith('/config/agents')
    expect(state.controlPlanePort.remove).toHaveBeenCalledWith('/config/agents/old.md')
    expect(state.remotePort.readFile).not.toHaveBeenCalled()
    expect(state.remotePort.writeFile).not.toHaveBeenCalled()
    expect(state.nodePort.readFile).not.toHaveBeenCalled()

    // 2. 工作区路径（/workspace/...）-> remotePort
    await deps.port.readFile('/workspace/proj-1/README.md')
    await deps.port.writeFile('/workspace/proj-1/out.txt', 'ok')
    expect(state.remotePort.readFile).toHaveBeenCalledWith('/workspace/proj-1/README.md')
    expect(state.remotePort.writeFile).toHaveBeenCalledWith('/workspace/proj-1/out.txt', 'ok')

    // 3. 同平面 rename 各自正常转发
    await deps.port.rename!('/config/a.md', '/config/b.md')
    expect(state.controlPlanePort.rename).toHaveBeenCalledWith('/config/a.md', '/config/b.md')

    await deps.port.rename!('/workspace/proj-1/a.ts', '/workspace/proj-1/b.ts')
    expect(state.remotePort.rename).toHaveBeenCalledWith(
      '/workspace/proj-1/a.ts',
      '/workspace/proj-1/b.ts'
    )

    // 4. 跨平面 rename 抛 EXDEV（双向均拦）
    await expect(
      deps.port.rename!('/config/secret.md', '/workspace/proj-1/leak.md')
    ).rejects.toMatchObject({ code: 'EXDEV' })

    await expect(
      deps.port.rename!('/workspace/proj-1/a.md', '/config/hijack.md')
    ).rejects.toMatchObject({ code: 'EXDEV' })

    // 相对路径在外部默认 execd 下按 POSIX 路径解析到 workingDirectory
    expect(deps.resolvePath('src/app.ts', 'read')).toBe('/workspace/proj-1/src/app.ts')
    expect(deps.resolvePath('/config/agents/a.md', 'write')).toBe('/config/agents/a.md')
  })

  it('D-03 unkernel（mounted）不绕过挂载映射：即使路径以 /config 开头也走 remotePort，且安全校验做 Guest->Host 映射', async () => {
    state.isRemote = true
    state.runtimeEnvId = 'uk-sandbox-1'
    state.workingDirectory = '/Users/dev/my-repo'
    state.expectedRemoteCwd = '/workspace/proj-uk'

    const deps = makeDesktopFileToolDeps({ sessionId: 'sess-uk-1' } as ToolContext)

    // mounted 模式下，即使路径形如 /config/... 也不应绕过 remotePort 访问宿主机控制面
    await deps.port.readFile('/config/guest-file.conf')
    expect(state.remotePort.readFile).toHaveBeenCalledWith('/config/guest-file.conf')
    expect(state.controlPlanePort.readFile).not.toHaveBeenCalled()

    // 相对路径按 mounted guest cwd 解析
    const resolvedGuest = deps.resolvePath('src/index.ts', 'write')
    expect(resolvedGuest).toBe('/workspace/proj-uk/src/index.ts')

    // enforcePath 将 Guest 挂载路径反向映射回宿主路径
    await deps.security.enforcePath('write', resolvedGuest, {
      toolCallId: 'tc-1',
      toolName: 'write'
    })
    expect(state.enforcePath).toHaveBeenCalledWith(
      'write',
      '/Users/dev/my-repo/src/index.ts',
      expect.objectContaining({ toolCallId: 'tc-1', toolName: 'write' })
    )
  })
})
