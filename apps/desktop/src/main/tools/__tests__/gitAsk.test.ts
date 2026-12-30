/**
 * 桌面 git 工具的询问接线集成测试 —— 经 registerBuiltinTool 捕获的 factory 拿到真实工具，
 * 真实临时仓库 + mock 掉 toolContext/i18n。
 *
 * 覆盖 makeDesktopAskOp 的五条响应分支、makeDesktopResolveDir 一律过路径门（工作目录内也一样 —— 问不问由会话权限表定），
 * 以及三语询问文案键的齐全性。
 *
 * 出厂的 git-safety 已删（2026-10-01：出厂不留硬限制、默认尽可能少问）—— 出厂时 git 工具的
 * 每个操作都默认放行（GIT-9 出厂 / GIT-13）。询问分支与客体属性透传仍是执行点 enforceGitOp
 * 的接线，所以这些用例把退役的 git-safety 原文当作**用户策略**装回来（state.userPolicies）
 * 驱动它 —— 也顺带证明：用户照抄那一份，门就回来了。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as nodeFs from 'node:fs'
import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { InputRequest, InputResponse } from '@shuvix/chat-protocol/types/inputRequest'
import type { UserPolicyFile } from '@shuvix/agent-runtime'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'
import zh from '@shuvix/chat-protocol/i18n/locales/zh.json'
import ja from '@shuvix/chat-protocol/i18n/locales/ja.json'
import {
  executeTool,
  failureText,
  invokeTool,
  type InvokableTool
} from '@shuvix/agent-runtime/tools/testing/invokeTool'

/** 注册项工厂造出来的工具（durable 注册项） */
type CapturedTool = InvokableTool

interface Registration {
  name: string
  factory: (ctx: { sessionId: string; requestUserInput?: unknown }) => CapturedTool
}

const state = vi.hoisted(() => ({
  workingDirectory: '',
  /** ~/.shuvix/policies 的替身（provider.getUserPolicies 现读） */
  userPolicies: [] as UserPolicyFile[],
  registration: undefined as unknown,
  readGuard: [] as { path: string; displayPath?: string }[],
  writeGuard: [] as { path: string; displayPath?: string }[],
  /** 桌面 wiring 透传给 enforceGitOp 的客体属性（GIT-12 断言用） */
  gitOps: [] as { gitAction: string; command: string; force: boolean; delete: boolean }[],
  /** 交给 enforceGitOp / 路径守卫的调用身份（GIT-14：durable 的 taskId / conversationId 穿到了没有） */
  owners: [] as {
    pep: 'gitOp' | 'read' | 'write'
    toolCallId: string
    taskId?: number
    conversationId?: number
  }[]
}))

vi.mock('../../services/toolContext', async () => {
  const { createSecurityContext } = await import('@shuvix/agent-runtime')
  return {
    TOOL_ABORTED: 'Aborted',
    resolveProjectConfig: () => ({ workingDirectory: state.workingDirectory }),
    isPathWithinWorkspace: (absolutePath: string, workingDirectory: string) => {
      const r = resolve(absolutePath)
      const base = resolve(workingDirectory)
      return r === base || r.startsWith(base + sep)
    },
    // 真实评估链（内置策略 + 测试状态里的用户策略）；挂起通道来自测试状态。
    // enforceGitOp 额外记录客体属性入参（GIT-12 透传断言），再交给真实实现。
    getDesktopSecurityContext: (ctx: {
      sessionId: string
      requestUserInput?: (req: InputRequest) => Promise<InputResponse>
    }) => {
      const real = createSecurityContext(
        { kind: 'agent', sessionId: ctx.sessionId, agentKind: 'root' },
        { host: 'desktop' },
        {
          host: 'desktop',
          pathSep: sep,
          getVars: () => ({
            workspace: state.workingDirectory,
            toolResultsBase: join(tmpdir(), '.nonexistent-tool-results'),
            skillsDirs: [],
            knowledgeRoot: '/kb',
            knowledgeSessionDirs: [],
            home: join(tmpdir(), '.nonexistent-home'),
            systemDirs: []
          }),
          readBuiltinPolicyMd: INLINE_POLICY_MD,
          getUserPolicies: () => state.userPolicies,
          requestUserInput: ctx.requestUserInput
        }
      )
      return {
        ...real,
        enforceGitOp: (
          object: { gitAction: string; command: string; force: boolean; delete: boolean },
          opts: Parameters<typeof real.enforceGitOp>[1]
        ) => {
          state.gitOps.push({ ...object })
          state.owners.push({
            pep: 'gitOp',
            toolCallId: opts.toolCallId,
            taskId: opts.taskId,
            conversationId: opts.conversationId
          })
          return real.enforceGitOp(object, opts)
        }
      }
    },
    assertReadAllowed: (
      _ctx: unknown,
      _config: unknown,
      id: string,
      _tool: string,
      path: string,
      displayPath?: string,
      owner?: { taskId?: number; conversationId?: number }
    ) => {
      state.readGuard.push({ path, displayPath })
      state.owners.push({ pep: 'read', toolCallId: id, ...owner })
    },
    assertWriteAllowed: (
      _ctx: unknown,
      _config: unknown,
      id: string,
      _tool: string,
      path: string,
      displayPath?: string,
      owner?: { taskId?: number; conversationId?: number }
    ) => {
      state.writeGuard.push({ path, displayPath })
      state.owners.push({ pep: 'write', toolCallId: id, ...owner })
    }
  }
})
vi.mock('../../services/toolRegistry', () => ({
  registerBuiltinTool: (reg: unknown) => void (state.registration = reg)
}))
vi.mock('../../i18n', () => ({ t: (k: string) => k }))

