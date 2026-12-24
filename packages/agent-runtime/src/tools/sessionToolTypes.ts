/**
 * `session` 工具与它的宿主运行器之间共享的纯类型与常量。
 *
 * 工具（参数面、标题规则、幂等 memo、`<session>` 排版、`replay: 'safe'`）在 `./sessionTool.ts` 一份；
 * 子会话/跨会话驱动的准入与执行在宿主的 `SessionToolRunner` 实现里（桌面：`services/subSessionRunner.ts`）。
 * 这里的类型是桌面 `subSessionRunner.ts` 与 `sessionMove.ts` 原有定义的原样搬移 —— 桌面那两个文件从这里
 * 转出，既有引用（`import type { SubSessionInfo } from '.../subSessionRunner'`）一个都不用改。
 */
import type { OutlineQuery, OutlineResult } from '../outline/sessionOutline'
import type { PendingAskInfo, BackgroundTaskInfo } from './sessionToolText'

/** `wait-for-sessions` 的缺省上限（秒）。到点交回，不中止任何会话 */
export const DEFAULT_WAIT_TIMEOUT_SEC = 300
/** `wait-for-next-turn` 的缺省等待（秒）：等的是对方下一轮，可能要等它的后台工作很久 */
export const DEFAULT_FOLLOWING_TURN_TIMEOUT_SEC = 1800
/** 按日历列出会话时最多列多少条（再多就请调用方缩小日期范围） */
export const ACTIVE_LIST_MAX = 100

export interface ActiveSessionRow {
  id: string
  title: string
  /** 区间里最后一条用户条目的时刻（ISO） */
  lastActiveAt: string
  /** 绑定的 bot（对象 id，没有 id 时是名字）；不是 bot 会话为空串 */
  bot: string
  /** 区间里用户条目各是谁发的（来源种类，去重排序；旧行记作 `unknown`） */
  inputs: string[]
  relation?: 'sub-session'
  /** 就是调用方自己 */
  self?: boolean
}

export type SubSessionStatus = 'idle' | 'running' | 'waiting-input' | 'interrupted'

/** 目标会话与调用方的关系：调用方自己的子会话，或别的会话（交互要过授权） */
export type SessionRelation = 'sub-session' | 'other'

/** 落定的目标会话 */
export interface SessionTarget {
  id: string
  title: string
  relation: SessionRelation
}

/**
 * 与一条别的会话交互的授权 —— 工具层经安全模块（出厂的 ask-on-session-access）判定，必要时
 * 问人；不放行就抛错（文案原样给模型）。只对 `relation: 'other'` 调：自己的子会话不过这道门。
 */
export type AuthorizeSessionAccess = (
  target: SessionTarget,
  access: 'read' | 'write',
  ownTurn: boolean
) => Promise<void>

export interface SubSessionInfo {
  id: string
  title: string
  status: SubSessionStatus
  /** 与调用方的关系（子会话 / 别的会话） */
  relation: SessionRelation
  /** 别的会话在调用方权限表里的那一行（只有 list 给：read = 查看，write = 对话；没有行 = 只被允许过一次） */
  access?: 'read' | 'write'
  /** 本进程是否正在替父会话驱动它（用户自己在里面发消息时为 false，status 仍是 running） */
  driven: boolean
  updatedAt: number
  /** `waiting-input` 时它到底卡在什么问题上（待答询问的人读摘要） */
  blockedOn?: string[]
  /** 挂着的询问，完整的（§19.4）：选择题带问题与选项、能不能由父会话代答；权限卡只有摘要（只能转告） */
  pendingAsks?: PendingAskInfo[]
  /** 那条会话还在跑的后台任务（dev 服务器、派发出去的 agent…）：状态只说这一轮，`idle` 不等于那边什么都停了 */
  backgroundTasks?: BackgroundTaskInfo[]
  /** 父会话最近一次发进去的消息之后，用户自己在子会话里说过话（§19.7） */
  userIntervened?: boolean
}

/** 子会话这一轮答复的那几个字段（read / wait / 前台 prompt 共用） */
export interface AnswerFields {
  answer?: string
  isError?: boolean
}

