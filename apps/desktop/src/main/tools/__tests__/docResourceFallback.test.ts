import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseResourceUri, type ParsedResourceUri } from '@shuvix/chat-protocol/resourceUri'
import {
  executeTool,
  failureText,
  resultText
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

const SID = 's-doc-fallback'

const state = vi.hoisted(() => ({
  doc: 'shuvix://agent/my-agent' as string | null,
  kind: null as string | null,
  readonly: false,
  body: 'findme paragraph\n',
  writeContent: '',
  writeNote: 'RESOURCE-WRITE-NOTE' as string | null,
  enforceResource: vi.fn(async () => {}),
  enforcePath: vi.fn(async () => {}),
  readBytes: vi.fn(),
  gatewayWrite: vi.fn(),
  describe: vi.fn(),
  nodeReadFile: vi.fn(async () => {
    throw new Error('nodeFileSystemPort.readFile must not be used for URI documents')
  }),
  recordRead: vi.fn(),
  recordReadVersion: vi.fn(),
  policyBotAccessNoteFor: vi.fn(() => null)
}))

vi.mock('../../services/toolContext', () => ({
  resolveSessionDocument: () => state.doc,
  sessionDocumentKind: () => state.kind,
  TOOL_ABORTED: 'Aborted',
  getDesktopSecurityContext: () => ({
    enforceResource: state.enforceResource,
    enforcePath: state.enforcePath
  })
}))
vi.mock('../../services/resourceWiring', () => ({
  getDesktopResourceGateway: () => ({
    parse: (raw: string) => parseResourceUri(raw),
    describe: state.describe,
    readBytes: state.readBytes,
    write: state.gatewayWrite
  })
}))
vi.mock('../../services/toolRegistry', () => ({ registerBuiltinTool: () => {} }))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} })
}))
vi.mock('../fileToolDeps', () => ({
  bundleRelOf: () => null,
  makeDesktopFileToolDeps: vi.fn()
}))
vi.mock('../../services/toolAgent', () => ({
  agentActorOf: () => 'actor',
  withCallAgent: (c: unknown) => c
}))
vi.mock('../../utils/toolUtils/nodeFileSystemPort', () => ({
  nodeFileSystemPort: { readFile: state.nodeReadFile }
}))
vi.mock('../../utils/toolUtils/fileTime', () => ({
  recordRead: state.recordRead,
  recordReadVersion: state.recordReadVersion
}))
vi.mock('../../services/botAccessHint', () => ({
  policyBotAccessNoteFor: state.policyBotAccessNoteFor
}))
vi.mock('../../services/botScheduleHint', () => ({ botFileNoteFor: () => null }))

import { DocEditTool, DocReadTool } from '../doc'
import type { ToolContext } from '../../services/toolContext'

const ctx = { sessionId: SID } as ToolContext
const encoder = new TextEncoder()
let seq = 0
const run = (
  tool: DocReadTool | DocEditTool,
  args: Record<string, unknown>
): ReturnType<typeof executeTool> => executeTool(tool, `drf-${++seq}`, args)

beforeEach(() => {
  state.doc = 'shuvix://agent/my-agent'
  state.kind = null
  state.readonly = false
  state.body = 'findme paragraph\n'
  state.writeContent = ''
  state.writeNote = 'RESOURCE-WRITE-NOTE'

  state.enforceResource.mockClear()
  state.enforcePath.mockClear()
  state.nodeReadFile.mockClear()
  state.recordRead.mockClear()
  state.recordReadVersion.mockClear()
  state.policyBotAccessNoteFor.mockClear()

  state.describe.mockReset().mockImplementation(async (u: ParsedResourceUri) => ({
    kind: u.kind,
    uri: u.uri,
    target: u.target,
    readonly: state.readonly,
    owned: false,
    enabled: true,
    displayLabel: u.uri
  }))
  state.readBytes.mockReset().mockImplementation(async () => encoder.encode(state.body))
  state.gatewayWrite
    .mockReset()
    .mockImplementation(async (_u: ParsedResourceUri, content: string) => {
      state.writeContent = content
      return { version: 'v2', note: state.writeNote }
    })
})

