/**
 * 固定内置能力服务器名字判定单测（BM-03）：
 *   - `isFixedBuiltinMcpServer` 识别 ssh / browser / database / chrome，不误命中第三方或小组件
 *   - `isCodemodeBuiltinMcpServer` 识别 ssh / browser / database，排除 tab 专用的 chrome
 *   - `isFixedBuiltinMcpToolEntry` 精确识别 `mcp:<name>` 与 `-mcp:<name>`，拒绝裸名、前缀碰撞、双减号与大小写变形
 */
import { describe, expect, it } from 'vitest'
import { mcpNamespaceDescription } from '@shuvix/agent-runtime'
import {
  CODEMODE_BUILTIN_MCP_SERVERS,
  FIXED_BUILTIN_MCP_SERVERS,
  isCodemodeBuiltinMcpServer,
  isFixedBuiltinMcpServer,
  isFixedBuiltinMcpToolEntry
} from '../names'

describe('builtinMcp/names (BM-03)', () => {
  it('isFixedBuiltinMcpServer 仅命中 5 台固定内置能力服务器', () => {
    for (const name of FIXED_BUILTIN_MCP_SERVERS) {
      expect(isFixedBuiltinMcpServer(name), name).toBe(true)
    }
    expect([...FIXED_BUILTIN_MCP_SERVERS].sort()).toEqual([
      'browser',
      'chrome',
      'database',
      'ssh',
      'web_search'
    ])

    for (const other of [
      '',
      'github',
      'widget-browser',
      'widget-expense',
      'browser-extra',
      'Browser',
      'SSH',
      'mcp:browser'
    ]) {
      expect(isFixedBuiltinMcpServer(other), other).toBe(false)
    }
  })

  it('isCodemodeBuiltinMcpServer 命中 browser/ssh/database/web_search 并排除 chrome', () => {
    expect(isCodemodeBuiltinMcpServer('browser')).toBe(true)
    expect(isCodemodeBuiltinMcpServer('ssh')).toBe(true)
    expect(isCodemodeBuiltinMcpServer('database')).toBe(true)
    expect(isCodemodeBuiltinMcpServer('web_search')).toBe(true)

    expect(isCodemodeBuiltinMcpServer('chrome')).toBe(false)
    expect(isCodemodeBuiltinMcpServer('github')).toBe(false)
    expect(isCodemodeBuiltinMcpServer('widget-browser')).toBe(false)
    expect(isCodemodeBuiltinMcpServer('Browser')).toBe(false)
  })

  it('isFixedBuiltinMcpToolEntry 命中 mcp:<name> 与 -mcp:<name>，不误命中裸名/碰撞名/双减号/大小写变形', () => {
    for (const name of FIXED_BUILTIN_MCP_SERVERS) {
      expect(isFixedBuiltinMcpToolEntry(`mcp:${name}`), `mcp:${name}`).toBe(true)
      expect(isFixedBuiltinMcpToolEntry(`-mcp:${name}`), `-mcp:${name}`).toBe(true)
    }

    for (const nonMatch of [
      'browser',
      'ssh',
      'database',
      'chrome',
      'mcp:widget-browser',
      '-mcp:widget-browser',
      'mcp:browser-extra',
      '-mcp:browser-extra',
      '--mcp:browser',
      'mcp:Browser',
      '-mcp:Browser',
      'mcp:SSH',
      'mcp:github',
      '-mcp:github',
      'skill:browser',
      'mcp:',
      '-mcp:',
      ''
    ]) {
      expect(isFixedBuiltinMcpToolEntry(nonMatch), nonMatch).toBe(false)
    }
  })

  it('WS-CM-01 web_search 列入 FIXED_BUILTIN_MCP_SERVERS 与 CODEMODE_BUILTIN_MCP_SERVERS，工具条目判定与命名空间描述准确', () => {
    expect(FIXED_BUILTIN_MCP_SERVERS).toContain('web_search')
    expect(CODEMODE_BUILTIN_MCP_SERVERS).toContain('web_search')
    expect([...CODEMODE_BUILTIN_MCP_SERVERS].sort()).toEqual([
      'browser',
      'database',
      'ssh',
      'web_search'
    ])
    expect(isFixedBuiltinMcpToolEntry('mcp:web_search')).toBe(true)
    expect(isFixedBuiltinMcpToolEntry('-mcp:web_search')).toBe(true)
    expect(isFixedBuiltinMcpToolEntry('web_search')).toBe(false)
    expect(isFixedBuiltinMcpToolEntry('mcp:web_search-custom')).toBe(false)
    expect(isFixedBuiltinMcpToolEntry('mcp:Web_Search')).toBe(false)

    const desc = mcpNamespaceDescription('web_search')
    expect(typeof desc).toBe('string')
    expect(desc!.trim().length).toBeGreaterThan(0)
  })
})
