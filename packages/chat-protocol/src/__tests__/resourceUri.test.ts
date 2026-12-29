import { describe, it, expect } from 'vitest'
import {
  RESOURCE_URI_KINDS,
  parseResourceUri,
  isShuvixUri,
  isResourceUriKind,
  knowledgeResourceUri,
  artifactResourceUri,
  toolResultResourceUri,
  botResourceUri,
  dailyResourceUri,
  trackingResourceUri,
  registryResourceUri,
  matchesResourcePrefix
} from '../resourceUri'
import { isAclKind, resourceAclView } from '../sessionAcl'

describe('resourceUri', () => {
  describe('U-01: 9 种合法 kind 解析正常路径', () => {
    it('knowledge: 库根、深层路径、跨项目 project:<id>', () => {
      expect(parseResourceUri('shuvix://knowledge/project')).toEqual({
        uri: 'shuvix://knowledge/project',
        kind: 'knowledge',
        target: 'project'
      })

      expect(parseResourceUri('shuvix://knowledge/team/docs/guide/intro.md')).toEqual({
        uri: 'shuvix://knowledge/team/docs/guide/intro.md',
        kind: 'knowledge',
        target: 'team',
        relPath: 'docs/guide/intro.md'
      })

      expect(parseResourceUri('shuvix://knowledge/project:proj-123/arch/overview.md')).toEqual({
        uri: 'shuvix://knowledge/project:proj-123/arch/overview.md',
        kind: 'knowledge',
        target: 'project:proj-123',
        relPath: 'arch/overview.md'
      })
    })

    it('artifact: 1 段（当前会话）与 2 段（跨会话）', () => {
      expect(parseResourceUri('shuvix://artifact/diagram.svg')).toEqual({
        uri: 'shuvix://artifact/diagram.svg',
        kind: 'artifact',
        target: 'diagram.svg'
      })

      expect(parseResourceUri('shuvix://artifact/sess-42/report.md')).toEqual({
        uri: 'shuvix://artifact/sess-42/report.md',
        kind: 'artifact',
        target: 'sess-42',
        relPath: 'report.md'
      })
    })

    it('file: UUID 带文件名与不带文件名', () => {
      const uuid = '11111111-2222-3333-4444-555555555555'
      expect(parseResourceUri(`shuvix://file/${uuid}`)).toEqual({
        uri: `shuvix://file/${uuid}`,
        kind: 'file',
        target: uuid
      })

      expect(parseResourceUri(`shuvix://file/${uuid}/notes.pdf`)).toEqual({
        uri: `shuvix://file/${uuid}/notes.pdf`,
        kind: 'file',
        target: uuid,
        relPath: 'notes.pdf'
      })
    })

    it('bot / agent / policy / hook: 普通条目与 builtin:<name>', () => {
      expect(parseResourceUri('shuvix://bot/assistant')).toEqual({
        uri: 'shuvix://bot/assistant',
        kind: 'bot',
        target: 'assistant'
      })
      expect(parseResourceUri('shuvix://agent/builtin:coding')).toEqual({
        uri: 'shuvix://agent/builtin:coding',
        kind: 'agent',
        target: 'builtin:coding'
      })
      expect(parseResourceUri('shuvix://policy/builtin:ask-on-command')).toEqual({
        uri: 'shuvix://policy/builtin:ask-on-command',
        kind: 'policy',
        target: 'builtin:ask-on-command'
      })
      expect(parseResourceUri('shuvix://hook/builtin:auto-title')).toEqual({
        uri: 'shuvix://hook/builtin:auto-title',
        kind: 'hook',
        target: 'builtin:auto-title'
      })
    })

    it('daily / tracking: 带与不带 .md', () => {
      expect(parseResourceUri('shuvix://daily/2026-04-20')).toEqual({
        uri: 'shuvix://daily/2026-04-20.md',
        kind: 'daily',
        target: '2026-04-20.md'
      })
      expect(parseResourceUri('shuvix://daily/2026-04-20.md')).toEqual({
        uri: 'shuvix://daily/2026-04-20.md',
        kind: 'daily',
        target: '2026-04-20.md'
      })
      expect(parseResourceUri('shuvix://tracking/habits')).toEqual({
        uri: 'shuvix://tracking/habits.md',
        kind: 'tracking',
        target: 'habits.md'
      })
      expect(parseResourceUri('shuvix://tracking/habits.md')).toEqual({
        uri: 'shuvix://tracking/habits.md',
        kind: 'tracking',
        target: 'habits.md'
      })
    })

    it('RESOURCE_URI_KINDS 与 isResourceUriKind 覆盖全部 10 种', () => {
      expect(RESOURCE_URI_KINDS).toHaveLength(10)
      for (const kind of RESOURCE_URI_KINDS) {
        expect(isResourceUriKind(kind)).toBe(true)
      }
      expect(isResourceUriKind('unknown')).toBe(false)
    })
  })

  describe('U-02: 列根目录意图与 trailingSlash', () => {
    const rootListable = RESOURCE_URI_KINDS.filter((k) => k !== 'file')

    it('除 file 外的 9 种均接受 shuvix://<kind> 与 shuvix://<kind>/', () => {
      expect(rootListable).toHaveLength(9)
      for (const kind of rootListable) {
        expect(parseResourceUri(`shuvix://${kind}`)).toEqual({
          uri: `shuvix://${kind}`,
          kind,
          target: ''
        })
        expect(parseResourceUri(`shuvix://${kind}/`)).toEqual({
          uri: `shuvix://${kind}`,
          kind,
          target: '',
          trailingSlash: true
        })
      }
    })

    it('shuvix://file 与 shuvix://file/ 返回 null', () => {
      expect(parseResourceUri('shuvix://file')).toBeNull()
      expect(parseResourceUri('shuvix://file/')).toBeNull()
    })

    it('带子路径时保留 trailingSlash', () => {
      expect(parseResourceUri('shuvix://knowledge/project/docs/')).toEqual({
        uri: 'shuvix://knowledge/project/docs',
        kind: 'knowledge',
        target: 'project',
        relPath: 'docs',
        trailingSlash: true
      })
    })
  })

  describe('U-03: 路径穿越与非法字符拒绝', () => {
    const invalidInputs = [
      'shuvix://knowledge/project/.',
      'shuvix://knowledge/project/..',
      'shuvix://knowledge/project/a/../b.md',
      'shuvix://knowledge/project/%2e%2e/secret.md',
      'shuvix://knowledge/project/%2e/a.md',
      'shuvix://knowledge/project/a%2fb.md',
      'shuvix://knowledge/project/a%5cb.md',
      'shuvix://knowledge/project/a\\b.md',
      'shuvix://knowledge/project/a\0b.md',
      'shuvix://knowledge/project/a%00b.md',
      'shuvix://knowledge/project/a.md?a=1',
      'shuvix://knowledge/project/a.md#sec',
      'shuvix://knowledge/project//a.md',
      'shuvix://knowledge/project/%E0%A4%A'
    ]

    it.each(invalidInputs)('拒绝非法输入: %s', (input) => {
      expect(parseResourceUri(input)).toBeNull()
    })
  })

  describe('U-04: 未知种类与非资源协议拒绝', () => {
    it('parseResourceUri 拒绝未知种类与非资源协议', () => {
      expect(parseResourceUri('shuvix://unknown/x')).toBeNull()
      expect(parseResourceUri('shuvix://skill/foo')).toBeNull()
      expect(parseResourceUri('shuvix://session/s1')).toBeNull()
      expect(parseResourceUri('shuvix://project/p1')).toBeNull()
      expect(parseResourceUri('shuvix://')).toBeNull()
      expect(parseResourceUri('http://example.com')).toBeNull()
    })

    it('isShuvixUri 识别任意 shuvix:// 与大小写变体，拒绝普通路径与其它 URL', () => {
      expect(isShuvixUri('shuvix://unknown/x')).toBe(true)
      expect(isShuvixUri('SHUVIX://knowledge/project')).toBe(true)
      expect(isShuvixUri('  ShUvIx://bot/foo')).toBe(true)
      expect(isShuvixUri('/Users/alice/foo.md')).toBe(false)
      expect(isShuvixUri('http://example.com')).toBe(false)
      expect(isShuvixUri('relative/path.md')).toBe(false)
    })
  })

  describe('U-05: Unicode NFC 归一', () => {
    it('NFD 输入与百分号编码 NFD 与 NFC 解析结果深度相等', () => {
      const nfc = 'caf\u00e9.md' // é
      const nfd = 'cafe\u0301.md' // e + combining acute
      expect(nfc).not.toBe(nfd)

      const parsedNfc = parseResourceUri(`shuvix://knowledge/team/${nfc}`)
      const parsedNfd = parseResourceUri(`shuvix://knowledge/team/${nfd}`)
      const parsedEncodedNfd = parseResourceUri(
        `shuvix://knowledge/team/${encodeURIComponent(nfd)}`
      )

      expect(parsedNfc).not.toBeNull()
      expect(parsedNfd).toEqual(parsedNfc)
      expect(parsedEncodedNfd).toEqual(parsedNfc)
    })
  })

  describe('U-06: 单文件注册表 .md 归一与深度限制', () => {
    it('bot / agent / policy / hook 剥离 .md / .MD，拒绝空名 .md 与多段路径', () => {
      for (const kind of ['bot', 'agent', 'policy', 'hook'] as const) {
        expect(parseResourceUri(`shuvix://${kind}/my-item.md`)).toEqual({
          uri: `shuvix://${kind}/my-item`,
          kind,
          target: 'my-item'
        })
        expect(parseResourceUri(`shuvix://${kind}/my-item.MD`)).toEqual({
          uri: `shuvix://${kind}/my-item`,
          kind,
          target: 'my-item'
        })
        expect(parseResourceUri(`shuvix://${kind}/.md`)).toBeNull()
        expect(parseResourceUri(`shuvix://${kind}/sub/item`)).toBeNull()
      }
    })

    it('daily / tracking 补齐 .md 并拒绝多段路径', () => {
      for (const kind of ['daily', 'tracking'] as const) {
        expect(parseResourceUri(`shuvix://${kind}/note`)).toEqual({
          uri: `shuvix://${kind}/note.md`,
          kind,
          target: 'note.md'
        })
        expect(parseResourceUri(`shuvix://${kind}/2026/note.md`)).toBeNull()
      }
    })

    it('artifact 拒绝 ≥ 3 段', () => {
      expect(parseResourceUri('shuvix://artifact/s1/a/b.svg')).toBeNull()
    })
  })

  describe('U-07: 构造器往返一致性', () => {
    it('knowledgeResourceUri（含反斜杠转正斜杠）往返一致', () => {
      const uri1 = knowledgeResourceUri('project', 'a\\b\\c.md')
      expect(uri1).toBe('shuvix://knowledge/project/a/b/c.md')
      expect(parseResourceUri(uri1)).toEqual({
        uri: uri1,
        kind: 'knowledge',
        target: 'project',
        relPath: 'a/b/c.md'
      })

      const uri2 = knowledgeResourceUri('project')
      expect(parseResourceUri(uri2)).toEqual({
        uri: uri2,
        kind: 'knowledge',
        target: 'project'
      })
    })

    it('artifactResourceUri 往返一致', () => {
      const u1 = artifactResourceUri('chart.svg')
      expect(parseResourceUri(u1)).toEqual({
        uri: u1,
        kind: 'artifact',
        target: 'chart.svg'
      })

      const u2 = artifactResourceUri('chart.svg', 'sess-9')
      expect(parseResourceUri(u2)).toEqual({
        uri: u2,
        kind: 'artifact',
        target: 'sess-9',
        relPath: 'chart.svg'
      })
    })

    it('botResourceUri / dailyResourceUri / trackingResourceUri / registryResourceUri 往返一致', () => {
      const botUri = botResourceUri('helper.md')
      expect(parseResourceUri(botUri)).toEqual({
        uri: 'shuvix://bot/helper',
        kind: 'bot',
        target: 'helper'
      })

      const dailyRoot = dailyResourceUri()
      expect(parseResourceUri(dailyRoot)).toEqual({
        uri: 'shuvix://daily',
        kind: 'daily',
        target: ''
      })
      const dailyFile = dailyResourceUri('2026-04-20')
      expect(parseResourceUri(dailyFile)).toEqual({
        uri: 'shuvix://daily/2026-04-20.md',
        kind: 'daily',
        target: '2026-04-20.md'
      })

      const trackingRoot = trackingResourceUri()
      expect(parseResourceUri(trackingRoot)).toEqual({
        uri: 'shuvix://tracking',
        kind: 'tracking',
        target: ''
      })
      const trackingFile = trackingResourceUri('sleep.md')
      expect(parseResourceUri(trackingFile)).toEqual({
        uri: 'shuvix://tracking/sleep.md',
        kind: 'tracking',
        target: 'sleep.md'
      })

      const regUri = registryResourceUri('policy', 'custom-rule.md')
      expect(parseResourceUri(regUri)).toEqual({
        uri: 'shuvix://policy/custom-rule',
        kind: 'policy',
        target: 'custom-rule'
      })
    })
  })

  describe('U-08: 段边界前缀匹配 matchesResourcePrefix', () => {
    it('精确匹配、子路径、尾斜杠、大写协议头返回 true', () => {
      expect(
        matchesResourcePrefix('shuvix://knowledge/project', 'shuvix://knowledge/project')
      ).toBe(true)
      expect(
        matchesResourcePrefix('shuvix://knowledge/project', 'shuvix://knowledge/project/a/b.md')
      ).toBe(true)
      expect(
        matchesResourcePrefix('shuvix://knowledge/project/', 'shuvix://knowledge/project/a.md')
      ).toBe(true)
      expect(
        matchesResourcePrefix('SHUVIX://knowledge/project', 'shuvix://knowledge/project/a.md')
      ).toBe(true)
      expect(
        matchesResourcePrefix('shuvix://knowledge/project', 'SHUVIX://knowledge/project/a.md')
      ).toBe(true)
    })

    it('前缀粘连、空串、非 shuvix:// 返回 false', () => {
      expect(
        matchesResourcePrefix('shuvix://knowledge/project', 'shuvix://knowledge/project2/a.md')
      ).toBe(false)
      expect(matchesResourcePrefix('', 'shuvix://knowledge/project')).toBe(false)
      expect(matchesResourcePrefix('shuvix://knowledge/project', '')).toBe(false)
      expect(matchesResourcePrefix('/knowledge/project', 'shuvix://knowledge/project')).toBe(false)
      expect(matchesResourcePrefix('shuvix://knowledge/project', 'https://knowledge/project')).toBe(
        false
      )
    })
  })

  describe('U-09: ACL resource 视图', () => {
    it('isAclKind 识别 resource', () => {
      expect(isAclKind('resource')).toBe(true)
    })

    it('resourceAclView 写隐含读、去重保序、忽略其他 kind 与空 target', () => {
      const view = resourceAclView([
        { kind: 'path', target: '/tmp/a', access: 'write' },
        { kind: 'resource', target: '', access: 'write' },
        { kind: 'resource', target: 'shuvix://knowledge/team', access: 'read' },
        { kind: 'resource', target: 'shuvix://artifact', access: 'write' },
        { kind: 'resource', target: 'shuvix://knowledge/team', access: 'write' },
        { kind: 'session', target: 's1', access: 'read' },
        { kind: 'resource', target: 'shuvix://daily', access: 'read' },
        { kind: 'resource', target: 'shuvix://artifact', access: 'read' }
      ])

      expect(view).toEqual({
        read: ['shuvix://knowledge/team', 'shuvix://artifact', 'shuvix://daily'],
        write: ['shuvix://artifact', 'shuvix://knowledge/team']
      })
    })
  })

  describe('tool-result 资源 URI 契约', () => {
    it('TR-URI-01: 0/1/2 段正常解析与大小写不敏感协议头/kind', () => {
      expect(parseResourceUri('shuvix://tool-result')).toEqual({
        uri: 'shuvix://tool-result',
        kind: 'tool-result',
        target: ''
      })
      expect(parseResourceUri('shuvix://tool-result/')).toEqual({
        uri: 'shuvix://tool-result',
        kind: 'tool-result',
        target: '',
        trailingSlash: true
      })
      expect(parseResourceUri('shuvix://tool-result/call-1.log')).toEqual({
        uri: 'shuvix://tool-result/call-1.log',
        kind: 'tool-result',
        target: 'call-1.log'
      })
      expect(parseResourceUri('shuvix://tool-result/sess-1/call-1.log')).toEqual({
        uri: 'shuvix://tool-result/sess-1/call-1.log',
        kind: 'tool-result',
        target: 'sess-1',
        relPath: 'call-1.log'
      })
      expect(parseResourceUri('SHUVIX://TOOL-RESULT/sess-1/call-1.log')).toEqual({
        uri: 'shuvix://tool-result/sess-1/call-1.log',
        kind: 'tool-result',
        target: 'sess-1',
        relPath: 'call-1.log'
      })
    })

    it('TR-URI-02: toolResultResourceUri 构造器往返一致（含空格/中文/特殊字符）', () => {
      const root = toolResultResourceUri()
      expect(root).toBe('shuvix://tool-result')
      expect(parseResourceUri(root)).toEqual({
        uri: 'shuvix://tool-result',
        kind: 'tool-result',
        target: ''
      })

      const onlyName = toolResultResourceUri('call-1.log')
      expect(onlyName).toBe('shuvix://tool-result/call-1.log')
      expect(parseResourceUri(onlyName)).toEqual({
        uri: 'shuvix://tool-result/call-1.log',
        kind: 'tool-result',
        target: 'call-1.log'
      })

      const onlySid = toolResultResourceUri(undefined, 'sess-1')
      expect(onlySid).toBe('shuvix://tool-result/sess-1')
      expect(parseResourceUri(onlySid)).toEqual({
        uri: 'shuvix://tool-result/sess-1',
        kind: 'tool-result',
        target: 'sess-1'
      })

      const both = toolResultResourceUri('call-1.log', 'sess-1')
      expect(both).toBe('shuvix://tool-result/sess-1/call-1.log')
      expect(parseResourceUri(both)).toEqual({
        uri: 'shuvix://tool-result/sess-1/call-1.log',
        kind: 'tool-result',
        target: 'sess-1',
        relPath: 'call-1.log'
      })

      const specialName = '日志 hello (1) + [a]!.log'
      const specialSid = 'sess 空间'
      const encoded = toolResultResourceUri(specialName, specialSid)
      expect(encoded).toContain('%20')
      expect(parseResourceUri(encoded)).toEqual({
        uri: encoded,
        kind: 'tool-result',
        target: specialSid,
        relPath: specialName
      })
    })

    it.each([
      'shuvix://tool-result/.',
      'shuvix://tool-result/..',
      'shuvix://tool-result/%2e%2e',
      'shuvix://tool-result/%2e',
      'shuvix://tool-result/a/../b',
      'shuvix://tool-result/s1/..',
      'shuvix://tool-result/a\\b.log',
      'shuvix://tool-result/a%5cb.log',
      'shuvix://tool-result/a%2fb.log',
      'shuvix://tool-result/a\0b.log',
      'shuvix://tool-result/a%00b.log',
      'shuvix://tool-result/a.log?a=1',
      'shuvix://tool-result/a.log#sec',
      'shuvix://tool-result/s1//a.log',
      'shuvix://tool-result/%ZZ.log',
      'shuvix://tool-result/s1/sub/a.log'
    ])('TR-URI-03: 路径穿越与非法语法拒绝: %s', (input) => {
      expect(parseResourceUri(input)).toBeNull()
    })

    it('TR-URI-04: Unicode NFC 归一（解析与构造器）', () => {
      const nfc = 'caf\u00e9.log'
      const nfd = 'cafe\u0301.log'
      expect(nfc).not.toBe(nfd)

      const parsedNfc = parseResourceUri(`shuvix://tool-result/s1/${nfc}`)
      const parsedNfd = parseResourceUri(`shuvix://tool-result/s1/${nfd}`)
      const parsedEncodedNfd = parseResourceUri(
        `shuvix://tool-result/s1/${encodeURIComponent(nfd)}`
      )

      expect(parsedNfc).not.toBeNull()
      expect(parsedNfd).toEqual(parsedNfc)
      expect(parsedEncodedNfd).toEqual(parsedNfc)

      expect(toolResultResourceUri(nfd, 's1')).toBe(toolResultResourceUri(nfc, 's1'))
      expect(toolResultResourceUri(nfd)).toBe(`shuvix://tool-result/${nfc}`)
    })

    it('TR-URI-05: matchesResourcePrefix 段边界匹配', () => {
      expect(
        matchesResourcePrefix('shuvix://tool-result/sess1', 'shuvix://tool-result/sess1')
      ).toBe(true)
      expect(
        matchesResourcePrefix('shuvix://tool-result/sess1', 'shuvix://tool-result/sess1/a.log')
      ).toBe(true)
      expect(
        matchesResourcePrefix('shuvix://tool-result/sess1', 'shuvix://tool-result/sess10/a.log')
      ).toBe(false)
    })
  })
})
