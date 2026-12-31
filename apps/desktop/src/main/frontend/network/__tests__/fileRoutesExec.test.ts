/**
 * serveFileRoute 执行面流式分派单测（frontend/network/fileRoutes.ts）。
 *
 * 只 mock utils/httpFile 的 sendFileResponse / sendExecFileResponse（importOriginal 保留真 plainResponse），
 * 直调 serveFileRoute 断言 policyPath 鉴权、preview/media/download 分派、download attachment extraHeaders、
 * 向后兼容回退与 getClient reject 的 500 兜底。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ExecClient } from '@shuvix/exec-client'
import type { GateVerdict } from '@shuvix/agent-runtime'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const h = vi.hoisted(() => ({
  sendFile: vi.fn(async (..._args: unknown[]) => undefined),
  sendExec: vi.fn(async (..._args: unknown[]) => undefined)
}))

vi.mock('../../../utils/httpFile', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../../utils/httpFile')>()
  return { ...orig, sendFileResponse: h.sendFile, sendExecFileResponse: h.sendExec }
})

import {
  attachmentDisposition,
  serveFileRoute,
  type FileRoute,
  type PreviewRouteTarget
} from '../fileRoutes'

const fakeClient = { marker: 'fake-exec-client' } as unknown as ExecClient

const verdict = (allowed: boolean, message?: string): GateVerdict =>
  ({ allowed, message }) as unknown as GateVerdict

interface FakeRes {
  headersSent: boolean
  statusCode: number
  headers: Record<string, unknown>
  body: unknown
  writeHead(status: number, headers?: Record<string, unknown>): FakeRes
  setHeader(name: string, value: unknown): void
  end(body?: unknown): FakeRes
}

function makeRes(): FakeRes {
  return {
    headersSent: false,
    statusCode: 0,
    headers: {} as Record<string, unknown>,
    body: undefined as unknown,
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.statusCode = status
      this.headersSent = true
      if (headers) Object.assign(this.headers, headers)
      return this
    },
    setHeader(name: string, value: unknown) {
      this.headers[name] = value
    },
    end(body?: unknown) {
      this.body = body
      return this
    }
  }
}

const req = { method: 'GET', headers: {} } as unknown as IncomingMessage

function execTarget(
  absolutePath: string,
  policyPath = absolutePath
): PreviewRouteTarget & {
  kind: 'exec'
} {
  return {
    kind: 'exec',
    absolutePath,
    policyPath,
    getClient: vi.fn(async () => fakeClient)
  }
}

function baseDeps(): { resolvePreviewPath: Mock; readSandboxLib: Mock } {
  return {
    resolvePreviewPath: vi.fn(() => '/fallback/c.pdf'),
    readSandboxLib: vi.fn(async () => undefined)
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('serveFileRoute 执行面分流', () => {
  it('FRX-01 preview exec target：judgePath 收到 policyPath（而非 absolutePath），分派 sendExecFileResponse', async () => {
    const target = execTarget('/mnt/exec/a.pdf', '/host-map/a.pdf')
    const judgePath = vi.fn((_path: string, _route: FileRoute): GateVerdict => verdict(true))
    const deps = {
      ...baseDeps(),
      resolvePreviewTarget: vi.fn(() => target),
      judgePath
    }
    const res = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=a.pdf'),
      deps
    )
    expect(judgePath).toHaveBeenCalledTimes(1)
    expect(judgePath).toHaveBeenCalledWith('/host-map/a.pdf', 'preview')
    expect(target.getClient).toHaveBeenCalledTimes(1)
    expect(h.sendExec).toHaveBeenCalledTimes(1)
    expect(h.sendExec).toHaveBeenCalledWith(req, res, fakeClient, '/mnt/exec/a.pdf', undefined)
    expect(h.sendFile).not.toHaveBeenCalled()
    expect(deps.resolvePreviewPath).not.toHaveBeenCalled()
  })

  it('PFR-5 resolvePreviewTarget 返回 Promise<PreviewRouteTarget> 时正确 await 并分发流式读取', async () => {
    const target: PreviewRouteTarget = {
      kind: 'local',
      absolutePath: '/resolved/logical-resource.md'
    }
    const judgePath = vi.fn((_path: string, _route: FileRoute): GateVerdict => verdict(true))
    const deps = {
      ...baseDeps(),
      resolvePreviewTarget: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 5))
        return target
      }),
      judgePath
    }
    const res = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=custom.md'),
      deps
    )
    expect(deps.resolvePreviewTarget).toHaveBeenCalledWith('s1', 'custom.md')
    expect(judgePath).toHaveBeenCalledWith('/resolved/logical-resource.md', 'preview')
    expect(h.sendFile).toHaveBeenCalledTimes(1)
    expect(h.sendFile.mock.calls[0]?.[2]).toBe('/resolved/logical-resource.md')
    expect(h.sendExec).not.toHaveBeenCalled()
    expect(deps.resolvePreviewPath).not.toHaveBeenCalled()
  })

  it('FRX-02 preview exec target 被 judgePath 拒绝 → 403 且 getClient / 两个 send 均 0 次', async () => {
    const target = execTarget('/mnt/exec/a.pdf', '/host-map/a.pdf')
    const judgePath = vi.fn(
      (_path: string, _route: FileRoute): GateVerdict => verdict(false, 'denied by rule')
    )
    const deps = { ...baseDeps(), resolvePreviewTarget: vi.fn(() => target), judgePath }
    const res = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=a.pdf'),
      deps
    )
    expect(res.statusCode).toBe(403)
    expect(String(res.body)).toContain('denied by rule')
    expect(judgePath).toHaveBeenCalledWith('/host-map/a.pdf', 'preview')
    expect(target.getClient).not.toHaveBeenCalled()
    expect(h.sendExec).not.toHaveBeenCalled()
    expect(h.sendFile).not.toHaveBeenCalled()

    // deniedText 自定义文本
    const res2 = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res2 as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=a.pdf'),
      { ...deps, deniedText: () => 'custom denied text' }
    )
    expect(res2.statusCode).toBe(403)
    expect(res2.body).toBe('custom denied text')
  })

  it('FRX-03 preview local target：放行分派 sendFileResponse，拒绝 403', async () => {
    const target: PreviewRouteTarget = { kind: 'local', absolutePath: '/local/b.png' }
    const judgePath = vi.fn((_path: string, _route: FileRoute): GateVerdict => verdict(true))
    const deps = { ...baseDeps(), resolvePreviewTarget: vi.fn(() => target), judgePath }
    const res = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=b.png'),
      deps
    )
    expect(judgePath).toHaveBeenCalledWith('/local/b.png', 'preview')
    expect(h.sendFile).toHaveBeenCalledTimes(1)
    expect(h.sendFile.mock.calls[0][2]).toBe('/local/b.png')
    expect(h.sendExec).not.toHaveBeenCalled()

    h.sendFile.mockClear()
    judgePath.mockReturnValue(verdict(false, 'nope'))
    const res2 = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res2 as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=b.png'),
      deps
    )
    expect(res2.statusCode).toBe(403)
    expect(h.sendFile).not.toHaveBeenCalled()
    expect(h.sendExec).not.toHaveBeenCalled()
  })

  it('FRX-04 preview 向后兼容：无 resolvePreviewTarget 走 resolvePreviewPath；resolvePreviewTarget throw → 404', async () => {
    const deps = baseDeps()
    const res = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=dir%2Fc.pdf'),
      deps
    )
    expect(deps.resolvePreviewPath).toHaveBeenCalledTimes(1)
    expect(deps.resolvePreviewPath).toHaveBeenCalledWith('s1', 'dir/c.pdf')
    expect(h.sendFile).toHaveBeenCalledTimes(1)
    expect(h.sendFile.mock.calls[0][2]).toBe('/fallback/c.pdf')
    expect(h.sendExec).not.toHaveBeenCalled()

    h.sendFile.mockClear()
    const res2 = makeRes()
    await serveFileRoute(
      'preview',
      req,
      res2 as unknown as ServerResponse,
      new URL('http://x/files/preview?session=s1&path=a.pdf'),
      {
        ...deps,
        resolvePreviewTarget: vi.fn(() => {
          throw new Error('bad target')
        })
      }
    )
    expect(res2.statusCode).toBe(404)
    expect(res2.body).toBe('Not found.')
    expect(h.sendFile).not.toHaveBeenCalled()
    expect(h.sendExec).not.toHaveBeenCalled()
  })

  it('FRX-05 media / download 把 session query（或 undefined）传给 resolveStreamTarget', async () => {
    for (const [route, query, expectedSession] of [
      ['media', '?path=/remote/v.mp4&session=env-sess-9', 'env-sess-9'],
      ['media', '?path=/remote/v.mp4', undefined],
      ['download', '?path=/remote/v.mp4', undefined]
    ] as const) {
      const target = execTarget('/remote/v.mp4')
      const resolveStreamTarget = vi.fn(() => target)
      await serveFileRoute(
        route,
        req,
        makeRes() as unknown as ServerResponse,
        new URL('http://x' + query),
        { ...baseDeps(), resolveStreamTarget }
      )
      expect(resolveStreamTarget).toHaveBeenCalledTimes(1)
      expect(resolveStreamTarget).toHaveBeenCalledWith('/remote/v.mp4', expectedSession)
      expect(h.sendExec).toHaveBeenLastCalledWith(
        req,
        expect.anything(),
        fakeClient,
        '/remote/v.mp4',
        route === 'download' ? expect.any(Object) : undefined
      )
      h.sendExec.mockClear()
    }
  })

  it('FRX-06 download 对 exec target 带 RFC 5987 attachment 与 no-store；media extraHeaders 为 undefined', async () => {
    const target = execTarget('/remote/报告(1).pdf', '/policy/报告(1).pdf')
    const judgePath = vi.fn((_path: string, _route: FileRoute): GateVerdict => verdict(true))
    await serveFileRoute(
      'download',
      req,
      makeRes() as unknown as ServerResponse,
      new URL(`http://x/files/download?path=${encodeURIComponent('/remote/报告(1).pdf')}`),
      { ...baseDeps(), resolveStreamTarget: () => target, judgePath }
    )
    expect(judgePath).toHaveBeenCalledWith('/policy/报告(1).pdf', 'download')
    expect(h.sendExec).toHaveBeenCalledTimes(1)
    const extra = h.sendExec.mock.calls[0][4] as Record<string, string>
    expect(extra).toMatchObject({ 'Cache-Control': 'no-store' })
    expect(extra['Content-Disposition']).toBe(attachmentDisposition('报告(1).pdf'))
    expect(extra['Content-Disposition']).toContain('attachment; filename="')
    expect(extra['Content-Disposition']).toContain("filename*=UTF-8''")
    expect(extra['Content-Disposition']).not.toMatch(/[一-龥]/)

    h.sendExec.mockClear()
    await serveFileRoute(
      'media',
      req,
      makeRes() as unknown as ServerResponse,
      new URL(`http://x/files/media?path=${encodeURIComponent('/remote/报告(1).pdf')}`),
      { ...baseDeps(), resolveStreamTarget: () => target, judgePath }
    )
    expect(h.sendExec).toHaveBeenCalledWith(
      req,
      expect.anything(),
      fakeClient,
      target.absolutePath,
      undefined
    )
  })

  it('FRX-07 media / download 兼容与拒绝：无 resolveStreamTarget 回退 local；拒绝 → 403 全不读', async () => {
    const res1 = makeRes()
    await serveFileRoute(
      'media',
      req,
      res1 as unknown as ServerResponse,
      new URL('http://x/files/media?path=%2Fabs%2Fv.mp4'),
      baseDeps()
    )
    expect(h.sendFile).toHaveBeenCalledTimes(1)
    expect(h.sendFile.mock.calls[0][2]).toBe('/abs/v.mp4')
    expect(h.sendExec).not.toHaveBeenCalled()

    h.sendFile.mockClear()
    const target = execTarget('/remote/v.mp4')
    const res2 = makeRes()
    await serveFileRoute(
      'media',
      req,
      res2 as unknown as ServerResponse,
      new URL('http://x/files/media?path=%2Fremote%2Fv.mp4'),
      {
        ...baseDeps(),
        resolveStreamTarget: () => target,
        judgePath: (_path: string, _route: FileRoute): GateVerdict => verdict(false, 'no')
      }
    )
    expect(res2.statusCode).toBe(403)
    expect(target.getClient).not.toHaveBeenCalled()
    expect(h.sendExec).not.toHaveBeenCalled()
    expect(h.sendFile).not.toHaveBeenCalled()
  })

  it('FRX-08 getClient() reject → 不向外抛，500 Internal error.，logger.warn 含路由名，sendExec 0 次', async () => {
    const target: PreviewRouteTarget = {
      kind: 'exec',
      absolutePath: '/remote/a.pdf',
      policyPath: '/remote/a.pdf',
      getClient: vi.fn(async () => {
        throw new Error('execd offline')
      })
    }
    const logger = { warn: vi.fn() }
    const res = makeRes()
    await expect(
      serveFileRoute(
        'preview',
        req,
        res as unknown as ServerResponse,
        new URL('http://x/files/preview?session=s1&path=a.pdf'),
        { ...baseDeps(), resolvePreviewTarget: () => target, logger }
      )
    ).resolves.toBeUndefined()
    expect(res.statusCode).toBe(500)
    expect(res.body).toBe('Internal error.')
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn.mock.calls[0][0]).toContain('preview')
    expect(h.sendExec).not.toHaveBeenCalled()
  })
})