import '../git'
import { createInlinePolicyMdReader } from '@shuvix/agent-runtime/security/builtinPolicies/inlineSources'
import { retiredPolicy } from '../../../../../../packages/agent-runtime/src/security/__tests__/fixtures/retiredPolicies'

/** 内置策略 md 的构建期内联读取口（真实装配链要它；测试进程，不进桌面 bundle） */
const INLINE_POLICY_MD = createInlinePolicyMdReader()

const dirs: string[] = []
let prevConfigDir: string | undefined
let configRoot = ''

function makeDir(): string {
  const d = nodeFs.mkdtempSync(join(configRoot, 'repo-'))
  dirs.push(d)
  return d
}

function makeRepo(): string {
  const d = makeDir()
  execSync('git init -b main', { cwd: d, stdio: 'ignore' })
  return d
}

function textOf(result: { content: { type: string }[] }): string {
  return result.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
}

/** 用捕获到的注册项装出一个真实 git 工具（走桌面 resolveDir / askOp） */
function makeTool(requestUserInput?: (req: InputRequest) => Promise<InputResponse>): CapturedTool {
  const reg = state.registration as Registration
  return reg.factory({ sessionId: 'git-session', requestUserInput })
}

beforeEach(() => {
  prevConfigDir = process.env.SHUVIX_CONFIG_DIR
  configRoot = nodeFs.mkdtempSync(join(tmpdir(), 'shuvix-desktop-git-cp-'))
  process.env.SHUVIX_CONFIG_DIR = configRoot
  state.workingDirectory = makeDir()
  state.userPolicies = []
  state.readGuard = []
  state.writeGuard = []
  state.gitOps = []
  state.owners = []
})

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.SHUVIX_CONFIG_DIR
  else process.env.SHUVIX_CONFIG_DIR = prevConfigDir
  for (const d of dirs.splice(0)) nodeFs.rmSync(d, { recursive: true, force: true })
  if (configRoot) {
    nodeFs.rmSync(configRoot, { recursive: true, force: true })
    configRoot = ''
  }
})

/** 把退役的 git-safety 当作用户自己写的策略装回来 */
const withGitSafety = (): void => {
  state.userPolicies = [retiredPolicy('git-safety')]
}

/** 工作目录本身建成有一次提交的仓库（a.txt = first） */
function commitOnce(wd: string): void {
  execSync('git init -b main', { cwd: wd, stdio: 'ignore' })
  nodeFs.writeFileSync(join(wd, 'a.txt'), 'first\n')
  execSync(
    'git -c user.name=Tester -c user.email=t@example.com -c commit.gpgsign=false add a.txt',
    { cwd: wd, stdio: 'ignore' }
  )
  execSync(
    'git -c user.name=Tester -c user.email=t@example.com -c commit.gpgsign=false commit -m init',
    { cwd: wd, stdio: 'ignore' }
  )
}