export interface WaitOutcome {
  kind: 'settled' | 'asking' | 'blocked' | 'timeout' | 'aborted'
  results: Array<SubSessionInfo & AnswerFields>
}

/**
 * `prompt` / `answer` 的结果 —— **一律是回执**（§20：派活默认就是后台语义，要在这一轮里拿答复只有 `wait`）。
 * 'started' = 发出去了、在跑；'input' = 确认窗里子会话就停下来问了一句（`info.pendingAsks` 里是那几条询问）；
 * 'finished' = 崩溃之后重跑时那一轮早就落定了（没再发）。
 */
export interface PromptOutcome {
  kind: 'started' | 'input' | 'finished'
  id: string
  info?: SubSessionInfo
  userWords?: number
}

/**
 * 工具层消费的子会话运行器接口。桌面 `subSessionRunner` 在结构上直接满足它；iOS 以同一个接口接
 * `DurableSession` / `SessionHost` / 会话目录（工具层不出现任何第二套 action 分支或排版）。
 */
export interface SessionToolRunner {
  create(
    parentId: string,
    params: { title?: string; agentProfile?: string; id?: string }
  ): Promise<{ error: string } | { id: string; title: string }>

  prompt(params: {
    parentId: string
    childId: string
    message: string
    requestId?: string
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | PromptOutcome>

  answer(params: {
    parentId: string
    childId: string
    askId?: string
    selections?: readonly string[]
    message?: string
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | PromptOutcome>

  steer(params: {
    parentId: string
    childId: string
    message: string
    requestId: string
    authorize?: AuthorizeSessionAccess
  }): Promise<
    { error: string } | { id: string; title: string; earlier?: boolean; userWords?: number }
  >

  inspect(params: {
    parentId: string
    childId: string
    query: OutlineQuery
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | { info: SubSessionInfo; result: OutlineResult }>

  wait(params: {
    parentId: string
    childId?: string
    timeoutSeconds: number
    signal?: AbortSignal | undefined
    rerunTargets?: readonly string[]
    onTargets?: (targets: string[]) => Promise<void>
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | WaitOutcome>

  waitForFollowingTurn(params: {
    parentId: string
    childId: string
    timeoutSeconds: number
    signal?: AbortSignal | undefined
    authorize?: AuthorizeSessionAccess
  }): Promise<{ error: string } | WaitOutcome>

  list(parentId: string): { error: string } | { subSessions: SubSessionInfo[] }

  listActive(
    callerId: string,
    since: string,
    until: string | undefined,
    canRead: (target: { id: string; title: string }) => boolean
  ):
    | { error: string }
    | {
        since: string
        until: string
        rows: ActiveSessionRow[]
        hidden: number
        truncated: number
      }

  read(
    parentId: string,
    rawChildId: string,
    authorize?: AuthorizeSessionAccess
  ): Promise<{ error: string } | ({ info: SubSessionInfo } & AnswerFields)>

  stop(
    parentId: string,
    rawChildId: string,
    authorize?: AuthorizeSessionAccess
  ): Promise<{ error: string } | { stopped: boolean; id: string }>
}

// ─── move-session 端口类型（原桌面 services/sessionMove.ts 定义） ───────────────

export interface MoveProject {
  id: string
  name: string
  path: string
}

/** 能搬的一条（根会话） */
export interface MoveCandidate {
  id: string
  title: string
  /** 它现在所在的项目（项目行读不到时名字与目录是空串） */
  fromProject: MoveProject
  /** 跟着走的子会话 */
  children: string[]
}

/** 搬不了的一条；`reason` 是给模型看的一句话 */
export interface MoveRefusal {
  id: string
  title?: string
  reason: string
}

export interface SessionMovePlan {
  project: MoveProject
  candidates: MoveCandidate[]
  already: Array<{ id: string; title: string }>
  refused: MoveRefusal[]
}

export interface MovedSession {
  id: string
  title: string
  fromProject: string
  subSessions: number
  directoryChanged: boolean
  promptNotRebuilt: number
}

export interface SessionMoveOutcome {
  project: MoveProject
  moved: MovedSession[]
  already: Array<{ id: string; title: string }>
  refused: MoveRefusal[]
}
