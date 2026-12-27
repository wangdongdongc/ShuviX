/**
 * 精简版 Codemode 扩展与 MCP 命名空间渲染单元测试（CC-01..CC-09）：
 *
 *   - CC-01：仅含顶层可见内置工具 → 仅渲染简短引导，不展开工具声明与其余区块
 *   - CC-02：未归属 namespace 的 codemode-only 工具 → 渲染 Additional codemode-only tools
 *   - CC-03：挂有 Extension.namespace 的 MCP 扩展 → 渲染 MCP tool namespaces，不重复列入 codemode-only
 *   - CC-04：多命名空间稳定排序与重复去重（保留先声明的描述）
 *   - CC-05：三类要素混合渲染顺序与 `\n\n` 分隔
 *   - CC-06：空态与 `pi.codemode.*` / `deferred: true` 忽略规则边界
 *   - CC-07：`namespace.description` 首尾空白修剪与空描述无多余换行
 *   - CC-08：`mcpServerExtension` 描述透传与缺省回退
 *   - CC-09：`createCompactCodemodeExtension` 包装契约
 */
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration
} from '@earendil-works/pi-durable'
import {
  createCodemodeExtension,
  type CodemodeToolOptions
} from '@earendil-works/pi-durable/codemode'
import { obj, str } from '@earendil-works/pi-schema'
import { describe, expect, it } from 'vitest'
import {
  CODEMODE_BUILTIN_MCP_SERVERS,
  createCodemodeHostConfig,
  createCompactCodemodeExtension,
  describeCodemodeTool,
  mcpNamespaceDescription,
  renderCompactCodemodeSection,
  resolveCodemodeMcpCallers
} from '../codemodeExtension'
import type { CodemodeHostConfig } from '../seams'
import { mcpServerExtension, mcpServerExtensionName } from '../lock'

function makeTool(
  name: string,
  opts?: {
    description?: string
    callers?: ToolRegistration['callers']
    deferred?: true
  }
): ToolRegistration {
  return defineTool({
    name,
    description: opts?.description ?? `Tool ${name} description`,
    parameters: obj({ input: str({ description: 'Input parameter' }) }),
    ...(opts?.callers === undefined ? {} : { callers: opts.callers }),
    ...(opts?.deferred === undefined ? {} : { deferred: opts.deferred }),
    execute: async () => ({ output: [{ type: 'text', text: `${name}:ok` }] })
  })
}

function makeNamespacedExt(
  name: string,
  nsName: string,
  nsDescription: string,
  tools: readonly ToolRegistration[] = []
): Extension {
  return defineExtension({
    name,
    namespace: { name: nsName, description: nsDescription },
    tools
  })
}

