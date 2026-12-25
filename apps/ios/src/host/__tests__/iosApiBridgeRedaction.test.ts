/**
 * iOS window.api 的 redaction / ACL 集成契约。
 * 真实 SessionHost、SessionRedaction、安全策略和 Exec 工具均参与；仅模型、IndexedDB、ExecClient、
 * 原生 FS 等宿主边界使用测试替身。共享工厂用 importOriginal + call-through spy 观察，不换成 iOS 判定替身。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FauxProviderHandle } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai'
import type { ToolExecutionResult } from '@earendil-works/pi-durable'
import type { ChatEvent } from '@shuvix/chat-protocol/events'
import type { InputRequest } from '@shuvix/chat-protocol/types/inputRequest'
import type { UserSecret } from '@shuvix/chat-protocol/utils/redactionPlaceholders'
import type { AclEntry } from '@shuvix/chat-protocol/sessionAcl'
import type {
  DurableSession,
  ExecRuntimeClient,
  SessionHost,
  SessionHostDeps
} from '@shuvix/agent-runtime'
import { detectSensitive } from '@shuvix/agent-runtime'
import type { SandboxStatus } from '../../runtime/iosUnkernelExecDriver'

const STATE_FILE = 'ios-state.json'
const SECRET = 'ios-bridge-secret-🔐'

interface ClientWithRealPath extends ExecRuntimeClient {
  realpath(path: string, followSymlinks?: boolean): Promise<string>
}

interface SendCall {
  kind: 'prompt' | 'steer' | 'followUp'
  sessionId: string
  content: unknown
  options: Record<string, unknown> | undefined
}

const mocks = vi.hoisted(() => {
  const files = new Map<string, string>()
  const hosts = [] as SessionHost[]
  const sessions = new Map<string, DurableSession>()
  const sendCalls: SendCall[] = []
  const timeline: string[] = []
  const hookCalls: Array<{ point: string; event: Record<string, unknown> }> = []
  let status: SandboxStatus = { phase: 'idle' }

  const client: ClientWithRealPath = {
    realpath: vi.fn(async (path: string) => path),
    stat: vi.fn(async () => ({ exists: true, is_dir: false, size: 4 })),
    readdir: vi.fn(async () => []),
    readBytes: vi.fn(async () => ({ data: new TextEncoder().encode('text'), eof: true })),
    writeBytes: vi.fn(async () => undefined),
    rename: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => ({ files: [] })),
    grep: vi.fn(async () => ({ matches: [] })),
    execSpawn: vi.fn(async () => ({
      output: (async function* () {})(),
      kill: vi.fn(async () => undefined),
      waitExit: vi.fn(async () => ({ exit_code: 0 }))
    }))
  }
  const driver = {
    getStatus: vi.fn(() => ({ ...status })),
    ensureClient: vi.fn(async () => {
      status = { phase: 'running' }
      return client
    }),
    mountWorkspace: vi.fn(async (key: string) => `/workspace/${key}`),
    unmountWorkspace: vi.fn(async () => undefined),
    stop: vi.fn(async () => {
      status = { phase: 'idle' }
    }),
    sync: vi.fn(async () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    onLog: vi.fn(() => () => undefined)
  }

  return {
    files,
    hosts,
    sessions,
    sendCalls,
    timeline,
    hookCalls,
    client,
    driver,
    faux: undefined as unknown as FauxProviderHandle,
    sessionDeps: undefined as unknown as SessionHostDeps,
    failSeal: false,
    reset() {
      files.clear()
      hosts.length = 0
      sessions.clear()
      sendCalls.length = 0
      timeline.length = 0
      hookCalls.length = 0
      status = { phase: 'idle' }
      this.failSeal = false
      this.faux = undefined as unknown as FauxProviderHandle
      this.sessionDeps = undefined as unknown as SessionHostDeps
      for (const fn of Object.values(client)) fn.mockClear()
      for (const fn of Object.values(driver)) fn.mockClear()
    }
  }
})

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({ openExternal: vi.fn(async () => ({ success: true })) })
}))

vi.mock('@earendil-works/pi-durable/storage/indexeddb', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable')
  return {
    IndexedDbStorage: {
      open: vi.fn(async () => new MemoryStorage()),
      delete: vi.fn(async () => undefined)
    }
  }
})

vi.mock('@shuvix/agent-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shuvix/agent-runtime')>()
  const { fauxProvider } = await import('@earendil-works/pi-ai')
  return {
    ...actual,
    createModelRegistry: vi.fn((options: Parameters<typeof actual.createModelRegistry>[0]) => {
      const registry = actual.createModelRegistry(options)
      const faux = fauxProvider({
        provider: 'faux',
        models: [{ id: 'faux-1', reasoning: true, contextWindow: 32_768 }]
      })
      registry.mutable.setProvider(faux.provider)
      mocks.faux = faux
      return registry
    }),
    // 单测不跑真实 titler 子代理（会抢 faux 队列响应）；记录 fire 调用以验证标题埋点时机与脱敏文本
    createHookRunner: vi.fn((options: Parameters<typeof actual.createHookRunner>[0]) => {
      const runner = actual.createHookRunner({
        ...options,
        listHooks: () => options.listHooks().filter((entry) => entry.file.name !== 'auto-title')
      })
      const origFire = runner.fire.bind(runner)
      return {
        ...runner,
        fire(id: Parameters<typeof runner.fire>[0], payload: Parameters<typeof runner.fire>[1]) {
          mocks.hookCalls.push({
            point: String(id),
            event: payload as unknown as Record<string, unknown>
          })
          if (id === 'session.prompt-accepted') mocks.timeline.push('title-hook')
          return origFire(id, payload)
        }
      }
    }),
    createRedactionCrypto: vi.fn((options: Parameters<typeof actual.createRedactionCrypto>[0]) => {
      const host = actual.createRedactionCrypto(options)
      if (mocks.failSeal) {
        host.vault.seal = () => {
          throw new Error('injected seal failure')
        }
      }
      return host
    }),
    createSessionHost: vi.fn((deps: SessionHostDeps) => {
      mocks.sessionDeps = deps
      const host = actual.createSessionHost(deps)
      mocks.hosts.push(host)
      const instrument = (session: DurableSession): DurableSession => {
        if (mocks.sessions.has(session.sessionId)) return session
        mocks.sessions.set(session.sessionId, session)
        const submitUser = session.submitUser.bind(session)
        vi.spyOn(session, 'submitUser').mockImplementation(async (content, options) => {
          mocks.sendCalls.push({
            kind: 'prompt',
            sessionId: session.sessionId,
            content,
            options: options as Record<string, unknown> | undefined
          })
          const admitted = options?.onAdmitted
          if (admitted) {
            options = {
              ...options,
              onAdmitted: (info: Parameters<typeof admitted>[0]) => {
                mocks.timeline.push('admitted')
                admitted(info)
              }
            }
          }
          return await submitUser(content, options)
        })
        const steer = session.steer.bind(session)
        vi.spyOn(session, 'steer').mockImplementation(async (content, options) => {
          mocks.sendCalls.push({
            kind: 'steer',
            sessionId: session.sessionId,
            content,
            options: options as Record<string, unknown> | undefined
          })
          return await steer(content, options)
        })
        const followUp = session.followUp.bind(session)
        vi.spyOn(session, 'followUp').mockImplementation(async (content, options) => {
          mocks.sendCalls.push({
            kind: 'followUp',
            sessionId: session.sessionId,
            content,
            options: options as Record<string, unknown> | undefined
          })
          return await followUp(content, options)
        })
        return session
      }
      const open = host.open.bind(host)
      vi.spyOn(host, 'open').mockImplementation(async (sessionId) =>
        instrument(await open(sessionId))
      )
      const peek = host.peek.bind(host)
      vi.spyOn(host, 'peek').mockImplementation(async (sessionId) => {
        const session = await peek(sessionId)
        return session ? instrument(session) : undefined
      })
      return host
    })
  }
})

vi.mock('../../runtime/iosUnkernelExecDriver', () => ({
  iosUnkernelExecDriver: mocks.driver
}))

vi.mock('../iosNativeFs', () => ({
  readHostText: vi.fn(async (path: string) => mocks.files.get(path) ?? null),
  writeHostText: vi.fn(async (path: string, text: string) => {
    mocks.files.set(path, text)
  })
}))

vi.mock('../iosStreamFetch', () => ({ installIosNativeFetch: vi.fn() }))
vi.mock('../iosLayoutMetrics', () => ({ notifyIosAppReady: vi.fn() }))

import { createIosWindowApi } from '../iosApiBridge'

interface PersistedState {
  settings: Record<string, string>
  sessions: Array<{
    id: string
    title: string
    provider?: string
    model?: string
    settings?: Record<string, unknown>
  }>
  aclEntries: AclEntry[]
}

function seedFauxState(): void {
  const now = Date.now()
  mocks.files.set(
    'ios-settings.json',
    JSON.stringify({
      'general.defaultProvider': 'faux',
      'general.defaultModel': 'faux-1'
    })
  )
  // providers / models 现由共享 ProviderService 读写 ios-providers.json，不再从 ios-state.json 导入
  mocks.files.set(
    'ios-providers.json',
    JSON.stringify({
      providers: [
        {
          id: 'faux',
          name: 'faux',
          displayName: 'Faux',
          apiKey: '',
          baseUrl: 'http://faux.invalid',
          apiProtocol: 'openai-completions',
          metadata: '{}',
          isBuiltin: 0,
          isEnabled: 1,
          sortOrder: 0,
          createdAt: now,
          updatedAt: now,
          oauth: ''
        }
      ],
      models: [
        {
          id: 'faux:faux-1',
          providerId: 'faux',
          modelId: 'faux-1',
          isEnabled: 1,
          sortOrder: 0,
          capabilities: '{}'
        }
      ],
      settings: {}
    })
  )
  mocks.files.set(
    STATE_FILE,
    JSON.stringify({
      sessions: [],
      aclEntries: []
    })
  )
}

async function createApi(): Promise<ShuviXAPI> {
  return (await createIosWindowApi()) as unknown as ShuviXAPI
}

function queueAnswer(text = 'ok'): void {
  mocks.faux.appendResponses([fauxAssistantMessage([fauxText(text)])])
}

function persistedRaw(): string {
  const raw = mocks.files.get(STATE_FILE)
  expect(raw).toBeTruthy()
  return `${raw!}\n${mocks.files.get('ios-sessions.json') ?? ''}`
}

function persistedState(): PersistedState {
  const state = JSON.parse(mocks.files.get(STATE_FILE) ?? '{}') as PersistedState
  const sessionsRaw = mocks.files.get('ios-sessions.json')
  return {
    ...state,
    sessions: sessionsRaw ? (JSON.parse(sessionsRaw) as PersistedState['sessions']) : []
  }
}

async function createApiWithSession(): Promise<{
  api: ShuviXAPI
  sessionId: string
  session: DurableSession
}> {
  seedFauxState()
  const api = await createApi()
  const created = await api.session.create({ title: 'New Chat' })
  queueAnswer()
  expect(await api.agent.prompt({ sessionId: created.id, text: 'setup' })).toEqual({
    success: true
  })
  return { api, sessionId: created.id, session: mocks.sessions.get(created.id)! }
}

beforeEach(() => {
  mocks.reset()
})

afterEach(async () => {
  for (const host of [...mocks.hosts]) await host.closeAll()
  vi.restoreAllMocks()
})

describe('iosApiBridge · prompt/steer/followUp composer 转发', () => {
  it.each(['prompt', 'steer', 'followUp'] as const)(
    '%s：secrets 省略不传 composer，显式 [] 才传空 composer',
    async (kind) => {
      seedFauxState()
      const api = await createApi()

      const secretCases: Array<UserSecret[] | undefined> = [undefined, []]
      for (const secrets of secretCases) {
        const { id } = await api.session.create({ title: 'New Chat' })
        queueAnswer()
        const params = {
          sessionId: id,
          text: `ordinary ${SECRET}`,
          ...(secrets === undefined ? {} : { secrets })
        }
        const result = await api.agent[kind](params)
        expect(result.success).toBe(true)
        const call = mocks.sendCalls.at(-1)!
        expect(call.kind).toBe(kind)
        if (secrets === undefined) {
          expect(call.options).not.toHaveProperty('composer')
          expect(call.options).toHaveProperty('onAdmitted')
          expect(call.options).toHaveProperty('onPlaced')
        } else expect(call.options).toMatchObject({ composer: { secrets: [] } })
        await api.agent.abort(id)
      }
    }
  )

  it('标题触发埋点只在真实受理后发出，且交给标题生成器的 promptText 已脱敏', async () => {
    seedFauxState()
    const api = await createApi()
    const { id } = await api.session.create({ title: 'New Chat' })
    queueAnswer()

    const result = await api.agent.prompt({
      sessionId: id,
      text: SECRET,
      secrets: [{ value: SECRET, category: 'SECRET' }]
    })

    expect(result).toEqual({ success: true })
    expect(mocks.timeline).toEqual(['admitted', 'title-hook'])
    const titleHooks = mocks.hookCalls.filter((c) => c.point === 'session.prompt-accepted')
    expect(titleHooks).toHaveLength(1)
    expect(titleHooks[0].event.sessionId).toBe(id)
    expect(typeof titleHooks[0].event.promptText).toBe('string')
    expect(String(titleHooks[0].event.promptText)).toMatch(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)
    expect(String(titleHooks[0].event.promptText)).not.toContain(SECRET)
    expect(JSON.stringify(mocks.hookCalls)).not.toContain(SECRET)
    expect(persistedRaw()).not.toContain(SECRET)
  })

  it('加密封装失败时不提交 composer、不写 secret 到 ios-state，也不发标题事件', async () => {
    mocks.failSeal = true
    seedFauxState()
    const api = await createApi()
    const { id } = await api.session.create({ title: 'New Chat' })
    const titleEvents: ChatEvent[] = []
    const off = api.agent.onEvent((event) => {
      if ((event.type as string) === 'session_title_updated') titleEvents.push(event)
    })

    await expect(
      api.agent.prompt({
        sessionId: id,
        text: `deploy ${SECRET}`,
        secrets: [{ value: SECRET, category: 'SECRET' }]
      })
    ).rejects.toThrow('injected seal failure')

    expect(mocks.sendCalls).toHaveLength(0)
    expect(mocks.timeline).toEqual([])
    expect(titleEvents).toEqual([])
    expect((await api.session.getById(id))?.title).toBe('New Chat')
    expect(persistedRaw()).not.toContain(SECRET)
    off()
  })
})

describe('iosApiBridge · ACL 生命周期', () => {
  it('默认 workspace 与 /tmp 可读写；read→write 合并且即时生效，持久化后可重建', async () => {
    const { api, sessionId } = await createApiWithSession()
    const initial = await api.session.listAcl(sessionId)
    expect(initial).toHaveLength(2)
    expect(initial.map((entry) => [entry.target, entry.access, entry.source])).toEqual([
      [`/temp_workspace/${sessionId}`, 'write', 'workdir'],
      ['/tmp', 'write', 'system']
    ])

    const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    const execute = async (name: string, args: unknown): Promise<ToolExecutionResult> =>
      (await byName
        .get(name)!
        .execute(args, { callId: `acl-${name}` } as never, {} as never)) as ToolExecutionResult

    expect((await execute('write', { path: 'inside.txt', content: 'one' })).isError).not.toBe(true)
    expect((await execute('write', { path: '/tmp/result.txt', content: 'two' })).isError).not.toBe(
      true
    )

    const readGrant = await api.session.grantAcl({
      id: sessionId,
      target: '/outside',
      access: 'read'
    })
    expect(readGrant.success).toBe(true)
    expect(readGrant.entry?.access).toBe('read')
    expect((await execute('read', { path: '/outside/input.txt' })).isError).not.toBe(true)

    const writeGrant = await api.session.grantAcl({
      id: sessionId,
      target: '/outside',
      access: 'write'
    })
    expect(writeGrant.entry?.id).toBe(readGrant.entry?.id)
    expect(writeGrant.entry?.access).toBe('write')
    expect(
      (await api.session.listAcl(sessionId)).filter((entry) => entry.source === 'user')
    ).toHaveLength(1)
    expect(
      (await execute('write', { path: '/outside/output.txt', content: 'three' })).isError
    ).not.toBe(true)

    const rebuilt = await createApi()
    const restored = await rebuilt.session.listAcl(sessionId)
    expect(restored.find((entry) => entry.id === readGrant.entry?.id)).toMatchObject({
      target: '/outside',
      access: 'write',
      source: 'user'
    })
  })

  it('set/remove 立即恢复共享策略：写操作重新询问，拒绝后 ExecClient 没有副作用', async () => {
    const { api, sessionId, session } = await createApiWithSession()
    const grant = await api.session.grantAcl({
      id: sessionId,
      target: '/outside',
      access: 'write'
    })
    const tools = await mocks.sessionDeps.toolHost.buildBuiltinTools({
      sessionId,
      sandboxed: true
    })
    const write = tools.find((tool) => tool.name === 'write')!
    let call = 0
    const executeWrite = async (): Promise<ToolExecutionResult> =>
      (await write.execute(
        { path: '/outside/output.txt', content: 'must not run when denied' },
        { callId: `acl-call-${call++}` } as never,
        {} as never
      )) as ToolExecutionResult

    expect((await executeWrite()).isError).not.toBe(true)
    const deniedCalls = async (): Promise<void> => {
      let onRequest!: (request: InputRequest) => void
      const requested = new Promise<InputRequest>((resolve) => {
        onRequest = resolve
      })
      const off = session.subscribeInputs({ onRequest: (request) => onRequest(request) })
      const before = vi.mocked(mocks.client.writeBytes).mock.calls.length
      const running = executeWrite()
      const request = await requested
      expect(request.kind).toBe('ask')
      expect(
        await api.agent.respondToInput({
          sessionId,
          requestId: request.id,
          response: { kind: 'ask', allowed: false, reason: 'test denial' }
        })
      ).toEqual({ success: true })
      const result = await running
      off()
      expect(result.isError).toBe(true)
      expect(mocks.client.writeBytes).toHaveBeenCalledTimes(before)
    }

    expect(
      await api.session.setAclAccess({ id: sessionId, entryId: grant.entry!.id, access: 'read' })
    ).toEqual({ success: true })
    await deniedCalls()

    expect(
      await api.session.setAclAccess({ id: sessionId, entryId: grant.entry!.id, access: 'write' })
    ).toEqual({ success: true })
    expect((await executeWrite()).isError).not.toBe(true)

    expect(await api.session.removeAclEntry({ id: sessionId, entryId: grant.entry!.id })).toEqual({
      success: true
    })
    await deniedCalls()
  })

  it('非法 path/access、派生行与跨 session 操作均不误改授权', async () => {
    const { api, sessionId } = await createApiWithSession()
    const other = await api.session.create({ title: 'Other' })
    const grant = await api.session.grantAcl({
      id: sessionId,
      target: '/outside',
      access: 'write'
    })
    const beforeFirst = await api.session.listAcl(sessionId)
    const beforeOther = await api.session.listAcl(other.id)
    const beforePersisted = persistedState().aclEntries

    expect(
      await api.session.grantAcl({ id: sessionId, target: 'relative/path', access: 'read' })
    ).toEqual({ success: false, entry: null })
    expect(
      await api.session.grantAcl({ id: sessionId, target: '/bad', access: 'admin' as never })
    ).toEqual({ success: false, entry: null })
    expect(
      await api.session.grantAcl({ id: 'missing-session', target: '/bad', access: 'read' })
    ).toEqual({ success: false, entry: null })
    expect(
      await api.session.setAclAccess({ id: other.id, entryId: grant.entry!.id, access: 'read' })
    ).toEqual({ success: false })
    expect(await api.session.removeAclEntry({ id: other.id, entryId: grant.entry!.id })).toEqual({
      success: false
    })
    expect(
      await api.session.setAclAccess({
        id: sessionId,
        entryId: grant.entry!.id,
        access: 'admin' as never
      })
    ).toEqual({ success: false })
    const systemEntry = beforeFirst.find((e) => e.source === 'system')!
    expect(
      await api.session.setAclAccess({
        id: sessionId,
        entryId: systemEntry.id,
        access: 'read'
      })
    ).toEqual({ success: false })
    expect(await api.session.removeAclEntry({ id: sessionId, entryId: beforeFirst[0].id })).toEqual(
      {
        success: false
      }
    )

    expect(await api.session.listAcl(sessionId)).toEqual(beforeFirst)
    expect(await api.session.listAcl(other.id)).toEqual(beforeOther)
    expect(persistedState().aclEntries).toEqual(beforePersisted)
  })
})

describe('iosApiBridge · redaction resolve/inspect', () => {
  it('resolve 返回可解项真值；不可解项只暴露 category，未知/非法占位符忽略', async () => {
    const { api, sessionId, session } = await createApiWithSession()
    const [masked] = await session.redaction!.maskComposerTexts(
      [SECRET],
      [{ value: SECRET, category: 'SECRET' }]
    )
    const placeholder = masked.match(/\{\{REDACTED_SECRET_[a-z2-7]{8}\}\}/)![0]
    const unavailable = '{{REDACTED_API_KEY_aaaaaaaa}}'
    ;(await session.redaction!.table()).put(unavailable, { category: 'API_KEY', rule: 'test' })

    const result = await api.redaction.resolve({
      sessionId,
      placeholders: [placeholder, unavailable, '{{REDACTED_SECRET_bbbbbbbb}}', 'not-a-placeholder']
    })

    expect(result).toEqual({
      [placeholder]: { category: 'SECRET', value: SECRET },
      [unavailable]: { category: 'API_KEY' }
    })
    expect(JSON.stringify(result[unavailable])).not.toContain('value')
  })

  it('inspect 与共享 detectSensitive + 当前会话已知表给出同源位置/类别，并应用 iOS redact 策略', async () => {
    const { api, sessionId, session } = await createApiWithSession()
    const key = 'sk-proj-A1b2C3d4E5f6G7h8I9j0K1l2'
    const text = `prefix ${key} suffix`
    const sharedFindings = detectSensitive(text, (await session.redaction!.table()).known)

    const hints = await api.redaction.inspect({ sessionId, texts: [text] })

    expect(hints).toEqual([
      sharedFindings.map((finding) => ({
        start: finding.start,
        end: finding.end,
        category: finding.category
      }))
    ])
    expect(hints[0]).toEqual([
      { start: text.indexOf(key), end: text.indexOf(key) + key.length, category: 'API_KEY' }
    ])
  })
})
