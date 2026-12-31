/**
 * `networkDownloadUrl` 与网络服务 `/files/download`（及 `/files/media` 对照）的 `local=1` 参数语义：
 *
 * - FDL-U1 `networkDownloadUrl`：缺省 / `{}` / `{ local: false }` 不带 `local=`；`{ local: true }` 拼 `&local=1` 且 URL 参数可取回。
 * - FDL-R1..R8 真实 `createNetworkServer` 监听 127.0.0.1 随机端口，`fileRoutes: () => deps` 每请求现取：
 *   - 不带 `local=1` 走 `resolveStreamTarget`（exec 目标经假 `ExecClient.stat` / `readStream` 回远端字节）；
 *   - `local=1` 强制控制面 `node:fs` 流式返回本地文件，绕过 `resolveStreamTarget` 与远端 client，但仍过 `judgePath`、
 *     仍做参数校验（400）/ 404 / HEAD / Range，且响应带 `attachment` 与 `no-store`；
 *   - FDL-R3 用真实的 `resolveAbsoluteStreamTarget`（配 `isExternalDefaultExecd` 开关）对照分流；
 *   - FDL-R8 `/files/media` 不认 `local=1` 改道参数。
 *
 * 本地文件：临时目录下 `报告 1.zip`（`LOCAL_BYTES`）；远端假 client 回 `REMOTE_BYTES`。两者内容不同以便区分来源。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve as pathResolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GateVerdict } from '@shuvix/agent-runtime'
import type { ExecClient } from '@shuvix/exec-client'
import { networkDownloadUrl, networkMediaUrl } from '../../../../shared/networkRoutes'
import { createNetworkDispatcher } from '../dispatch'
import type { FileRouteDeps, PreviewRouteTarget } from '../fileRoutes'
import { createNetworkLinkHub } from '../networkLinks'
import { createNetworkServer, type NetworkServer } from '../server'
import { createNetworkTransport } from '../transport'
import { resolveAbsoluteStreamTarget } from '../../../services/fileServing'

const execState = vi.hoisted(() => ({
  externalExecd: false,
  getDefaultExecClient: vi.fn()
}))

// 顶掉 fileServing 的重依赖（DB / 会话服务 / 工具上下文 / Electron 路径），只测它的分流逻辑
vi.mock('../../../services/sessionService', () => ({
  sessionService: { getById: () => undefined }
}))
vi.mock('../../../services/toolContext', () => ({
  resolveProjectConfig: () => ({ workingDirectory: '/' })
}))
vi.mock('../../../utils/toolUtils/pathUtils', () => ({
  resolveReadPath: (p: string, wd: string) => pathResolve(wd || '/', p)
}))
vi.mock('../../../utils/execd/defaultExecClient', () => ({
  getDefaultExecClient: execState.getDefaultExecClient,
  isExternalDefaultExecd: () => execState.externalExecd
}))
vi.mock('../../../services/sessionExecEnv', () => ({
  sessionRuntimeEnvId: () => 'host',
  resolveSessionExecEnv: () => Promise.reject(new Error('not used'))
}))
vi.mock('../../../utils/paths', () => ({
  getSandboxLibsDir: () => '/tmp'
}))
vi.mock('../../../services/shownImages', () => ({
  shownImagePathOfRef: () => undefined
}))
vi.mock('../../../services/fileLibrary', () => ({
  libraryPathOfRef: () => undefined
}))

const LOCAL_NAME = '报告 1.zip'
const LOCAL_BYTES = Buffer.from('0123456789-local-control-plane')
const REMOTE_BYTES = Buffer.from('REMOTE-execd-payload-ABCDEFGH')

let tmp = ''
let localFile = ''
let port = 0
let server: NetworkServer | undefined
let deps: FileRouteDeps
let fakeClient: { stat: ReturnType<typeof vi.fn>; readStream: ReturnType<typeof vi.fn> }
type ResolveStreamFn = (absolutePath: string, sessionId?: string) => PreviewRouteTarget
let resolveStreamTargetSpy: ReturnType<typeof vi.fn<ResolveStreamFn>>

function makeFakeClient(): typeof fakeClient {
  return {
    stat: vi.fn(async (_p: string) => ({
      exists: true,
      is_file: true,
      size: REMOTE_BYTES.length
    })),
    readStream: vi.fn(
      (_p: string, opts: { offset: number; maxBytes: number }): AsyncIterable<Uint8Array> =>
        (async function* (): AsyncGenerator<Uint8Array> {
          yield REMOTE_BYTES.subarray(opts.offset, opts.offset + opts.maxBytes)
        })()
    )
  }
}

function execTarget(absolutePath: string): PreviewRouteTarget {
  return {
    kind: 'exec',
    absolutePath,
    policyPath: absolutePath,
    getClient: async (): Promise<ExecClient> => fakeClient as unknown as ExecClient
  }
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'shuvix-file-download-local-'))
  localFile = join(tmp, LOCAL_NAME)
  writeFileSync(localFile, LOCAL_BYTES)

  const transport = createNetworkTransport()
  server = createNetworkServer({
    transport,
    dispatcher: createNetworkDispatcher({ definitionOf: transport.definitionOf }),
    links: createNetworkLinkHub({ accept: () => {} }),
    rendererDir: () => tmp,
    fileRoutes: () => deps,
    heartbeatMs: 60_000
  })
  port = await server.start(0, '127.0.0.1')
})

afterAll(async () => {
  await server?.stop()
  rmSync(tmp, { recursive: true, force: true })
})

beforeEach(() => {
  fakeClient = makeFakeClient()
  execState.externalExecd = false
  execState.getDefaultExecClient.mockReset()
  execState.getDefaultExecClient.mockResolvedValue(fakeClient as unknown as ExecClient)
  resolveStreamTargetSpy = vi.fn<ResolveStreamFn>((p, _sessionId) => execTarget(p))
  deps = {
    resolvePreviewPath: (_sessionId: string, p: string) => p,
    resolveStreamTarget: resolveStreamTargetSpy,
    readSandboxLib: async () => undefined,
    logger: { warn: () => {} }
  }
})

interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

function http(
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<HttpResult> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path,
        headers: options.headers,
        agent: false
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('FDL-U networkDownloadUrl', () => {
  it('FDL-U1 缺省 / {} / local:false 不带 local=；local:true 带 local=1 且参数可解析回', () => {
    const p = '/tmp/报告 1.zip'
    const base = `/files/download?path=${encodeURIComponent(p)}`
    expect(networkDownloadUrl(p)).toBe(base)
    expect(networkDownloadUrl(p, {})).toBe(base)
    expect(networkDownloadUrl(p, { local: false })).toBe(base)
    expect(base).not.toContain('local=')

    const localUrl = networkDownloadUrl(p, { local: true })
    expect(localUrl).toBe(`${base}&local=1`)
    const parsed = new URL(localUrl, 'http://h')
    expect(parsed.searchParams.get('path')).toBe(p)
    expect(parsed.searchParams.get('local')).toBe('1')
  })
})

describe('FDL-R /files/download 的 local=1 分流与边界', () => {
  it('FDL-R1 默认 download（无 local 参数）仍委派 resolveStreamTarget 走 exec：回远端字节、attachment', async () => {
    const res = await http(`/files/download?path=${encodeURIComponent(localFile)}&session=s%201`)
    expect(res.status).toBe(200)
    expect(res.body.equals(REMOTE_BYTES)).toBe(true)
    expect(res.body.equals(LOCAL_BYTES)).toBe(false)
    expect(resolveStreamTargetSpy).toHaveBeenCalledTimes(1)
    expect(resolveStreamTargetSpy).toHaveBeenCalledWith(localFile, 's 1')
    expect(String(res.headers['content-disposition'])).toContain('attachment')
  })

  it('FDL-R2 local=1 强制本机不委派：无 session 与带 session=s1 都回本地字节、绕开 resolveStreamTarget 与 client', async () => {
    for (const suffix of ['&local=1', '&local=1&session=s1']) {
      const res = await http(`/files/download?path=${encodeURIComponent(localFile)}${suffix}`)
      expect(res.status).toBe(200)
      expect(res.body.equals(LOCAL_BYTES)).toBe(true)
      expect(res.headers['content-disposition']).toBeDefined()
      expect(String(res.headers['content-disposition'])).toContain('attachment')
      expect(String(res.headers['content-disposition'])).toContain(
        `filename*=UTF-8''${encodeURIComponent(LOCAL_NAME)}`
      )
      expect(res.headers['cache-control']).toBe('no-store')
    }
    expect(resolveStreamTargetSpy).not.toHaveBeenCalled()
    expect(fakeClient.stat).not.toHaveBeenCalled()
    expect(fakeClient.readStream).not.toHaveBeenCalled()
  })

  it('FDL-R3 真实 resolveAbsoluteStreamTarget 对照：外部默认 execd 开启时无 local=1 走 exec，local=1 回本地', async () => {
    execState.externalExecd = true
    deps = { ...deps, resolveStreamTarget: resolveAbsoluteStreamTarget }

    const remote = await http(`/files/download?path=${encodeURIComponent(localFile)}`)
    expect(remote.status).toBe(200)
    expect(remote.body.equals(REMOTE_BYTES)).toBe(true)
    expect(fakeClient.readStream).toHaveBeenCalled()

    fakeClient.stat.mockClear()
    fakeClient.readStream.mockClear()
    const local = await http(`/files/download?path=${encodeURIComponent(localFile)}&local=1`)
    expect(local.status).toBe(200)
    expect(local.body.equals(LOCAL_BYTES)).toBe(true)
    expect(fakeClient.stat).not.toHaveBeenCalled()
    expect(fakeClient.readStream).not.toHaveBeenCalled()
  })

  it('FDL-R4 local=1 仍过 judgePath：拒绝 verdict → 403，正文不含文件内容，resolveStreamTarget 0 次', async () => {
    const verdict = {
      allowed: false,
      effect: 'deny',
      message: 'denied by rule'
    } as unknown as GateVerdict
    const judgePath = vi.fn((_path: string, _route: string) => verdict)
    deps = { ...deps, judgePath }

    const res = await http(`/files/download?path=${encodeURIComponent(localFile)}&local=1`)
    expect(res.status).toBe(403)
    expect(res.body.includes(LOCAL_BYTES)).toBe(false)
    expect(judgePath).toHaveBeenCalledTimes(1)
    expect(judgePath).toHaveBeenCalledWith(localFile, 'download')
    expect(resolveStreamTargetSpy).not.toHaveBeenCalled()
  })

  it('FDL-R5 local=1 坏参数全 400，judgePath 与 resolveStreamTarget 全 0 次', async () => {
    const judgePath = vi.fn(() => ({ allowed: true }) as GateVerdict)
    deps = { ...deps, judgePath }

    const urls = [
      '/files/download?local=1',
      '/files/download?path=&local=1',
      `/files/download?path=${encodeURIComponent('a.zip')}&local=1`,
      `/files/download?path=${encodeURIComponent(`${tmp}/a\0b.zip`)}&local=1`
    ]
    for (const u of urls) {
      const res = await http(u)
      expect(res.status, u).toBe(400)
    }
    expect(judgePath).not.toHaveBeenCalled()
    expect(resolveStreamTargetSpy).not.toHaveBeenCalled()
  })

  it('FDL-R6 local=1 目标本机文件不存在 → 404，resolveStreamTarget 0 次', async () => {
    const missing = join(tmp, '不存在.zip')
    const res = await http(`/files/download?path=${encodeURIComponent(missing)}&local=1`)
    expect(res.status).toBe(404)
    expect(resolveStreamTargetSpy).not.toHaveBeenCalled()
  })

  it('FDL-R7 local=1 支持 HEAD（200 空正文、长度头正确）与 Range（206 切片）', async () => {
    const head = await http(`/files/download?path=${encodeURIComponent(localFile)}&local=1`, {
      method: 'HEAD'
    })
    expect(head.status).toBe(200)
    expect(head.body.length).toBe(0)
    expect(head.headers['content-length']).toBe(String(LOCAL_BYTES.length))

    const partial = await http(`/files/download?path=${encodeURIComponent(localFile)}&local=1`, {
      headers: { Range: 'bytes=2-5' }
    })
    expect(partial.status).toBe(206)
    expect(partial.headers['content-range']).toBe(`bytes 2-5/${LOCAL_BYTES.length}`)
    expect(partial.body.equals(LOCAL_BYTES.subarray(2, 6))).toBe(true)
    expect(resolveStreamTargetSpy).not.toHaveBeenCalled()
  })

  it('FDL-R8 /files/media 的 local=1 不改道 media：仍调 resolveStreamTarget 分流且不带 attachment', async () => {
    const res = await http(`/files/media?path=${encodeURIComponent(localFile)}&local=1`)
    expect(res.status).toBe(200)
    expect(resolveStreamTargetSpy).toHaveBeenCalledTimes(1)
    expect(resolveStreamTargetSpy).toHaveBeenCalledWith(localFile, undefined)
    expect(res.body.equals(REMOTE_BYTES)).toBe(true)
    expect(res.headers['content-disposition']).toBeUndefined()

    // 对照 networkMediaUrl 也照常落到 media 路由
    expect(networkMediaUrl(localFile).startsWith('/files/media?path=')).toBe(true)
  })
})
