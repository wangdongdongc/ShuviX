/**
 * iOS 安全上下文与询问点自动审查的真实接线（不 mock createSecurityContext）。
 * 策略引擎、CEL、内置策略与询问执行全部走共享实现；仅替换宿主输入通道与审查回调。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import type { PermissionVerdict } from '@shuvix/chat-protocol/types/permissionReview'
import {
  clearReviewState,
  clearSessionDecisions,
  initShellParser,
  type EnforceOpts,
  type ParsedPolicyFile,
  type PermissionReviewAnswer,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import { loadShellParserWasmFromNodeModules } from '../../../../../packages/agent-runtime/src/security/shell/nodeWasm'
import { createIosSecurityContext, wrapIosTool, type IosSecurityDeps } from '../iosSecurity'
import { iosShellParser } from '../iosShellParser'

const WORKSPACE = '/data/workspace'

let nextSession = 0
const sessionIds: string[] = []
function nextSid(): string {
  const sid = `ios-sec-review-${nextSession++}`
  sessionIds.push(sid)
  return sid
}

beforeAll(async () => {
  await initShellParser(loadShellParserWasmFromNodeModules())
})

beforeEach(() => {
  vi.spyOn(iosShellParser, 'ensureReady').mockResolvedValue(undefined)
})

afterEach(() => {
  for (const sid of sessionIds.splice(0)) {
    clearSessionDecisions(sid)
    clearReviewState(sid)
  }
  vi.restoreAllMocks()
})

const verdict = (decision: PermissionVerdict['decision'], summary = 's'): PermissionVerdict => ({
  decision,
  risk: 'low',
  summary,
  reason: 'r'
})

const answerOf = (
  decision: PermissionVerdict['decision'],
  summary = 's'
): PermissionReviewAnswer => ({
  verdict: verdict(decision, summary),
  source: 'auto-review'
})

function aclEntry(target: string, access: 'read' | 'write'): AclEntry {
  return {
    id: `acl-${target}-${access}`,
    sessionId: 'policy-session',
    kind: 'path',
    target,
    access,
    source: access === 'write' && target === WORKSPACE ? 'workdir' : 'user',
    sourceKey: '',
    createdAt: 1,
    updatedAt: 1
  }
}

interface Harness {
  sessionId: string
  deps: IosSecurityDeps
  security: ReturnType<typeof createIosSecurityContext>
  requestUserInput: ReturnType<typeof vi.fn<(req: InputRequest) => Promise<InputResponse>>>
  onPermissionRequest: ReturnType<
    typeof vi.fn<
      (
        event: Parameters<NonNullable<IosSecurityDeps['onPermissionRequest']>>[0],
        signal?: AbortSignal
      ) => Promise<PermissionReviewAnswer | null>
    >
  >
  logger: {
    info: ReturnType<typeof vi.fn>
    warn: ReturnType<typeof vi.fn>
    error: ReturnType<typeof vi.fn>
  }
}

function makeHarness(over: Partial<IosSecurityDeps> = {}): Harness {
  const sessionId = over.sessionId ?? nextSid()
  const requestUserInput = vi.fn<(req: InputRequest) => Promise<InputResponse>>(async () => ({
    kind: 'ask',
    allowed: true
  }))
  const onPermissionRequest = vi.fn(async () => answerOf('allow') as PermissionReviewAnswer | null)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const deps: IosSecurityDeps = {
    sessionId,
    workspaceDir: WORKSPACE,
    language: () => 'en',
    aclEntries: () => [aclEntry(WORKSPACE, 'write'), aclEntry('/tmp', 'write')],
    persistGrant: vi.fn(),
    requestUserInput,
    isDirectory: async () => false,
    logger,
    ...over,
    // 回调默认接到可观察的 spy；显式传 undefined 才表示省略该通道
    ...(over.requestUserInput !== undefined || !('requestUserInput' in over)
      ? { requestUserInput: over.requestUserInput ?? requestUserInput }
      : {}),
    ...(over.onPermissionRequest !== undefined || !('onPermissionRequest' in over)
      ? { onPermissionRequest: over.onPermissionRequest ?? onPermissionRequest }
      : {})
  }
  if ('onPermissionRequest' in over && over.onPermissionRequest === undefined) {
    delete deps.onPermissionRequest
  }
  if ('requestUserInput' in over && over.requestUserInput === undefined) {
    // IosSecurityDeps.requestUserInput 类型必填，但运行时测试无询问通道的 fail-closed 分支
    delete (deps as Partial<IosSecurityDeps>).requestUserInput
  }
  const security = createIosSecurityContext(deps)
  return { sessionId, deps, security, requestUserInput, onPermissionRequest, logger }
}

const optsOf = (over: Partial<EnforceOpts> = {}): EnforceOpts => ({
  toolCallId: 'tc-1',
  toolName: 'bash',
  taskId: 41,
  conversationId: 7,
  signal: new AbortController().signal,
  ...over
})

const sshCommand = { channel: 'ssh' as const, command: 'ls -la', host: 'dev' }

const userPolicy = (name: string, rules: ParsedPolicyFile['rules']): ParsedPolicyFile => ({
  name,
  displayName: name,
  description: '',
  rules,
  body: ''
})

describe('createIosSecurityContext · 自动审查接线', () => {
  it('B-01 不传审查回调：ssh ask 问人 1 次放行；拒绝则拒绝；workspace 内写不弹卡', async () => {
    const h = makeHarness({ onPermissionRequest: undefined })
    await expect(h.security.enforceCommand(sshCommand, optsOf())).resolves.toEqual({
      status: 'allowed'
    })
    expect(h.requestUserInput).toHaveBeenCalledTimes(1)
    expect(h.requestUserInput.mock.calls[0][0].kind).toBe('ask')

    h.requestUserInput.mockResolvedValueOnce({
      kind: 'ask',
      allowed: false,
      reason: 'user says no'
    })
    await expect(
      h.security.enforceCommand(sshCommand, optsOf({ toolCallId: 'tc-deny' }))
    ).rejects.toThrow()

    await h.security.enforcePath(
      'write',
      `${WORKSPACE}/inside.txt`,
      optsOf({ toolCallId: 'tc-in' })
    )
    expect(h.requestUserInput).toHaveBeenCalledTimes(2)
  })

  it('B-02 onPermissionRequest 回 allow：root/coding subject 与 opts 归属透传、不弹卡', async () => {
    const rootH = makeHarness()
    await expect(rootH.security.enforceCommand(sshCommand, optsOf())).resolves.toEqual({
      status: 'allowed'
    })
    await expect(
      rootH.security.enforcePath(
        'write',
        '/outside/b2.txt',
        optsOf({ toolCallId: 'tc-p', toolName: 'write' })
      )
    ).resolves.toBeUndefined()

    expect(rootH.onPermissionRequest).toHaveBeenCalledTimes(2)
    for (const [event, signal] of rootH.onPermissionRequest.mock.calls) {
      expect(event.request.subject).toEqual({
        kind: 'agent',
        sessionId: rootH.sessionId,
        agentKind: 'root',
        profileName: 'work'
      })
      expect(event.toolCallId).toBeTruthy()
      expect(typeof event.taskId).toBe('number')
      expect(typeof event.command).toBe('string')
      expect(signal).toBeInstanceOf(AbortSignal)
    }
    expect(rootH.requestUserInput).not.toHaveBeenCalled()

    const agentIdentityOf = vi.fn(() => ({
      profileName: 'coding',
      kind: 'spawned' as const
    }))
    const childH = makeHarness({ agentIdentityOf })
    await expect(
      childH.security.enforceCommand(sshCommand, optsOf({ toolCallId: 'tc-c' }))
    ).resolves.toEqual({ status: 'allowed' })
    await expect(
      childH.security.enforcePath('write', '/outside/c.txt', optsOf({ toolCallId: 'tc-cp' }))
    ).resolves.toBeUndefined()

    expect(childH.onPermissionRequest).toHaveBeenCalledTimes(2)
    expect(childH.onPermissionRequest.mock.calls[0][0].request.subject).toMatchObject({
      kind: 'agent',
      sessionId: childH.sessionId,
      agentKind: 'spawned',
      profileName: 'coding'
    })
    expect(agentIdentityOf).toHaveBeenCalledWith(7)
    expect(childH.requestUserInput).not.toHaveBeenCalled()
  })

  it('B-03 审查回 null / reject / ask / deny 时的回退与拒绝行为', async () => {
    const nullH = makeHarness({
      onPermissionRequest: vi.fn(async () => null)
    })
    await nullH.security.enforcePath('write', '/outside/n.txt', optsOf())
    expect(nullH.requestUserInput).toHaveBeenCalledTimes(1)
    expect(nullH.requestUserInput.mock.calls[0][0]).toMatchObject({
      kind: 'ask',
      review: undefined
    })

    const rejectH = makeHarness({
      onPermissionRequest: vi.fn(async () => {
        throw new Error('reviewer offline')
      })
    })
    await expect(
      rejectH.security.enforcePath('write', '/outside/r.txt', optsOf())
    ).resolves.toBeUndefined()
    expect(rejectH.requestUserInput).toHaveBeenCalledTimes(1)
    expect(rejectH.requestUserInput.mock.calls[0][0]).toMatchObject({
      kind: 'ask',
      review: undefined
    })
    expect(rejectH.logger.warn).toHaveBeenCalled()
    expect(
      rejectH.logger.warn.mock.calls.some(([m]) => String(m).includes('reviewer offline'))
    ).toBe(true)

    const askH = makeHarness({
      onPermissionRequest: vi.fn(async () => answerOf('ask', 'check this'))
    })
    await askH.security.enforcePath('write', '/outside/a.txt', optsOf())
    expect(askH.requestUserInput).toHaveBeenCalledTimes(1)
    expect(askH.requestUserInput.mock.calls[0][0]).toMatchObject({
      kind: 'ask',
      review: { risk: 'low', summary: 'check this', reason: 'r' }
    })

    const denyH = makeHarness({
      onPermissionRequest: vi.fn(async () => answerOf('deny', 'dangerous'))
    })
    await expect(denyH.security.enforcePath('write', '/outside/d.txt', optsOf())).rejects.toThrow()
    expect(denyH.requestUserInput).not.toHaveBeenCalled()
  })

  it('B-04 agentIdentityOf 缺省或回 undefined 时回退 root/work 且照常送审', async () => {
    const cases: Array<Partial<IosSecurityDeps>> = [
      { agentIdentityOf: undefined },
      { agentIdentityOf: vi.fn(() => undefined) },
      { agentIdentityOf: vi.fn((cid) => (cid === undefined ? undefined : undefined)) }
    ]
    for (const over of cases) {
      const h = makeHarness(over)
      await expect(
        h.security.enforceCommand(sshCommand, optsOf({ conversationId: undefined }))
      ).resolves.toEqual({ status: 'allowed' })
      expect(h.onPermissionRequest).toHaveBeenCalledTimes(1)
      expect(h.onPermissionRequest.mock.calls[0][0].request.subject).toEqual({
        kind: 'agent',
        sessionId: h.sessionId,
        agentKind: 'root',
        profileName: 'work'
      })
      if (
        over.agentIdentityOf &&
        (over.agentIdentityOf as unknown as ReturnType<typeof vi.fn>).mock
      ) {
        expect(over.agentIdentityOf).toHaveBeenCalledWith(undefined)
      }
    }
  })

  it('B-05 审查员身份：enforceCommand / enforcePath fail-closed rejects，wrapIosTool 返回 isError 且不执行原工具', async () => {
    const h = makeHarness({
      agentIdentityOf: vi.fn(() => ({
        profileName: 'permission-reviewer',
        kind: 'spawned' as const
      })),
      isReviewerProfile: vi.fn((name) => name === 'permission-reviewer')
    })

    await expect(h.security.enforceCommand(sshCommand, optsOf())).rejects.toThrow()
    await expect(h.security.enforcePath('write', '/outside/rev.txt', optsOf())).rejects.toThrow()
    expect(h.onPermissionRequest).not.toHaveBeenCalled()
    expect(h.requestUserInput).not.toHaveBeenCalled()

    const execute = vi.fn(async () => ({ output: [{ type: 'text', text: 'done' }] }))
    const fakeWrite = {
      name: 'write',
      description: 'fake write',
      parameters: { type: 'object', properties: {} },
      execute
    } as unknown as ToolRegistration
    const wrapped = wrapIosTool(fakeWrite, {
      sessionId: h.sessionId,
      workspaceDir: WORKSPACE,
      redaction: () => undefined,
      security: () => h.security,
      realPath: async (p) => p,
      onRedactionError: vi.fn(),
      onPathError: vi.fn()
    })
    const result = await wrapped.execute(
      { path: '/outside/wrapped.txt', content: 'nope' },
      { callId: 'b05-wrap', taskId: 9, conversationId: 7 } as never,
      { abortSignal: new AbortController().signal } as never
    )
    expect(result.isError).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(h.onPermissionRequest).not.toHaveBeenCalled()
    expect(h.requestUserInput).not.toHaveBeenCalled()
  })

  it('B-06 非审查员边界不剥离询问通道：root+审查档案名 / isReviewerProfile false / 未传 isReviewerProfile', async () => {
    const cases: Array<Partial<IosSecurityDeps>> = [
      {
        agentIdentityOf: () => ({ profileName: 'permission-reviewer', kind: 'root' }),
        isReviewerProfile: () => true
      },
      {
        agentIdentityOf: () => ({ profileName: 'permission-reviewer', kind: 'spawned' }),
        isReviewerProfile: () => false
      },
      {
        agentIdentityOf: () => ({ profileName: 'permission-reviewer', kind: 'spawned' }),
        isReviewerProfile: undefined
      }
    ]
    for (const over of cases) {
      const h = makeHarness(over)
      await expect(h.security.enforceCommand(sshCommand, optsOf())).resolves.toEqual({
        status: 'allowed'
      })
      expect(h.onPermissionRequest).toHaveBeenCalledTimes(1)
      expect(h.requestUserInput).not.toHaveBeenCalled()
    }
  })

  it('B-07 enforceInvocation 也走 forCall(opts)：审查员 fail-closed，coding/spawned 正常送审', async () => {
    const policies: UserPolicyFile[] = [
      userPolicy('invocation-gate', [{ effect: 'ask', match: "object.type == 'invocation'" }])
    ]
    const invOpts = optsOf({ toolCallId: 'tc-inv', toolName: 'mcp__srv__do', operation: 'run' })

    const reviewer = makeHarness({
      getUserPolicies: () => policies,
      agentIdentityOf: () => ({ profileName: 'permission-reviewer', kind: 'spawned' }),
      isReviewerProfile: (name) => name === 'permission-reviewer'
    })
    await expect(reviewer.security.enforceInvocation(invOpts)).rejects.toThrow()
    expect(reviewer.onPermissionRequest).not.toHaveBeenCalled()
    expect(reviewer.requestUserInput).not.toHaveBeenCalled()

    const coding = makeHarness({
      getUserPolicies: () => policies,
      agentIdentityOf: () => ({ profileName: 'coding', kind: 'spawned' })
    })
    await expect(coding.security.enforceInvocation(invOpts)).resolves.toEqual({
      status: 'allowed'
    })
    expect(coding.onPermissionRequest).toHaveBeenCalledTimes(1)
    expect(coding.onPermissionRequest.mock.calls[0][0].request.object.type).toBe('invocation')
  })

  it('B-08 force-ask 策略命中：不送审查，直接 requestUserInput 1 次', async () => {
    const policies: UserPolicyFile[] = [
      userPolicy('force-ask-outside', [
        {
          effect: 'force-ask',
          conditions: { action: ['write'] },
          match: "object.type == 'path' && !inDir(object.path, vars.aclWrite)"
        }
      ])
    ]
    const h = makeHarness({ getUserPolicies: () => policies })
    await expect(
      h.security.enforcePath('write', '/outside/fa.txt', optsOf())
    ).resolves.toBeUndefined()
    expect(h.requestUserInput).toHaveBeenCalledTimes(1)
    expect(h.requestUserInput.mock.calls[0][0]).toMatchObject({ kind: 'ask', review: undefined })
    expect(h.onPermissionRequest).not.toHaveBeenCalled()
  })
})
