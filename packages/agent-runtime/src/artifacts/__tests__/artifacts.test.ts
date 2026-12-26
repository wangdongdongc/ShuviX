import { describe, expect, it, vi } from 'vitest'
import { artifactResourceUri } from '@shuvix/chat-protocol/resourceUri'
import type { ChatMessage } from '@shuvix/chat-protocol/types/chatMessage'
import { SANDBOX_CSP } from '@shuvix/chat-protocol/utils/interactiveFence'
import { invokeTool, resultText } from '@shuvix/agent-runtime/tools/testing/invokeTool'
import { createMemoryRegistryFs, type RegistryFsPort } from '../../registries/fsPort'
import type { SecurityContext } from '../../security'
import {
  ArtifactStoreCore,
  SharedArtifactTool,
  adoptFigure,
  isSafeArtifactSessionId,
  listAdoptableFigures,
  titleOf,
  withStandaloneCsp
} from '../index'

function makeMsg(role: 'user' | 'assistant', content: string, id = 'm1'): ChatMessage {
  return { id, role, content, createdAt: 1000 } as unknown as ChatMessage
}

function makeSecurity(enforce?: SecurityContext['enforceResource']): SecurityContext {
  return {
    enforceResource: enforce ?? vi.fn(async () => undefined)
  } as unknown as SecurityContext
}

