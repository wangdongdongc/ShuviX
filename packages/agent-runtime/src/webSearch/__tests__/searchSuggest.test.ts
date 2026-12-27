/**
 * 跨端 OpenSearch 搜索建议单测（WSS-01..WSS-07）：
 *   - WSS-01：开关控制与重导出 searchSuggestEnabled
 *   - WSS-02：不发送输入拦截（空/空白/超 200 字/URL/shuvix:///localhost/IP/本地路径）
 *   - WSS-03：4 家引擎 + 未知/原型链键回退 google、credentials:'omit'、Accept、AbortSignal 与默认全局 fetch
 *   - WSS-04：去自身、去重、最多 8 条、GBK 解码中文、引号/未知/缺省 charset 降级 UTF-8
 *   - WSS-05：错误（非 200 / 坏 JSON / reject / AbortError）静默返回 []、回调 onInfo 且不缓存
 *   - WSS-06：LRU 缓存命中刷新顺序、返回副本防外部污染、引擎隔离、clearCache() 与容量 50 淘汰
 *   - WSS-07：非法 OpenSearch JSON 形状返回 [] 不抛错
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createBrowserSearchSuggestService, searchSuggestEnabled } from '../searchSuggest'

function jsonResponse(
  body: unknown,
  opts: { status?: number; contentType?: string } = {}
): Response {
  const { status = 200, contentType = 'application/json; charset=utf-8' } = opts
  const headers = contentType ? { 'content-type': contentType } : undefined
  return new Response(JSON.stringify(body), { status, headers })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('createBrowserSearchSuggestService（WSS-01..WSS-07）', () => {
  it('WSS-01 开关控制与重导出 searchSuggestEnabled', async () => {
    expect(searchSuggestEnabled(undefined)).toBe(true)
    expect(searchSuggestEnabled(null)).toBe(true)
    expect(searchSuggestEnabled('')).toBe(true)
    expect(searchSuggestEnabled('true')).toBe(true)
    expect(searchSuggestEnabled('false')).toBe(false)

    let enabled = false
    const fetchMock = vi.fn(async () => jsonResponse(['hello', ['hello world']]))
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => enabled,
      fetch: fetchMock
    })

    expect(await svc.suggest('hello', 'google')).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()

    enabled = true
    expect(await svc.suggest('hello', 'google')).toEqual(['hello world'])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    enabled = false
    expect(await svc.suggest('hello', 'google')).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('WSS-02 不发送输入拦截（空/空白/超200字/URL/shuvix:///localhost/IP/本地路径）', async () => {
    const fetchMock = vi.fn(async (url: string) => jsonResponse([url, ['suggestion-1']]))
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock
    })

    const blocked = [
      '',
      '   \t\n ',
      'a'.repeat(201),
      'https://example.com/search',
      'http://internal.corp',
      'file:///etc/passwd',
      'about:blank',
      'data:text/plain,hello',
      'blob:https://example.com/1',
      'javascript:alert(1)',
      'shuvix://settings',
      'custom-scheme:foo',
      'localhost',
      'localhost:3000/api',
      'dev.localhost',
      '127.0.0.1',
      '192.168.1.10:8080/admin',
      '[::1]:8080',
      '/Users/me/notes.md',
      '~/Documents',
      'C:\\Windows\\System32'
    ]
    for (const input of blocked) {
      expect(await svc.suggest(input, 'google'), `should block "${input}"`).toEqual([])
    }
    expect(fetchMock).not.toHaveBeenCalled()

    // 边界允许：恰好 200 字 与 含空格的「词: 文本」
    expect(await svc.suggest('a'.repeat(200), 'google')).toEqual(['suggestion-1'])
    expect(await svc.suggest('note: 买牛奶', 'google')).toEqual(['suggestion-1'])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('WSS-03 4 家引擎 + 未知/原型链键回退 google、请求选项与默认全局 fetch', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(['q', ['q suggestion']])
    )
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock
    })

    await svc.suggest('hello world', 'google')
    await svc.suggest('hello world', 'bing')
    await svc.suggest('hello world', 'baidu')
    await svc.suggest('hello world', 'duckduckgo')
    await svc.suggest('fallback1', 'unknown-engine')
    await svc.suggest('fallback2', 'toString')
    await svc.suggest('fallback3', 'constructor')
    await svc.suggest('fallback4', '__proto__')

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://www.google.com/complete/search?client=firefox&q=hello%20world',
      'https://www.bing.com/osjson.aspx?query=hello%20world',
      'https://www.baidu.com/su?wd=hello%20world&action=opensearch&ie=utf-8',
      'https://duckduckgo.com/ac/?q=hello%20world&type=list',
      'https://www.google.com/complete/search?client=firefox&q=fallback1',
      'https://www.google.com/complete/search?client=firefox&q=fallback2',
      'https://www.google.com/complete/search?client=firefox&q=fallback3',
      'https://www.google.com/complete/search?client=firefox&q=fallback4'
    ])

    const init = fetchMock.mock.calls[0]![1]
    expect(init.credentials).toBe('omit')
    expect(init.headers).toEqual({ Accept: 'application/json, text/javascript, */*' })
    expect(init.signal).toBeInstanceOf(AbortSignal)

    // 缺省 options.fetch 走全局 fetch
    const globalFetch = vi.fn(async () => jsonResponse(['g', ['global hit']]))
    vi.stubGlobal('fetch', globalFetch)
    const defaultSvc = createBrowserSearchSuggestService({ isEnabled: () => true })
    expect(await defaultSvc.suggest('g', 'google')).toEqual(['global hit'])
    expect(globalFetch).toHaveBeenCalledTimes(1)
  })

  it('WSS-04 去自身、去重、最多 8 条、charset=GBK 解码中文、引号/未知/缺省 charset 降级 UTF-8', async () => {
    const fetchMock =
      vi.fn<NonNullable<Parameters<typeof createBrowserSearchSuggestService>[0]['fetch']>>()
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock
    })

    // 去自身（大小写不敏感）、去重、trim、最多 8 条
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        'TypeScript',
        [
          'typescript',
          '  TypeScript  ',
          'ts 1',
          'TS 1',
          'ts 2',
          'ts 3',
          'ts 4',
          'ts 5',
          'ts 6',
          'ts 7',
          'ts 8',
          'ts 9'
        ]
      ])
    )
    expect(await svc.suggest('TypeScript', 'google')).toEqual([
      'ts 1',
      'ts 2',
      'ts 3',
      'ts 4',
      'ts 5',
      'ts 6',
      'ts 7',
      'ts 8'
    ])

    // charset=GBK 解码中文：'中文' = D6 D0 CE C4，'建议' = BD A8 D2 E9
    const gbkBytes = new Uint8Array([
      ...new TextEncoder().encode('["q",["'),
      0xd6,
      0xd0,
      0xce,
      0xc4,
      0xbd,
      0xa8,
      0xd2,
      0xe9,
      ...new TextEncoder().encode('"]]')
    ])
    fetchMock.mockResolvedValueOnce(
      new Response(gbkBytes, {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=GBK' }
      })
    )
    expect(await svc.suggest('q', 'baidu')).toEqual(['中文建议'])

    // 引号 charset
    fetchMock.mockResolvedValueOnce(
      jsonResponse(['quoted', ['引号解码']], {
        contentType: 'application/json; charset="utf-8"'
      })
    )
    expect(await svc.suggest('quoted', 'google')).toEqual(['引号解码'])

    // 未知 charset 降级 UTF-8
    fetchMock.mockResolvedValueOnce(
      jsonResponse(['unknown-cs', ['降级成功']], {
        contentType: 'application/json; charset=not-a-real-charset-xyz'
      })
    )
    expect(await svc.suggest('unknown-cs', 'google')).toEqual(['降级成功'])

    // 缺省 Content-Type 降级 UTF-8
    fetchMock.mockResolvedValueOnce(
      new Response(new TextEncoder().encode(JSON.stringify(['no-ct', ['无头解码']])), {
        status: 200
      })
    )
    expect(await svc.suggest('no-ct', 'google')).toEqual(['无头解码'])
  })

  it('WSS-05 错误（非 200 / 坏 JSON / reject / AbortError）静默返回 []、回调 onInfo 且不缓存', async () => {
    const fetchMock =
      vi.fn<NonNullable<Parameters<typeof createBrowserSearchSuggestService>[0]['fetch']>>()
    const onInfo = vi.fn()
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock,
      onInfo
    })

    // 1. 非 200：返回 [] 且不缓存
    fetchMock.mockResolvedValueOnce(new Response('Server Error', { status: 503 }))
    expect(await svc.suggest('retry-503', 'google')).toEqual([])
    fetchMock.mockResolvedValueOnce(jsonResponse(['retry-503', ['recovered-503']]))
    expect(await svc.suggest('retry-503', 'google')).toEqual(['recovered-503'])

    // 2. 坏 JSON：返回 []、回调 onInfo 且不缓存
    fetchMock.mockResolvedValueOnce(
      new Response('{not json', {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    expect(await svc.suggest('bad-json', 'bing')).toEqual([])
    expect(onInfo).toHaveBeenLastCalledWith(expect.stringContaining('bing'))
    fetchMock.mockResolvedValueOnce(jsonResponse(['bad-json', ['recovered-json']]))
    expect(await svc.suggest('bad-json', 'bing')).toEqual(['recovered-json'])

    // 3. fetch reject：返回 []、回调 onInfo 且不缓存
    fetchMock.mockRejectedValueOnce(new Error('network down'))
    expect(await svc.suggest('net-err', 'baidu')).toEqual([])
    expect(onInfo).toHaveBeenLastCalledWith(
      expect.stringContaining('search suggestions from baidu failed: network down')
    )
    fetchMock.mockResolvedValueOnce(jsonResponse(['net-err', ['recovered-net']]))
    expect(await svc.suggest('net-err', 'baidu')).toEqual(['recovered-net'])

    // 4. AbortError：返回 []、回调 onInfo 且不缓存
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    fetchMock.mockRejectedValueOnce(abortErr)
    expect(await svc.suggest('abort-q', 'duckduckgo')).toEqual([])
    expect(onInfo).toHaveBeenLastCalledWith(expect.stringContaining('duckduckgo'))
    fetchMock.mockResolvedValueOnce(jsonResponse(['abort-q', ['recovered-abort']]))
    expect(await svc.suggest('abort-q', 'duckduckgo')).toEqual(['recovered-abort'])
  })

  it('WSS-06 LRU 缓存命中刷新顺序、返回副本防外部污染、引擎隔离、clearCache() 与容量 50 淘汰', async () => {
    const fetchMock = vi.fn(async (url: string) => jsonResponse(['', [`res:${url}`]]))
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock
    })

    // 返回副本防外部污染（首次返回与缓存命中返回均独立）
    const first = await svc.suggest('mutate', 'google')
    first.push('polluted')
    first[0] = 'tampered'
    const second = await svc.suggest('mutate', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(second).toEqual(['res:https://www.google.com/complete/search?client=firefox&q=mutate'])
    second.push('polluted-2')
    const third = await svc.suggest('mutate', 'google')
    expect(third).toEqual(['res:https://www.google.com/complete/search?client=firefox&q=mutate'])

    // 引擎隔离：同词不同引擎独立缓存
    await svc.suggest('mutate', 'bing')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // clearCache 清空后重新发起请求
    svc.clearCache()
    await svc.suggest('mutate', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 容量 50 与 LRU 命中刷新顺序：填满 q0..q49，命中刷新 q0，插入 q50 后淘汰 q1 而保留 q0
    svc.clearCache()
    fetchMock.mockClear()
    for (let i = 0; i < 50; i++) {
      await svc.suggest(`q${i}`, 'google')
    }
    expect(fetchMock).toHaveBeenCalledTimes(50)

    // 命中 q0，使其刷新为 MRU（此时 q1 成为最久未用）
    await svc.suggest('q0', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(50)

    // 插入第 51 项 q50，淘汰 q1
    await svc.suggest('q50', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(51)

    // q0 仍在缓存中（无新请求）
    await svc.suggest('q0', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(51)

    // q1 已被淘汰（触发新请求）
    await svc.suggest('q1', 'google')
    expect(fetchMock).toHaveBeenCalledTimes(52)
  })

  it('WSS-07 非法 OpenSearch JSON 形状返回 [] 不抛错', async () => {
    const shapes: unknown[] = [
      null,
      {},
      [],
      ['only-query'],
      ['query', 'not-an-array'],
      ['query', { a: 1 }],
      ['query', [123, null, undefined, '', '   ', { x: 1 }]]
    ]
    const fetchMock =
      vi.fn<NonNullable<Parameters<typeof createBrowserSearchSuggestService>[0]['fetch']>>()
    const svc = createBrowserSearchSuggestService({
      isEnabled: () => true,
      fetch: fetchMock
    })

    for (let i = 0; i < shapes.length; i++) {
      fetchMock.mockResolvedValueOnce(jsonResponse(shapes[i]))
      await expect(svc.suggest(`shape-${i}`, 'google')).resolves.toEqual([])
    }
  })
})
