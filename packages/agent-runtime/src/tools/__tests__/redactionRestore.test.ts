/**
 * 工具执行前的共享参数还原：不可用时阻止，POSIX 命令先初始化 parser 再按引号环境还原。
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createRedactionCrypto } from '../../redaction/crypto'
import { initShellParser } from '../../security/shell'
import { loadShellParserWasmFromNodeModules } from '../../security/shell/nodeWasm'
import type { SessionRedaction } from '../../durable/sessionRedaction'
import { restoreToolArguments } from '../redactionRestore'
import { makeHost, registerHostCleanup } from '../../durable/__tests__/support/host'

registerHostCleanup()

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

const KEY = Uint8Array.from({ length: 32 }, (_, index) => 0x70 + index)
let nextSession = 0

async function openRedaction(): Promise<{
  redaction: SessionRedaction
  close: () => Promise<void>
}> {
  const id = `redaction-restore-${nextSession++}`
  const testHost = await makeHost({
    ephemeral: [id],
    redaction: createRedactionCrypto({ key: KEY })
  })
  const session = await testHost.open(id)
  return {
    redaction: session.redaction!,
    close: () => testHost.host.close(id)
  }
}

function resultText(outcome: Awaited<ReturnType<typeof restoreToolArguments>>): string {
  if (!('blocked' in outcome)) return ''
  return (outcome.blocked.output ?? [])
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
}

describe('restoreToolArguments', () => {
  it('会话没有 redaction 时原样放行，且不初始化命令 parser', async () => {
    const rawArgs = { command: 'echo ordinary', nested: ['value'] }
    const prepareCommand = vi.fn(async () => undefined)

    const outcome = await restoreToolArguments(rawArgs, {
      redaction: undefined,
      sessionId: 'plain',
      toolName: 'bash',
      prepareCommand
    })

    expect(outcome).toEqual({ args: rawArgs, restored: [] })
    expect((outcome as { args: unknown }).args).toBe(rawArgs)
    expect(prepareCommand).not.toHaveBeenCalled()
  })

  it.each([
    ['bash', true],
    ['mcp__ssh__exec', true],
    ['powershell', false],
    ['write', false]
  ])('%s 的 prepareCommand 调用契约为 %j', async (toolName, expected) => {
    const { redaction } = await openRedaction()
    const prepareCommand = vi.fn(async () => undefined)

    const outcome = await restoreToolArguments(
      { command: 'echo ordinary', content: 'ordinary' },
      {
        redaction,
        sessionId: 's1',
        toolName,
        prepareCommand
      }
    )

    expect('args' in outcome).toBe(true)
    expect(prepareCommand).toHaveBeenCalledTimes(expected ? 1 : 0)
  })

  it('POSIX 命令在 prepareCommand 之后按引号环境还原，普通 JSON 字段不 shell 转义', async () => {
    const { redaction } = await openRedaction()
    const value = `it's $HOME-pw`
    const [masked] = await redaction.maskComposerTexts(
      [`password ${value}`],
      [{ value, category: 'PASSWORD' }]
    )
    const placeholder = masked.match(/\{\{REDACTED_PASSWORD_[a-z2-7]{8}\}\}/)![0]
    let prepared = false
    const prepareCommand = vi.fn(async () => {
      prepared = true
    })
    const originalRestore = redaction.restoreJson.bind(redaction)
    const restoreJson = vi
      .spyOn(redaction, 'restoreJson')
      .mockImplementation(async (args, opts) => {
        expect(prepared).toBe(true)
        return await originalRestore(args, opts)
      })

    const outcome = await restoreToolArguments(
      { command: `printf '%s' "${placeholder}"`, note: `"${placeholder}"` },
      {
        redaction,
        sessionId: 's-posix',
        toolName: 'bash',
        prepareCommand
      }
    )

    expect(prepareCommand).toHaveBeenCalledTimes(1)
    expect(restoreJson).toHaveBeenCalledTimes(1)
    expect(outcome).toEqual({
      args: {
        command: `printf '%s' "it's \\$HOME-pw"`,
        note: `"${value}"`
      },
      restored: ['PASSWORD']
    })
  })

  it('对照表项解不开时阻止工具调用，并明确列出不可用占位符', async () => {
    const { redaction } = await openRedaction()
    const placeholder = '{{REDACTED_SECRET_aaaaaaaa}}'
    ;(await redaction.table()).put(placeholder, { category: 'SECRET', rule: 'user' })
    const onError = vi.fn()

    const outcome = await restoreToolArguments(
      { path: 'output.txt', content: `before ${placeholder} after` },
      {
        redaction,
        sessionId: 's-unavailable',
        toolName: 'write',
        onError
      }
    )

    expect('blocked' in outcome).toBe(true)
    if ('blocked' in outcome) expect(outcome.blocked.isError).toBe(true)
    expect(resultText(outcome)).toContain('This call was not run')
    expect(resultText(outcome)).toContain(placeholder)
    expect(resultText(outcome)).toContain('real value is not available')
    expect(onError).not.toHaveBeenCalled()
  })

  it('读取对照表本身失败时同样阻止，并带上 session/tool 错误记录', async () => {
    const { redaction, close } = await openRedaction()
    await close()
    const onError = vi.fn()

    const outcome = await restoreToolArguments(
      { path: 'output.txt', content: 'value' },
      {
        redaction,
        sessionId: 's-closed',
        toolName: 'write',
        onError
      }
    )

    expect('blocked' in outcome).toBe(true)
    if ('blocked' in outcome) expect(outcome.blocked.isError).toBe(true)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0][0]).toContain(
      'session s-closed: restoring placeholders in write arguments failed; the call is blocked:'
    )
  })
})