describe('桌面 makeDesktopAskOp', () => {
  it('GIT-9: 出厂（没有 git 策略）→ init 零弹窗直接执行', async () => {
    const requestUserInput = vi.fn(
      async (): Promise<InputResponse> => ({ kind: 'ask', allowed: true })
    )
    const tool = makeTool(requestUserInput)

    await executeTool(tool, 'a0', { action: 'init' })

    expect(requestUserInput).not.toHaveBeenCalled()
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(true)
  })

  it('GIT-9: 弹询问时带上 reason 对应的本地化描述与命令行', async () => {
    withGitSafety()
    const requests: InputRequest[] = []
    const tool = makeTool(async (req) => {
      requests.push(req)
      return { kind: 'ask', allowed: true }
    })

    await executeTool(tool, 'a1', { action: 'init' })

    expect(requests).toHaveLength(1)
    const req = requests[0]
    if (req.kind !== 'ask') throw new Error('expected an ask request')
    expect(req.id).toBe('a1')
    expect(req.toolName).toBe('git')
    expect(req.command).toBe('git init')
    expect(req.description).toBe('tool.gitAsk.createRepo')
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(true)
  })

  it('GIT-9: 无 requestUserInput 通道 → fail-closed 拒绝（与文件写入链一致；桌面正常运行时恒有通道）', async () => {
    withGitSafety()
    const tool = makeTool(undefined)

    expect(await failureText(executeTool(tool, 'a3', { action: 'init' }))).toMatch(/no way to ask/)
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(false)
  })

  it('GIT-9: cancel → 失败结果 Aborted（调用本身没被取消，故不抛 —— P1-04 / 裁定 Q12），操作不执行', async () => {
    withGitSafety()
    const tool = makeTool(async () => ({ kind: 'cancel', reason: 'aborted' }))

    expect(await failureText(executeTool(tool, 'a4', { action: 'init' }))).toContain('Aborted')
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(false)
  })

  it('GIT-9: other → 失败结果含 provided feedback instead，操作不执行', async () => {
    withGitSafety()
    const tool = makeTool(async () => ({ kind: 'other', text: '先别建仓库' }))

    expect(await failureText(executeTool(tool, 'a5', { action: 'init' }))).toMatch(
      /User declined git init and provided feedback instead: 先别建仓库/
    )
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(false)
  })

  it('GIT-9: allowed:false → 失败结果 User denied git ...（带 reason 时就是 reason）', async () => {
    withGitSafety()
    const denied = makeTool(async () => ({ kind: 'ask', allowed: false }))
    expect(await failureText(executeTool(denied, 'a6', { action: 'init' }))).toContain(
      'User denied git init'
    )
    expect(existsSync(join(state.workingDirectory, '.git'))).toBe(false)

    const withReason = makeTool(async () => ({
      kind: 'ask',
      allowed: false,
      reason: '这个目录不要建仓库'
    }))
    expect(await failureText(executeTool(withReason, 'a7', { action: 'init' }))).toContain(
      '这个目录不要建仓库'
    )
  })
})

describe('桌面 enforceGitOp 透传', () => {
  it('GIT-12: gitAction/command/force/delete 逐字段透传，force/delete 驱动（装回的）git-safety 的弹窗差异', async () => {
    withGitSafety()
    commitOnce(state.workingDirectory)

    const requests: InputRequest[] = []
    const tool = makeTool(async (req) => {
      requests.push(req)
      return { kind: 'ask', allowed: true }
    })

    await executeTool(tool, 'p1', { action: 'checkout', ref: 'main' })
    await executeTool(tool, 'p2', { action: 'checkout', ref: 'main', force: true })
    await executeTool(tool, 'p3', { action: 'branch', name: 'feat' }) // 建并切换
    await executeTool(tool, 'p4', { action: 'checkout', ref: 'main' })
    await executeTool(tool, 'p5', { action: 'branch', name: 'feat', delete: true })

    // 客体属性逐字段透传（gitAction / command / force / delete）
    expect(state.gitOps).toEqual([
      { gitAction: 'checkout', command: 'git checkout main', force: false, delete: false },
      { gitAction: 'checkout', command: 'git checkout --force main', force: true, delete: false },
      { gitAction: 'branch', command: 'git branch', force: false, delete: false },
      { gitAction: 'checkout', command: 'git checkout main', force: false, delete: false },
      { gitAction: 'branch', command: 'git branch -d feat', force: false, delete: true }
    ])
    // 弹窗只来自破坏性组合 —— git-safety 依据透传的 force/delete 判定
    expect(requests.map((r) => (r.kind === 'ask' ? r.command : r.kind))).toEqual([
      'git checkout --force main',
      'git branch -d feat'
    ])
  })

  it('GIT-13: 出厂（没有 git 策略）→ restore / checkout --force / branch -d 照样上报，但一张卡都不弹、照常执行', async () => {
    const wd = state.workingDirectory
    commitOnce(wd)
    nodeFs.writeFileSync(join(wd, 'a.txt'), 'uncommitted edit\n')

    const requestUserInput = vi.fn(
      async (): Promise<InputResponse> => ({ kind: 'ask', allowed: true })
    )
    const tool = makeTool(requestUserInput)

    await executeTool(tool, 'q1', { action: 'restore', paths: ['a.txt'] })
    expect(nodeFs.readFileSync(join(wd, 'a.txt'), 'utf8')).toBe('first\n')
    await executeTool(tool, 'q2', { action: 'branch', name: 'feat' })
    await executeTool(tool, 'q3', { action: 'checkout', ref: 'main', force: true })
    await executeTool(tool, 'q4', { action: 'branch', name: 'feat', delete: true })

    expect(state.gitOps.map((op) => op.gitAction)).toEqual([
      'restore',
      'branch',
      'checkout',
      'branch'
    ])
    expect(requestUserInput).not.toHaveBeenCalled()
    expect(execSync('git branch --list feat', { cwd: wd, encoding: 'utf8' })).toBe('')
  })
})