describe('doc_* 对 shuvix:// 会话文档的磁盘回落路由', () => {
  it('DRF-1 doc_read 走 gateway.readBytes，不碰 nodeFileSystemPort 或 enforcePath', async () => {
    for (const doc of [
      'shuvix://agent/my-agent',
      'shuvix://policy/my-policy',
      'shuvix://knowledge/notes/a.md'
    ]) {
      state.doc = doc
      state.body = 'BODY-MARKER text here\n'
      state.enforceResource.mockClear()
      state.readBytes.mockClear()

      const res = await run(new DocReadTool(ctx), {})
      expect(res.isError).not.toBe(true)
      expect(resultText(res)).toContain('BODY-MARKER text here')
      expect(state.readBytes).toHaveBeenCalledTimes(1)
      expect(state.nodeReadFile).not.toHaveBeenCalled()
      expect(state.enforcePath).not.toHaveBeenCalled()
      expect(state.enforceResource).toHaveBeenCalledWith(
        'read',
        expect.objectContaining({ uri: doc }),
        expect.anything()
      )
    }
  })

  it('DRF-2 doc_edit 读→write 门→gateway.write，回执含描述行与 note 且记录版本', async () => {
    for (const doc of [
      'shuvix://agent/my-agent',
      'shuvix://policy/my-policy',
      'shuvix://knowledge/notes/a.md'
    ]) {
      state.doc = doc
      state.kind = null
      state.body = 'findme paragraph\n'
      state.enforceResource.mockClear()
      state.enforcePath.mockClear()
      state.nodeReadFile.mockClear()
      state.recordRead.mockClear()
      state.recordReadVersion.mockClear()
      state.gatewayWrite.mockClear()

      const res = await run(new DocEditTool(ctx), {
        find: 'findme paragraph',
        replace: 'REPLACED-BODY'
      })
      expect(res.isError).not.toBe(true)
      expect(state.gatewayWrite).toHaveBeenCalledTimes(1)
      expect(state.writeContent).toContain('REPLACED-BODY')
      expect(state.writeContent).not.toContain('findme')
      expect(state.enforceResource).toHaveBeenCalledWith(
        'write',
        expect.objectContaining({ uri: doc }),
        expect.anything()
      )
      expect(state.enforcePath).not.toHaveBeenCalled()
      expect(state.nodeReadFile).not.toHaveBeenCalled()
      expect(state.recordReadVersion).toHaveBeenCalledWith(SID, doc, 'v2')
      expect(state.recordRead).toHaveBeenCalledWith(SID, doc)
      const out = resultText(res)
      expect(out).toContain('Replaced at line')
      expect(out).toContain('RESOURCE-WRITE-NOTE')
    }
  })

  it('DRF-2b 不带 .md 的 agent URI 契约判定正常执行且不崩', async () => {
    state.doc = 'shuvix://agent/my-agent'
    state.kind = 'agent'
    state.body = '---\nshuvix: agent v1\n---\n\nfindme paragraph\n'
    state.writeNote = null

    const readRes = await run(new DocReadTool(ctx), {})
    expect(readRes.isError).not.toBe(true)
    const editRes = await run(new DocEditTool(ctx), {
      find: 'findme paragraph',
      replace: 'ok body'
    })
    expect(editRes.isError).not.toBe(true)
    expect(resultText(editRes)).toContain('Replaced at line')
  })

  it('DRF-3 describe 返回 readonly:true 时 doc_edit 拒绝且不调用 gateway.write', async () => {
    state.doc = 'shuvix://agent/my-agent'
    state.readonly = true
    const text = await failureText(
      run(new DocEditTool(ctx), { find: 'findme paragraph', replace: 'no' })
    )
    expect(text).toContain('Cannot modify read-only resource')
    expect(state.gatewayWrite).not.toHaveBeenCalled()
  })

  it('DRF-4 BOM + CRLF 原文件写回时保留 BOM 与 CRLF 行尾', async () => {
    state.doc = 'shuvix://agent/my-agent'
    state.readBytes.mockResolvedValueOnce(encoder.encode('\uFEFFline1\r\nline2\r\n'))

    const res = await run(new DocEditTool(ctx), { find: 'line2', replace: 'CHANGED' })
    expect(res.isError).not.toBe(true)
    expect(state.writeContent.startsWith('\uFEFF')).toBe(true)
    expect(state.writeContent).toContain('\r\n')
    expect(state.writeContent).toBe('\uFEFFline1\r\nCHANGED\r\n')
  })
})