describe('Artifacts & SharedArtifactTool', () => {
  it('ART-01 ArtifactStoreCore.writeArtifact 扩展名白名单、slug 去重与观察者容错', () => {
    const fs = createMemoryRegistryFs()
    const onWritten = vi.fn(() => {
      throw new Error('observer boom')
    })
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`,
      onWritten
    })

    // 白名单全部放行（含前导点与大写）
    for (const [ext, expectedExt] of [
      ['.SVG', 'svg'],
      ['md', 'md'],
      ['TXT', 'txt'],
      ['.csv', 'csv'],
      ['json', 'json'],
      ['html', 'html']
    ] as const) {
      const info = store.writeArtifact({
        sessionId: 's1',
        title: `Doc ${expectedExt}`,
        ext,
        content: `body-${expectedExt}`
      })
      expect(info.name).toBe(`doc-${expectedExt}.${expectedExt}`)
      expect(fs.isFile(info.path)).toBe(true)
    }
    // 观察者抛错不影响落盘
    expect(onWritten).toHaveBeenCalledTimes(6)

    // 拒绝非白名单扩展名
    for (const badExt of ['js', 'sh', 'png', '', '.exe']) {
      expect(() =>
        store.writeArtifact({ sessionId: 's1', title: 'Bad', ext: badExt, content: 'x' })
      ).toThrow(/unsupported artifact type/i)
    }

    // slug 保留中文/Unicode、纯符号回落 artifact、超长截断、重名 -2 / -3
    const zh = store.writeArtifact({
      sessionId: 's2',
      title: '架构设计 图谱 v1',
      ext: 'md',
      content: '# 架构设计'
    })
    expect(zh.name).toBe('架构设计-图谱-v1.md')

    const sym1 = store.writeArtifact({
      sessionId: 's2',
      title: '!!!@@@###',
      ext: 'txt',
      content: 'first'
    })
    const sym2 = store.writeArtifact({
      sessionId: 's2',
      title: '   ',
      ext: 'txt',
      content: 'second'
    })
    const sym3 = store.writeArtifact({
      sessionId: 's2',
      title: '---',
      ext: 'txt',
      content: 'third'
    })
    expect([sym1.name, sym2.name, sym3.name]).toEqual([
      'artifact.txt',
      'artifact-2.txt',
      'artifact-3.txt'
    ])

    const longTitle = 'a'.repeat(100)
    const longInfo = store.writeArtifact({
      sessionId: 's2',
      title: longTitle,
      ext: 'txt',
      content: 'long'
    })
    expect(longInfo.name.replace(/\.txt$/, '').length).toBeLessThanOrEqual(60)
  })

  it('ART-02 withStandaloneCsp 与 HTML 落盘 CSP 注入幂等，非 html 不注入', () => {
    const cspLine = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`
    const rawHtml = '<title>Demo</title><div>Hi</div>'
    const once = withStandaloneCsp(rawHtml)
    expect(once).toBe(`${cspLine}\n${rawHtml}`)
    expect(withStandaloneCsp(once)).toBe(once)

    const fs = createMemoryRegistryFs()
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })

    const html1 = store.writeArtifact({
      sessionId: 's1',
      title: 'Page 1',
      ext: 'html',
      content: rawHtml
    })
    expect(fs.readText(html1.path)).toBe(`${cspLine}\n${rawHtml}`)

    const html2 = store.writeArtifact({
      sessionId: 's1',
      title: 'Page 2',
      ext: 'html',
      content: once
    })
    const disk2 = fs.readText(html2.path)!
    expect(disk2).toBe(once)
    expect(disk2.split(cspLine).length - 1).toBe(1)

    const svg = store.writeArtifact({
      sessionId: 's1',
      title: 'Pic',
      ext: 'svg',
      content: '<svg></svg>'
    })
    expect(fs.readText(svg.path)).toBe('<svg></svg>')
  })

  it('ART-03 titleOf 标题提取优先级与纯空白降级', () => {
    const cspLine = `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">`

    // HTML <title>（含前置 CSP <meta>）优先于后续 SVG/Markdown
    expect(
      titleOf(
        `${cspLine}\n<title>  HTML Title  </title><svg aria-label="SVG Aria"><title>SVG Title</title></svg>\n# MD`,
        'fallback.html'
      )
    ).toBe('HTML Title')

    // 纯空白 <title> 降级到 SVG aria-label
    expect(
      titleOf(
        '<title>   </title><svg aria-label="Aria Label"><title>Root Title</title></svg>\n# MD',
        'fallback.svg'
      )
    ).toBe('Aria Label')

    // 纯空白 aria-label 降级到 SVG 根 <title>
    expect(
      titleOf('<svg aria-label="  "><title>  SVG Root Title </title></svg>\n# MD', 'fallback.svg')
    ).toBe('SVG Root Title')

    // 纯空白 SVG <title> 降级到 Markdown # 标题
    expect(titleOf('<svg><title>   </title></svg>\n#   MD Heading  ', 'fallback.md')).toBe(
      'MD Heading'
    )

    // 无标题回退文件名主干
    expect(titleOf('plain text without heading', 'my-report.final.txt')).toBe('my-report.final')
  })

  it('ART-04 findArtifact / readArtifact / listArtifacts / writeArtifact 与安全 sessionId 防护', () => {
    const fs = createMemoryRegistryFs({
      '/artifacts/s1/.hidden.md': '# Hidden',
      '/artifacts/s1/Alpha.md': '# Shared Title\nAlpha body',
      '/artifacts/s1/Beta.md': '# Shared Title\nBeta body',
      '/artifacts/s1/Unique.md': '# Unique Heading\nUnique body'
    })
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })

    // 忽略 . 开头隐藏文件
    expect(store.listArtifacts('s1').map((a) => a.name)).toEqual([
      'Alpha.md',
      'Beta.md',
      'Unique.md'
    ])

    // 文件名不区分大小写精确匹配优先
    expect(store.findArtifact('s1', 'alpha.md')?.name).toBe('Alpha.md')
    expect(store.readArtifact('s1', 'ALPHA.MD')).toBe('# Shared Title\nAlpha body')

    // 标题不区分大小写唯一匹配
    expect(store.findArtifact('s1', 'unique heading')?.name).toBe('Unique.md')
    expect(store.readArtifact('s1', 'UNIQUE HEADING')).toBe('# Unique Heading\nUnique body')

    // 同标题存在两个产物时拒绝猜测返回 null
    expect(store.findArtifact('s1', 'shared title')).toBeNull()
    expect(store.readArtifact('s1', 'shared title')).toBeNull()

    // 不安全 sessionId 全部拦截（DEF-01: writeArtifact 抛错）
    for (const badId of ['', '.', '..', '../s', 'a/b', 'a\\b']) {
      expect(isSafeArtifactSessionId(badId), badId).toBe(false)
      expect(store.listArtifacts(badId), `list ${badId}`).toEqual([])
      expect(store.findArtifact(badId, 'Alpha.md'), `find ${badId}`).toBeNull()
      expect(store.readArtifact(badId, 'Alpha.md'), `read ${badId}`).toBeNull()
      expect(
        () =>
          store.writeArtifact({
            sessionId: badId,
            title: 'Test',
            ext: 'md',
            content: 'hello'
          }),
        `write ${badId}`
      ).toThrow(/invalid session id/i)
    }
  })

  it('ART-05 copySessionArtifacts 与 deleteSessionArtifacts 默认复制、copyDir 委托与异常容错', () => {
    const fs = createMemoryRegistryFs({
      '/artifacts/src/.gitkeep': 'hidden',
      '/artifacts/src/diagram.svg': '<svg aria-label="Arch"></svg>',
      '/artifacts/src/notes.md': '# Notes'
    })
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })

    // 默认逐文件复制跳过隐藏文件
    store.copySessionArtifacts('src', 'dst')
    expect(fs.listFiles('/artifacts/dst')).toEqual(['diagram.svg', 'notes.md'])
    expect(fs.readText('/artifacts/dst/diagram.svg')).toBe('<svg aria-label="Arch"></svg>')

    // 不安全 id 或不存在源目录安全 no-op
    store.copySessionArtifacts('../src', 'dst2')
    store.copySessionArtifacts('src', '../dst2')
    store.copySessionArtifacts('no-such-src', 'dst2')
    expect(fs.exists('/artifacts/dst2')).toBe(false)

    // 注入 copyDir 时委托整目录复制
    const copyDir = vi.fn()
    const delegated = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`,
      copyDir
    })
    delegated.copySessionArtifacts('src', 'dst3')
    expect(copyDir).toHaveBeenCalledWith('/artifacts/src', '/artifacts/dst3')

    // deleteSessionArtifacts 清空存在目录；不存在目录与不安全 id 无异常
    store.deleteSessionArtifacts('dst')
    expect(fs.exists('/artifacts/dst')).toBe(false)
    expect(() => store.deleteSessionArtifacts('nonexistent')).not.toThrow()
    expect(() => store.deleteSessionArtifacts('../src')).not.toThrow()

    // fs.rmDir 抛错容错不外泄
    const throwingFs: RegistryFsPort = {
      ...fs,
      rmDir: () => {
        throw new Error('EPERM')
      }
    }
    const tolerantStore = new ArtifactStoreCore({
      fs: throwingFs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })
    expect(() => tolerantStore.deleteSessionArtifacts('src')).not.toThrow()
  })

  it('ART-06 listAdoptableFigures 仅提取 assistant 消息中已闭合的非空 svg/interactive 围栏', () => {
    const messages: ChatMessage[] = [
      makeMsg('user', '```svg\n<svg aria-label="User SVG"></svg>\n```', 'm1'),
      makeMsg(
        'assistant',
        [
          'Here is a diagram:',
          '  ```svg',
          '<svg aria-label="Flow Chart"><rect/></svg>',
          '  ```',
          '',
          'Empty fence ignored:',
          '```svg',
          '   ',
          '```',
          '',
          'Other languages ignored:',
          '```html',
          '<title>Ignored HTML</title>',
          '```',
          '```js',
          'console.log(1)',
          '```'
        ].join('\n'),
        'm2'
      ),
      makeMsg(
        'assistant',
        [
          'Interactive with CRLF:',
          '```interactive\r\n<title>Latency Simulator</title>\r\n<div id="app"></div>\r\n```',
          '',
          'Unclosed fence ignored:',
          '```svg',
          '<svg aria-label="Unclosed"></svg>'
        ].join('\r\n'),
        'm3'
      )
    ]

    const figures = listAdoptableFigures(messages)
    expect(figures).toHaveLength(2)
    expect(figures[0]).toEqual({
      index: 1,
      kind: 'svg',
      title: 'Flow Chart',
      source: '<svg aria-label="Flow Chart"><rect/></svg>'
    })
    expect(figures[1]).toEqual({
      index: 2,
      kind: 'interactive',
      title: 'Latency Simulator',
      source: '<title>Latency Simulator</title>\r\n<div id="app"></div>'
    })
  })

  it('ART-07 adoptFigure 选择策略（缺省最近 / 序号 / 标题倒序子串）、interactive 注入 CSP 与重复认领幂等', () => {
    const fs = createMemoryRegistryFs()
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })

    // (6) 无可认领图返回 null
    expect(adoptFigure(store, { sessionId: 's1', messages: [] })).toBeNull()

    const messages: ChatMessage[] = [
      makeMsg(
        'assistant',
        [
          '```svg',
          '<svg aria-label="System Overview v1"><rect/></svg>',
          '```',
          '```svg',
          '<svg aria-label="System Overview v2"><circle/></svg>',
          '```',
          '```interactive',
          '<title>Budget Calc</title><button>Go</button>',
          '```'
        ].join('\n')
      )
    ]

    // (1) 无 ref 选最近一张 + (4) interactive 落盘为 .html 并注入 CSP
    const latest = adoptFigure(store, { sessionId: 's1', messages })
    expect(latest).not.toBeNull()
    expect(latest!.existing).toBe(false)
    expect(latest!.artifact.name).toBe('budget-calc.html')
    expect(fs.readText(latest!.artifact.path)).toContain(SANDBOX_CSP)

    // (5) 重复认领幂等返回 existing: true，不覆盖既有修改
    fs.writeText(latest!.artifact.path, '<title>Budget Calc</title><p>Edited</p>')
    const again = adoptFigure(store, { sessionId: 's1', messages, ref: '3' })
    expect(again).not.toBeNull()
    expect(again!.existing).toBe(true)
    expect(again!.artifact.name).toBe('budget-calc.html')
    expect(fs.readText(again!.artifact.path)).toBe('<title>Budget Calc</title><p>Edited</p>')

    // (2) 数字 ref 按 1-based 选中，越界返回 null
    const first = adoptFigure(store, { sessionId: 's1', messages, ref: '1' })
    expect(first?.existing).toBe(false)
    expect(first?.artifact.name).toBe('system-overview-v1.svg')
    expect(adoptFigure(store, { sessionId: 's1', messages, ref: '99' })).toBeNull()

    // (3) 标题子串（大小写不敏感）从后往前匹配最近一张
    const matched = adoptFigure(store, { sessionId: 's1', messages, ref: 'OVERVIEW' })
    expect(matched?.existing).toBe(false)
    expect(matched?.artifact.name).toBe('system-overview-v2.svg')
  })

  it('ART-08 SharedArtifactTool 权限门控、list 过滤已认领、create/adopt 回调与错误提示全覆盖', async () => {
    const fs = createMemoryRegistryFs()
    const store = new ArtifactStoreCore({
      fs,
      getSessionDir: (sid) => `/artifacts/${sid}`
    })
    const messages: ChatMessage[] = [
      makeMsg(
        'assistant',
        [
          '```svg',
          '<svg aria-label="Alpha Diagram"><rect/></svg>',
          '```',
          '```svg',
          '<svg aria-label="Beta Diagram"><circle/></svg>',
          '```'
        ].join('\n')
      )
    ]

    const enforceResource = vi.fn<SecurityContext['enforceResource']>(async () => undefined)
    const afterWrite = vi.fn(async () => undefined)
    const recordRead = vi.fn()

    const tool = new SharedArtifactTool({
      sessionId: 'sess-1',
      label: 'Artifact',
      store,
      listMessages: async () => messages,
      getSecurity: () => makeSecurity(enforceResource),
      abortError: 'Aborted',
      afterWrite,
      recordRead
    })

    // (1) list 不触发写权限检查
    const list1 = await invokeTool(tool, { action: 'list' })
    expect(enforceResource).not.toHaveBeenCalled()
    expect(resultText(list1.result)).toContain('Artifacts: none yet.')
    expect(resultText(list1.result)).toContain('[1] Alpha Diagram')
    expect(resultText(list1.result)).toContain('[2] Beta Diagram')

    // (3) create 缺参 / 非法扩展名返回提示文本；成功调 afterWrite + recordRead
    const missingTitle = await invokeTool(tool, { action: 'create', ext: 'md', content: 'x' })
    expect(resultText(missingTitle.result)).toContain('needs a `title`')
    expect(enforceResource).toHaveBeenCalledTimes(1)
    expect(enforceResource).toHaveBeenLastCalledWith(
      'write',
      expect.objectContaining({ kind: 'artifact', target: 'sess-1' }),
      expect.objectContaining({ toolName: 'artifact' })
    )

    const missingExt = await invokeTool(tool, { action: 'create', title: 'Doc', content: 'x' })
    expect(resultText(missingExt.result)).toContain('needs an `ext`')

    const missingContent = await invokeTool(tool, { action: 'create', title: 'Doc', ext: 'md' })
    expect(resultText(missingContent.result)).toContain('needs `content`')

    const badExt = await invokeTool(tool, {
      action: 'create',
      title: 'Doc',
      ext: 'exe',
      content: 'x'
    })
    expect(resultText(badExt.result)).toContain('Unsupported artifact type')
    expect(afterWrite).not.toHaveBeenCalled()

    const created = await invokeTool(tool, {
      action: 'create',
      title: 'Spec Draft',
      ext: 'md',
      content: '# Spec Draft'
    })
    expect(resultText(created.result)).toContain('Created spec-draft.md.')
    expect(created.result.details).toEqual({
      type: 'artifact',
      action: 'create',
      name: 'spec-draft.md'
    })
    expect(afterWrite).toHaveBeenCalledTimes(1)
    expect(recordRead).toHaveBeenCalledWith('sess-1', artifactResourceUri('spec-draft.md'))

    // (4) adopt 首次调 afterWrite + recordRead，重复认领不调 afterWrite 仍调 recordRead
    const adopted1 = await invokeTool(tool, { action: 'adopt', ref: '1' })
    expect(resultText(adopted1.result)).toContain('Adopted "Alpha Diagram" as alpha-diagram.svg.')
    expect(afterWrite).toHaveBeenCalledTimes(2)
    expect(recordRead).toHaveBeenLastCalledWith('sess-1', artifactResourceUri('alpha-diagram.svg'))

    const adopted2 = await invokeTool(tool, { action: 'adopt', ref: '1' })
    expect(resultText(adopted2.result)).toContain('already adopted as alpha-diagram.svg')
    expect(afterWrite).toHaveBeenCalledTimes(2)
    expect(recordRead).toHaveBeenCalledTimes(3)

    // list 排除已认领的 Alpha Diagram，仍显示 Beta Diagram 与已拥有产物
    const list2 = await invokeTool(tool, { action: 'list' })
    const list2Text = resultText(list2.result)
    expect(list2Text).toContain('alpha-diagram.svg')
    expect(list2Text).toContain('spec-draft.md')
    expect(list2Text).not.toContain('[1] Alpha Diagram')
    expect(list2Text).toContain('[2] Beta Diagram')

    // adopt 无匹配返回可用清单提示
    const noMatch = await invokeTool(tool, { action: 'adopt', ref: 'nonexistent' })
    expect(resultText(noMatch.result)).toContain('No figure matched "nonexistent"')
    expect(resultText(noMatch.result)).toContain('[2] Beta Diagram')

    // (5) 未知 action 返回提示文本
    const unknown = await invokeTool(tool, { action: 'rename' })
    expect(resultText(unknown.result)).toContain('Unknown action "rename"')

    // (2) 权限拒绝时 fail-closed 不落盘
    enforceResource.mockRejectedValueOnce(new Error('Permission denied by policy'))
    const denied = await invokeTool(tool, {
      action: 'create',
      title: 'Blocked',
      ext: 'md',
      content: 'secret'
    })
    expect(denied.result.isError).toBe(true)
    expect(resultText(denied.result)).toContain('Permission denied by policy')
    expect(store.findArtifact('sess-1', 'blocked.md')).toBeNull()
  })
})