describe('renderCompactCodemodeSection（CC-01..CC-07）', () => {
  it('CC-01 仅含顶层可见内置工具时只渲染简短引导，不展开工具声明也不输出隐藏工具或命名空间区块', () => {
    const readTool = makeTool('read', { description: 'Read a file from disk' })
    const editTool = makeTool('edit', {
      callers: ['model', 'tools'],
      description: 'Edit a file in place'
    })

    const rendered = renderCompactCodemodeSection([readTool, editTool], [])
    expect(rendered).toBeDefined()
    expect(rendered).toContain('await tools.<name>(args)')
    expect(rendered).toContain('describeTool(name)')

    expect(rendered).not.toContain('read')
    expect(rendered).not.toContain('edit')
    expect(rendered).not.toContain('Read a file from disk')
    expect(rendered).not.toContain('Edit a file in place')
    expect(rendered).not.toContain('Input parameter')
    expect(rendered).not.toContain('###')
    expect(rendered).not.toContain('Additional codemode-only tools')
    expect(rendered).not.toContain('MCP tool namespaces')
  })

  it('CC-02 未归属 namespace 的 codemode-only 工具输出 Additional codemode-only tools 列表，不混入顶层可见工具且不展开签名', () => {
    const readTool = makeTool('read', { description: 'Read a file' })
    const secretTool = makeTool('secret_tool', {
      callers: ['tools'],
      description: 'Secret internal helper'
    })
    const batchTool = makeTool('batch_runner', {
      callers: ['tools'],
      description: 'Batch runner helper'
    })
    const plainExt = defineExtension({
      name: 'shuvix.agent.1',
      tools: [secretTool, batchTool]
    })

    const rendered = renderCompactCodemodeSection([readTool, secretTool, batchTool], [plainExt])
    expect(rendered).toBeDefined()
    expect(rendered).toContain('Additional codemode-only tools')
    expect(rendered).toContain('describeTool(name)')
    expect(rendered).toContain('`secret_tool`')
    expect(rendered).toContain('`batch_runner`')

    expect(rendered).not.toContain('`read`')
    expect(rendered).not.toContain('Secret internal helper')
    expect(rendered).not.toContain('Input parameter')
    expect(rendered).not.toContain('MCP tool namespaces')
  })

  it('CC-03 挂有 Extension.namespace 的 MCP 扩展输出 MCP tool namespaces 概览，不展开工具签名，且下属 callers: ["tools"] 不重复列入 codemode-only', () => {
    const sshExec = makeTool('mcp__ssh__exec', {
      callers: ['tools'],
      description: 'Run remote command over SSH'
    })
    const sshList = makeTool('mcp__ssh__list_hosts', {
      description: 'List configured SSH hosts'
    })
    const sshExt = makeNamespacedExt('shuvix.mcp.1.ssh', 'ssh', 'SSH access to remote hosts.', [
      sshExec,
      sshList
    ])

    const rendered = renderCompactCodemodeSection([sshExec, sshList], [sshExt])
    expect(rendered).toBeDefined()
    expect(rendered).toContain('MCP tool namespaces')
    expect(rendered).toContain('describeNamespace(name)')
    expect(rendered).toContain('describeTool(name)')
    expect(rendered).toContain('searchTools(query, { namespace })')
    expect(rendered).toContain('## ssh\nSSH access to remote hosts.')

    expect(rendered).not.toContain('mcp__ssh__exec')
    expect(rendered).not.toContain('mcp__ssh__list_hosts')
    expect(rendered).not.toContain('Run remote command over SSH')
    expect(rendered).not.toContain('Input parameter')
    expect(rendered).not.toContain('Additional codemode-only tools')
  })

  it('CC-04 多命名空间按码点稳定排序并对同名 namespace 去重（保留先声明的描述）', () => {
    const extensions: Extension[] = [
      makeNamespacedExt('ext.ssh', 'ssh', 'SSH desc'),
      makeNamespacedExt('ext.browser.1', 'browser', 'First browser desc'),
      makeNamespacedExt('ext.alpha', 'alpha', 'Alpha desc'),
      makeNamespacedExt('ext.browser.2', 'browser', 'Second browser desc')
    ]

    const rendered = renderCompactCodemodeSection([], extensions)
    expect(rendered).toBeDefined()

    const idxAlpha = rendered!.indexOf('## alpha\nAlpha desc')
    const idxBrowser = rendered!.indexOf('## browser\nFirst browser desc')
    const idxSsh = rendered!.indexOf('## ssh\nSSH desc')
    expect(idxAlpha).toBeGreaterThan(-1)
    expect(idxBrowser).toBeGreaterThan(idxAlpha)
    expect(idxSsh).toBeGreaterThan(idxBrowser)

    expect(rendered!.match(/## browser/g)).toHaveLength(1)
    expect(rendered).not.toContain('Second browser desc')
  })

  it('CC-05 顶层可见工具、未归属 codemode-only 工具与多命名空间混合渲染：顺序正确、段落以 \\n\\n 分隔且互不串扰', () => {
    const visibleTool = makeTool('read')
    const hiddenTool = makeTool('secret_tool', { callers: ['tools'] })
    const browserTool = makeTool('mcp__browser__open', { callers: ['tools'] })
    const sshTool = makeTool('mcp__ssh__exec', { callers: ['tools'] })

    const extensions: Extension[] = [
      defineExtension({ name: 'shuvix.agent.1', tools: [hiddenTool] }),
      makeNamespacedExt('shuvix.mcp.1.ssh', 'ssh', 'SSH remote execution.', [sshTool]),
      makeNamespacedExt('shuvix.mcp.1.browser', 'browser', 'Browser automation.', [browserTool])
    ]

    const rendered = renderCompactCodemodeSection(
      [visibleTool, hiddenTool, browserTool, sshTool],
      extensions
    )
    expect(rendered).toBeDefined()

    const blocks = rendered!.split('\n\n')
    expect(blocks).toHaveLength(5)
    expect(blocks[0]).toContain('await tools.<name>(args)')
    expect(blocks[1]).toContain('Additional codemode-only tools')
    expect(blocks[1]).toContain('`secret_tool`')
    expect(blocks[1]).not.toContain('`read`')
    expect(blocks[1]).not.toContain('mcp__browser__open')
    expect(blocks[1]).not.toContain('mcp__ssh__exec')
    expect(blocks[2]).toContain('MCP tool namespaces')
    expect(blocks[3]).toBe('## browser\nBrowser automation.')
    expect(blocks[4]).toBe('## ssh\nSSH remote execution.')
  })

  it('CC-06 空态与忽略规则：空输入或全被过滤且无命名空间返回 undefined；内部/deferred 工具被剔除；仅有命名空间时仍正常渲染', () => {
    // ① 完全空态
    expect(renderCompactCodemodeSection([], [])).toBeUndefined()

    // ② 仅含 pi.codemode.* 内部工具与 deferred: true 工具，无命名空间 → undefined
    const internalTool = makeTool('pi.codemode.exec', { callers: ['tools'] })
    const deferredHidden = makeTool('lazy_hidden', { callers: ['tools'], deferred: true })
    const deferredVisible = makeTool('lazy_visible', { deferred: true })
    expect(
      renderCompactCodemodeSection([internalTool, deferredHidden, deferredVisible], [])
    ).toBeUndefined()

    // ③ 混合场景中剔除 pi.codemode.* 与 deferred: true，不出现在 codemode-only 列表
    const realHidden = makeTool('secret_tool', { callers: ['tools'] })
    const visible = makeTool('read')
    const mixed = renderCompactCodemodeSection(
      [internalTool, deferredHidden, deferredVisible, realHidden, visible],
      []
    )
    expect(mixed).toBeDefined()
    expect(mixed).toContain('`secret_tool`')
    expect(mixed).not.toContain('pi.codemode.exec')
    expect(mixed).not.toContain('lazy_hidden')
    expect(mixed).not.toContain('lazy_visible')

    // ④ callableTools 为空或全被过滤，但存在带 namespace 的扩展 → 仍正常渲染并输出该命名空间
    const nsExt = makeNamespacedExt('shuvix.mcp.1.db', 'database', 'SQL database tools.')
    const onlyNsEmpty = renderCompactCodemodeSection([], [nsExt])
    expect(onlyNsEmpty).toBeDefined()
    expect(onlyNsEmpty).toContain('MCP tool namespaces')
    expect(onlyNsEmpty).toContain('## database\nSQL database tools.')

    const onlyNsFiltered = renderCompactCodemodeSection([internalTool, deferredHidden], [nsExt])
    expect(onlyNsFiltered).toBe(onlyNsEmpty)
  })

  it('CC-07 namespace.description 首尾空白修剪，空串/纯空白描述仅输出 ## <name> 且无多余换行', () => {
    const extensions: Extension[] = [
      makeNamespacedExt('ext.db', 'database', '  Query SQL.  \n'),
      makeNamespacedExt('ext.empty', 'empty_ns', ''),
      makeNamespacedExt('ext.blank', 'blank_ns', '   \n\t  ')
    ]

    const rendered = renderCompactCodemodeSection([], extensions)
    expect(rendered).toBeDefined()

    const blocks = rendered!.split('\n\n')
    expect(blocks.slice(2)).toEqual(['## blank_ns', '## database\nQuery SQL.', '## empty_ns'])
    expect(rendered).not.toContain('## blank_ns\n\n\n')
    expect(rendered!.endsWith('## empty_ns')).toBe(true)
  })
})

describe('mcpServerExtension（CC-08）', () => {
  it('CC-08 透传并修剪自定义描述，缺失或空串/纯空白时回退为默认文案', () => {
    const cid = 7 as ConversationId
    const tool = makeTool('mcp__srv__ping')

    // ① 自定义描述（含首尾空白）
    const custom = mcpServerExtension(cid, 'srv', [tool], '  Custom desc  ')
    expect(custom.name).toBe(mcpServerExtensionName(cid, 'srv'))
    expect(custom.namespace).toEqual({ name: 'srv', description: 'Custom desc' })
    expect(custom.tools).toEqual([tool])

    // ② undefined / '' / '   ' 均回退为默认文案
    const fallback = 'Tools provided by the "srv" MCP server.'
    for (const desc of [undefined, '', '   ', '\n\t ']) {
      const ext = mcpServerExtension(cid, 'srv', [tool], desc)
      expect(ext.namespace, `desc=${JSON.stringify(desc)}`).toEqual({
        name: 'srv',
        description: fallback
      })
    }
  })
})

describe('createCompactCodemodeExtension（CC-09）', () => {
  it('CC-09 保留 base 的 name 与 tools，sections 仅含单个 key 为 codemode 的段落并委托给 renderCompactCodemodeSection', () => {
    const opts: CodemodeToolOptions = {
      sandbox: {
        execute: async () => ({ value: null })
      } as unknown as CodemodeToolOptions['sandbox']
    }
    const base = createCodemodeExtension(opts)
    const compact = createCompactCodemodeExtension(opts)

    expect(compact.name).toBe(base.name)
    expect(compact.tools?.map((t) => t.name)).toEqual(base.tools?.map((t) => t.name))
    expect(compact.sections).toHaveLength(1)
    expect(compact.sections![0]!.key).toBe('codemode')

    const visibleTool = makeTool('read')
    const hiddenTool = makeTool('secret_tool', { callers: ['tools'] })
    const nsExt = makeNamespacedExt('shuvix.mcp.1.ssh', 'ssh', 'SSH tools.', [
      makeTool('mcp__ssh__exec', { callers: ['tools'] })
    ])
    const callable = [visibleTool, hiddenTool]
    const extensions = [nsExt]

    const sectionOutput = compact.sections![0]!.render(
      { agent: { callable, extensions } } as never,
      {} as never
    )
    expect(sectionOutput).toBe(renderCompactCodemodeSection(callable, extensions))
  })
})

describe('createCodemodeHostConfig（CM-03）', () => {
  it('CM-03 默认 models 为 false、可选字段未传时不附带、传值时透传、sandbox 引用透传', () => {
    const fakeSandbox = {
      execute: async () => ({ ok: true })
    } as unknown as CodemodeHostConfig['sandbox']

    const defaultsCfg = createCodemodeHostConfig({
      sandbox: fakeSandbox
    })

    expect(defaultsCfg.sandbox).toBe(fakeSandbox)
    expect(defaultsCfg.models).toBe(false)
    expect('inlineBudget' in defaultsCfg).toBe(false)
    expect('defaultMcpServers' in defaultsCfg).toBe(false)

    // 显式传值时原样透传
    const servers = ['ssh', 'browser'] as const
    const explicitCfg = createCodemodeHostConfig({
      sandbox: fakeSandbox,
      models: true,
      inlineBudget: 2048,
      defaultMcpServers: servers
    })
    expect(explicitCfg.sandbox).toBe(fakeSandbox)
    expect(explicitCfg.models).toBe(true)
    expect(explicitCfg.inlineBudget).toBe(2048)
    expect(explicitCfg.defaultMcpServers).toBe(servers)
  })
})

describe('describeCodemodeTool（CM-04）', () => {
  it('CM-04 不触碰 sandbox 即返回只读 { description, parameters } 元数据且重复调用一致', () => {
    const first = describeCodemodeTool()
    const second = describeCodemodeTool()

    expect(typeof first.description).toBe('string')
    expect(first.description.trim().length).toBeGreaterThan(0)
    expect(first.parameters).toMatchObject({
      type: 'object',
      properties: {
        code: expect.any(Object)
      }
    })
    expect(second).toBe(first)
    expect(second).toEqual(first)
  })
})

describe('web_search 内置 MCP 与 Codemode callers 决议（WS-CM-01 / WS-CM-02）', () => {
  it('WS-CM-01 CODEMODE_BUILTIN_MCP_SERVERS 包含 web_search 且提供命名空间描述', () => {
    expect(CODEMODE_BUILTIN_MCP_SERVERS).toContain('web_search')
    const desc = mcpNamespaceDescription('web_search')
    expect(typeof desc).toBe('string')
    expect(desc!.trim().length).toBeGreaterThan(0)
    expect(desc).toMatch(/web search/i)
  })

  it('WS-CM-02 resolveCodemodeMcpCallers("web_search") 仅在 codemodeActive: true 时返回 ["tools"]', () => {
    expect(resolveCodemodeMcpCallers('web_search', { codemodeActive: true })).toEqual(['tools'])
    expect(resolveCodemodeMcpCallers('web_search', { codemodeActive: false })).toBeUndefined()
    expect(resolveCodemodeMcpCallers('web_search', {})).toBeUndefined()
    expect(resolveCodemodeMcpCallers('web_search')).toBeUndefined()
  })
})