describe('桌面 makeDesktopResolveDir', () => {
  it('GIT-10: dir 在工作目录内 + mutates → 照样过路径写门（问不问由会话权限表定：工作目录那一行可写就不问）', async () => {
    const repo = join(state.workingDirectory, 'sub')
    nodeFs.mkdirSync(repo, { recursive: true })
    execSync('git init -b main', { cwd: repo, stdio: 'ignore' })
    nodeFs.writeFileSync(join(repo, 'a.txt'), 'hi\n')

    const tool = makeTool(async () => ({ kind: 'ask', allowed: true }))
    const out = await executeTool(tool, 'r1', { action: 'add', dir: 'sub', paths: ['a.txt'] })

    expect(textOf(out)).not.toContain('Error')
    // 相对 dir 归一到工作目录内的仓库，且暂存真的发生了
    expect(execSync('git diff --cached --name-only', { cwd: repo, encoding: 'utf8' })).toContain(
      'a.txt'
    )
    // 从前工作目录内直接放行、不看权限表；现在与文件工具同一条路（显示的是模型写的相对写法）
    expect(state.writeGuard).toEqual([{ path: repo, displayPath: 'sub' }])
    expect(state.readGuard).toEqual([])
  })

  it('GIT-10: dir 在工作目录外 + mutates → 走 assertWriteAllowed', async () => {
    const outside = makeRepo()
    nodeFs.writeFileSync(join(outside, 'a.txt'), 'hi\n')

    const tool = makeTool(async () => ({ kind: 'ask', allowed: true }))
    const out = await executeTool(tool, 'r2', { action: 'add', dir: outside, paths: ['a.txt'] })

    expect(textOf(out)).not.toContain('Error')
    expect(state.writeGuard).toEqual([{ path: outside, displayPath: outside }])
    expect(state.readGuard).toEqual([])
  })

  it('GIT-10: dir 在工作目录外 + 只读 action → 走 assertReadAllowed', async () => {
    const outside = makeRepo()

    const tool = makeTool(async () => ({ kind: 'ask', allowed: true }))
    await executeTool(tool, 'r3', { action: 'status', dir: outside })

    expect(state.readGuard).toEqual([{ path: outside, displayPath: outside }])
    expect(state.writeGuard).toEqual([])
  })
})

describe('桌面 git 的调用归属', () => {
  it('GIT-14: durable 的 taskId / conversationId 随 toolCallId 一起交给工作目录外的路径守卫与 enforceGitOp（P1-06）', async () => {
    const outside = makeRepo()
    nodeFs.writeFileSync(join(outside, 'a.txt'), 'hi\n')
    const tool = makeTool(async () => ({ kind: 'ask', allowed: true }))

    await invokeTool(
      tool,
      { action: 'add', dir: outside, paths: ['a.txt'] },
      { callId: 'call_0', taskId: 31, conversationId: 2 }
    )
    await invokeTool(tool, { action: 'status', dir: outside }, { callId: 'call_0', taskId: 32 })

    expect(state.owners).toEqual([
      { pep: 'write', toolCallId: 'call_0', taskId: 31, conversationId: 2 },
      { pep: 'gitOp', toolCallId: 'call_0', taskId: 31, conversationId: 2 },
      // invokeTool 缺省根对话（1）
      { pep: 'read', toolCallId: 'call_0', taskId: 32, conversationId: 1 },
      { pep: 'gitOp', toolCallId: 'call_0', taskId: 32, conversationId: 1 }
    ])
  })
})

describe('git 询问文案', () => {
  it('GIT-11: tool.gitAsk 的三个原因码在 en/zh/ja 三语齐全', () => {
    const locales: Record<string, { tool?: { gitAsk?: Record<string, string> } }> = {
      en,
      zh,
      ja
    }
    for (const [lang, dict] of Object.entries(locales)) {
      const keys = Object.keys(dict.tool?.gitAsk ?? {}).sort()
      expect({ lang, keys }).toEqual({
        lang,
        keys: ['createRepo', 'deleteBranch', 'discardChanges']
      })
    }
  })
})
