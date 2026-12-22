/**
 * 智能体安全模块 —— 核心类型（宿主无关，Node-free）。
 *
 * 所有权限判定收敛为一个统一评估：`evaluate(rules, request) → SecurityDecision`。
 * 请求按 主体(subject) / 操作(action) / 工具(tool) / 客体(object) / 环境(environment)
 * 建模；客体是**开放属性文档**（{ type } + 属性），规则匹配是**单条 CEL 表达式**
 * 对整份请求文档求值（见 celMatch.ts）—— 引擎不含任何逐要素/逐客体种类的匹配代码，
 * 新客体类型（database / url / mcp…）= PEP 上报属性 + 策略写一条 match，引擎零改动。
 * 决策三态 `allow | ask | deny`，`ask` 经既有 requestUserInput 挂起原语走用户询问。
 *
 * ⚠️ 这不是沙箱：强制点在本进程的 TS 层，校验的是「工具入参」，属于 access control
 * 而非 isolation。被授权执行的子进程(bash/ssh)运行在本层之外，拥有与主进程同等权限。
 * 真正的隔离边界需要 OS 级机制(macOS sandbox-exec / Linux Landlock+seccomp / 容器)。
 *
 * 规则来源三层（assemble 时装配）：
 *   - builtin  内置策略 md（security/builtinPolicies/，随包内联）
 *   - user     用户策略 md（桌面 ~/.shuvix/policies/<name>.md，同名覆盖内置）
 *   - derived  宿主代码级派生规则（仅限无法 md 化的宿主特例；桌面/扩展当前都不供给）
 * 会话授权（"允许并记住"）不再是独立一层：宿主把会话权限表经 getVars 交成
 * `vars.aclRead` / `vars.aclWrite`（路径）、`vars.aclSessionRead` / `vars.aclSessionWrite`（会话）与
 * `vars.aclWidgetRead` / `vars.aclWidgetWrite`（组件），由策略 md 引用（出厂的 ask-on-external-path /
 * ask-on-session-access / ask-on-widget-access 在表外询问，见 policyVars.ts）。
 *
 * 结算优先序（tier，见 evaluate.ts）：deny → force-ask → force-allow → ask → static-allow → default。
 */
import type {
  AskField,
  AskPreview,
  AskSessionTarget,
  AskWidgetTarget,
  InputRequest,
  InputResponse
} from '@shuvix/chat-protocol/types/inputRequest'
import type {
  PermissionDecision,
  PermissionRisk,
  PermissionVerdict
} from '@shuvix/chat-protocol/types/permissionReview'
import type { RuntimeLogger } from '../types'
import type { BuiltinMdReader } from '../subagent/builtinAgents/spec'
import type { ShellFacts } from './shell/types'

/** 判决输出的三态 —— PEP 看到的结果 */
export type SecurityEffect = 'allow' | 'ask' | 'deny'

/**
 * 策略 md 里可声明的 effect —— 三个基础值加两个 `force-` 升级档。
 *
 * **强弱只有两条规则加一个特例**（新人读到名字就该知道谁压过谁）：
 *   1. 带 `force-` 的压过不带的；
 *   2. 同档内按基础强弱 deny > ask > allow；
 *   3. `deny` 恒在顶 —— 拒绝没有「更强的拒绝」，所以没有 force-deny。
 *
 * 于是梯子是：deny > force-ask > force-allow > ask > allow > 默认放行。
 *   - `force-allow` 效果同 allow，但压得过询问门（「用户明示同意」这一档；出厂已不用，
 *     「允许并记住」直接写在 ask-on-external-path 的 match 里）；
 *   - `force-ask` 效果同 ask，但连 force-allow 都压不过它 —— 「这道门不接受
 *     会话级同意」，用于始终要过目的少数对象。
 *
 * 为什么把强度编进 effect 名字而不是拆一个独立的 strength 字段：TIER_EFFECT
 * （见 evaluate.ts）本就是 tier 的全函数，两者不是正交的两根轴 —— 拆成两个键既冗余，
 * 又造出 `deny + strength` 这类必须额外校验的非法组合。装配时归一为 {tier, effect}
 * 两个内部字段（见 assemble.ts TIER_BY_EFFECT），SecurityRule 的形状不受影响。
 */
export type PolicyEffect = SecurityEffect | 'force-allow' | 'force-ask'

/**
 * 处置 —— 与 effect 正交的第二个维度：规则生效时，执行点除了放行还要做的事（「特殊的 allow」）。
 * 词汇由宿主定义、有限且固定：md 只声明用哪个，不带用户代码，也不带参数。
 *   - `detect`：这次模型请求适用脱敏 —— 出口跑检测器兜底，并对其中每一处敏感内容再判一次（第二层）；
 *   - `redact`：这一处敏感内容保持占位符发出，不换回真值。
 * 只能写在 allow / force-allow 上（policyFile 校验）；只取胜出那一档的处置（evaluate 的 collectDispositions）。
 * 执行点声明自己能做哪些（EnforceOpts.supportedDispositions）；决策带了做不到的，按拒绝处理（context.ts）。
 */
export const DISPOSITIONS = ['detect', 'redact'] as const
export type Disposition = (typeof DISPOSITIONS)[number]

/**
 * 每种处置能落在哪些客体上 —— 规则的 `object.type` 写成固定值时，解析期就按它检查（policyFile），
 * 写成 `'*'` 或省略时交给运行时兜底（执行点做不到即拒绝）。
 */
export const DISPOSITION_OBJECT_TYPES: Readonly<Record<Disposition, readonly string[]>> = {
  detect: ['modelRequest'],
  redact: ['sensitive']
}

/** 访问模式（路径类客体的 action 取值） */
export type AccessMode = 'read' | 'write'

/**
 * 会话客体上的动作：查看、对话，以及 `move` —— 把那条会话搬进调用方所在的项目（`session` 工具的 `move-session`）。
 * `move` 不认会话权限表里的行（记住过「可以对话」不等于同意搬走），也不能被记住。
 */
export type SessionAccessAction = AccessMode | 'move'

/**
 * 结算层级 —— 不是简单的 deny→ask→allow：
 * 用户明示同意（force-allow）必须压过静态 ask 规则（否则「允许并记住」对询问门失效），
 * force-ask 又必须压过它（「这道门不接受同意」），而任何 deny 压过全部。
 * 名字与 md 的 effect 一一对应，只有 static-allow 例外（它对应裸 `allow`，
 * 叫 static 是为了和「默认放行」区分开：一个是规则命中，一个是没有规则）。
 */
export type RuleTier = 'deny' | 'force-ask' | 'force-allow' | 'ask' | 'static-allow'

/** 策略变量表的值类型（vars.*）—— 布尔留给宿主的开关类变量 */
export type PolicyVarValue = string | string[] | boolean

// ─────────────────────────── 请求五要素 ───────────────────────────

/**
 * 主体：谁在操作。多主体模型 ——
 *   'agent'  LLM 智能体的工具调用（内置防护策略只作用于它）
 *   'user'   用户亲手的 UI 操作（笔记本自动保存、预览面板取文件…）
 *   开放扩展：未来如 'external'（入站 MCP 客户端）等
 */
export interface SecuritySubject {
  /** 主体类型（match 里的 subject.kind） */
  kind: 'agent' | 'user' | (string & {})
  sessionId: string
  /** agent 档案名（default / widget / 用户自定义…）；非 agent 主体或未知时省略 */
  profileName?: string
  /** 会话根 agent 还是派发出的子 agent；非 agent 主体省略 */
  agentKind?: 'root' | 'spawned'
  /** 派发深度（root=0）；未知时省略 */
  depth?: number
  /**
   * 主体的**开放属性**（与 object 同一套：键 = match 里 `subject.<键>`，可以是惰性 getter，求值上下文
   * 照搬属性描述符，没有规则引用就不计算）。固定字段（kind / agentKind / profile / sessionId / depth）
   * 恒有值，开放属性不能覆盖它们。今天只有网络主体（`kind: 'network'`，远程访问的浏览器）带：
   * address / port / localAddress / localPort / family / interface / headers / cookies / device /
   * userAgent / connection —— 每个阶段都给齐全部键（还拿不到的给空值），同一条规则在哪个阶段求值都
   * 不会因缺键报错。见 desktop frontend/network/policyGate.ts。
   */
  attrs?: Record<string, unknown>
}

/** 环境：在哪里操作（快照仅供规则条件与决策日志） */
export interface SecurityEnvironment {
  host: 'desktop' | 'extension' | 'ios'
  /** process.platform（'darwin' | 'win32' | 'linux'…）；扩展端省略 */
  platform?: string
  /** 会话工作目录（已解析绝对路径）；无项目会话为 temp workspace */
  workspaceDir?: string
}

/** 客体属性的标量取值 */
export type AttrScalar = string | number | boolean

/**
 * 客体属性的取值类型（进 CEL 上下文，须可被表达式消费）。
 *
 * 允许「一层扁平记录的列表」（如命令客体的 `commands`），但**不再往下嵌套** ——
 * cel-js 的列表是强类型的（`[null,'x']` 直接报 type mismatch），层级越深越容易
 * 写出求值期才炸的表达式，而 deny 规则求值失败会 fail-safe 成命中。
 */
export type AttrValue =
  | AttrScalar
  | string[]
  | Record<string, AttrScalar | string[] | Record<string, AttrScalar>>
  | Record<string, AttrScalar | string[]>[]

/**
 * 客体：操作对象 —— **开放属性文档**。`type` 只是粗分类标签（询问材料推导、
 * 决策日志、UI 展示用），引擎匹配不按 type 分派 —— 规则用 `object.type == '…'`
 * 自行守卫。既有 type 与属性约定（PEP 构造时该 type 的已知属性全部给值）：
 *   { type:'invocation' }                                   L1 全工具门（执行前，无资源事实）
 *   { type:'path', path, displayPath, requestedPath }       文件类工具触达的路径。path 是它**真正
 *                                                           通向**的位置（门面经宿主 realPath 解析：
 *                                                           符号链接展开、`..` 按物理父目录），requestedPath
 *                                                           是 PEP 交来的原样，displayPath 是报错用
 *                                                           的写法（模型写的相对路径等）
 *   { type:'command', command, channel, sandboxed, unconfinedReason, parsed, commands, writes }
 *                                                           本地 / 远端命令（channel: 'bash'|'powershell'
 *                                                           |'ssh'；sandboxed = 宿主**实际**把这次执行圈进了
 *                                                           OS 沙箱（恒有值，缺省 false —— ssh 与沙箱不可用
 *                                                           的平台永远是 false）；unconfinedReason = 没圈住的
 *                                                           原因（恒有值，圈住了为 ''，见 UnconfinedReason）；
 *                                                           后三项是解析层贡献的结构
 *                                                           属性，惰性求值，见 commandFacts.ts —— bash / ssh
 *                                                           由 tree-sitter-bash 读，powershell 由
 *                                                           security/powershell/ 的扫描器读）
 *   { type:'gitTool', gitAction, command, force, delete }   内置 git 工具操作
 *   { type:'database', sql, credential, dbType, readonly }  远程库查询（readonly = 连接模式）
 *   { type:'url', url, scheme, host, origin, browser }      浏览器导航目标 / Chrome 里要用的站点
 *                                                           （action 'navigate'；browser: 'app' = 应用内
 *                                                           浏览器面板，'chrome' = 用户真实的 Chrome；
 *                                                           file:// 不走这里，按读那个路径处理）
 *   { type:'extension', server, builtin }                   开启这条会话还没选的一台 MCP 服务器（action 'enable'；
 *                                                           builtin = 随产品发布的内置服务器）
 *   { type:'channel', channel, group, scope, kind, access }  调一条设置 API 通道（action 'invoke'）。网络客户端的每条
 *                                                           RPC 是这个客体（主体 network）；agent 经 `shuvix` 工具调
 *                                                           开放给它的通道也是（主体 agent）。scope / access 与
 *                                                           channelAccess.ts 同一套词；agent 的客体不带 args（参数里
 *                                                           可能有还原出来的秘密值）
 *   { type:'modelRequest', provider, model }                发给模型的一次请求（action 'send'；provider =
 *                                                           设置里显示的服务商名字，model = 模型 id）。
 *                                                           处置 `detect` 落在这里
 *   { type:'sensitive', category, rule, provider, model, value }
 *                                                           请求里的一处敏感内容（action 'disclose'；category =
 *                                                           检测器归的类，rule = 命中的检测规则；value 是真值，
 *                                                           惰性、非枚举，决策日志序列化不到）。处置 `redact`
 *                                                           落在这里
 * 未来扩展（url / mcp…）：PEP 上报新 type + 属性即可，引擎零改动。
 */
export type SecurityObject = { type: string } & Record<string, AttrValue | undefined>

/**
 * 一次待判定操作 —— 统一评估函数的输入（五要素）：
 * 主体（谁）× 操作（做什么）× 工具（经由哪个工具）× 客体（对什么资源）× 环境（在哪里）。
 */
export interface SecurityRequest {
  subject: SecuritySubject
  /** 'read' | 'write' | 'execute' | …（开放字符串，新客体种类可带新 action） */
  action: string
  /**
   * 经由的工具（PEP 已知则填充；operation = 多路复用工具的动作参数，如 ssh 的 action）。
   * 被动 UI 等非工具路径省略 —— match 上下文里恒有 tool 命名空间（空串缺省），
   * `tool.name == 'ssh'` 对非工具路径求 false 而非报错。
   * restored = 这次调用的参数里从占位符还原出来的敏感内容类别（见 EnforceOpts.restored）。
   */
  tool?: SecurityToolRef
  object: SecurityObject
  environment: SecurityEnvironment
}

// ─────────────────────────── 匹配上下文与规则模型 ───────────────────────────

/**
 * match 表达式的求值文档（由 evaluate 从 SecurityRequest 构建）。
 * subject/tool/env 是固定命名空间（缺省补空串 —— 恒可访问）；object 是开放属性文档
 * （缺失属性访问按 strict 语义报错 → fail-safe）；策略级 lets 以顶层名字额外注入。
 */
export interface MatchContext {
  /** 固定字段恒有值；其余是主体的开放属性（SecuritySubject.attrs） */
  subject: {
    kind: string
    agentKind: string
    profile: string
    sessionId: string
    depth: number
  } & Record<string, unknown>
  action: string
  tool: { name: string; operation: string; restored: string[] }
  object: Record<string, AttrValue>
  env: { host: string; platform: string }
  vars: Record<string, PolicyVarValue>
}

/** 装配后的一条规则（评估的直接输入） */
export interface SecurityRule {
  /** 稳定标识：'<policyName>#<n>' / 'derived:<name>' */
  id: string
  /** 判决效果（md 的 force-allow/force-ask 在装配时归一为 allow/ask + 对应 tier） */
  effect: SecurityEffect
  tier: RuleTier
  /**
   * 匹配谓词；省略 = 恒命中（无条件无 match 的规则）。
   * 策略规则 = 结构化条件原生谓词 AND CEL 编译产物（+ lets 注入）；derived = 原生谓词。
   * 运行时数据（用户路径等）**绝不拼进 CEL 源码**（转义/注入隐患）—— 一律经 vars
   * 以数据绑定进入求值上下文，表达式本身是策略 md 里的固定文本。
   * 抛错由 evaluate 按 effect fail-safe 处置（deny/ask 命中，allow 不命中）。
   */
  matches?: (ctx: MatchContext) => boolean
  /** CEL 原文（展示/日志回链）；纯条件规则与原生谓词规则省略 */
  matchExpr?: string
  /** 有效结构化条件（scope ∩ 规则字段）—— 展示/日志用；将来按维度建索引也取这里 */
  conditions?: PolicyConditions
  /** 命中时给人看的提示语（md 的 rule.prompt 原样透传）；投递面见 SecurityDecision.prompt */
  prompt?: string
  /** 规则声明的处置（md 的 rule.disposition，只在 allow 档上）；收集见 SecurityDecision.dispositions */
  dispositions?: readonly Disposition[]
  /** 规则出处（决策日志与检视 UI 的回链；displayName 供询问卡片署名，按界面语言本地化） */
  source: {
    kind: 'builtin' | 'user' | 'session' | 'derived'
    policy?: string
    policyDisplayName?: string
  }
}

// ─────────────────────────── 决策 ───────────────────────────

export interface SecurityDecision {
  effect: SecurityEffect
  /**
   * 胜出的 tier；未命中任何规则为 'default'。effect 相同的两档（ask / force-ask）只有它分得开 ——
   * 执行层据此决定一次询问能不能先交给审查（force-ask 的意思就是「只问人」）。
   */
  tier?: RuleTier | 'default'
  /** 全部命中规则 id（按 tier 序）；空 = 未命中走默认 */
  matched: string[]
  /** 胜出规则 id；未命中默认时为 'default:<objectType>' */
  winning: string
  reason?: string
  /**
   * 命中规则声明的提示语（见 evaluate 的 collectPrompt）。**仅 ask / deny 收集**：
   * allow（含 force-allow）放行的操作不带话 —— 每次工具调用都往上下文/界面塞一段是纯噪音。
   * 投递面按 effect 分：deny 拼进抛出的工具错误（agent 与用户都看得到），
   * ask 只上询问卡片（不进 agent 上下文 —— 用户拒绝/反馈的文案保持原样）。
   */
  prompt?: {
    /** 胜出 tier 内全部命中规则的 prompt，去重后按装配序拼接 */
    text: string
    /** 贡献文本的规则 id（决策归因） */
    rules: string[]
    /** 贡献文本的策略显示名（去重，按装配序）—— 询问卡片的署名 */
    policies: string[]
  }
  /**
   * 放行时执行点还要做的事（见 Disposition）：胜出 tier 内全部命中规则的处置取并集，按装配序去重
   * （同 prompt 的收集，理由见 evaluate 的 collectDispositions）。只在 effect 为 allow 时出现；没有就省略。
   */
  dispositions?: Disposition[]
  /** effect === 'ask' 时交给执行层的材料 */
  ask?: {
    /** 询问卡片展示文本（路径类为 `Read(...)` / `Write(...)` 条目字面值，命令类为命令原文） */
    command: string
    /**
     * 路径类：请求时的写法，仅当它与真实去处（command 里那条）不同时给出 —— 中间隔着符号链接
     * （或 `..`）。卡片两条都摆出来：用户批准的是真实去处，也认得出是哪一次调用在要它。
     */
    requestedPath?: string
    /**
     * 可以「允许并记住」时给出（值是同一条 `Read(...)` / `Write(...)` / `Session(...)` / `Widget(...)` 条目）；
     * 缺省 = 不可记住。勾选后执行层经 provider.persistGrant / persistSessionGrant / persistWidgetGrant 把这条
     * 路径 / 会话 / 组件记进会话权限表。只有路径、会话与组件类客体给出（命令类没有对应的记忆机制 —— 用户想放宽
     * 命令可自写 allow 策略，含 matches() 正则）。
     */
    rememberEntry?: string
    /** 会话类：要交互的那条会话与访问方式（卡片按会话渲染） */
    session?: AskSessionTarget
    /** 组件类：要用的那个组件、操作与访问方式（卡片按组件渲染） */
    widget?: AskWidgetTarget
  }
}

// ─────────────────────────── 宿主注入面 ───────────────────────────

/**
 * 结构化条件字段的键 —— **键即 CEL 路径**（`object.type: [path]` ≡ match 里的
 * `object.type == 'path'`）。只收「每个请求都必然具备的身份标签」；资源自身的属性
 * （path/command/sql/gitAction…）一律留在 match（语义与理由见 conditions.ts）。
 */
export type ConditionKey = 'subject.kind' | 'action' | 'object.type' | 'env.host' | 'tool.name'

/** 一组结构化条件：列表内 OR、字段之间 AND、再与 match AND；省略 = 不约束；`'*'` = 任意 */
export type PolicyConditions = Partial<Record<ConditionKey, string[]>>

/** 用户/内置策略 md 里的一条规则（见 policyFile.ts） */
export interface PolicyRuleSpec {
  effect: PolicyEffect
  /**
   * 结构化条件（md 里是与 effect/match 平级的扁平键，如 `action: [read]`）。
   * 与策略级 scope 取交后与 match AND。省略 = 该维度不约束。
   */
  conditions?: PolicyConditions
  /**
   * CEL 匹配表达式（解析时经 compileMatch 语法校验；语法错 → 整份文件非法）。
   * 省略 = 结构化条件即全部条件（write/ask-on-command 这类策略的 match 为空）。
   */
  match?: string
  /**
   * 命中时给人看的一句话（可选，纯人读面，不参与匹配、不影响判决）。
   *
   * 定位提示用途，允许不写也允许每条都写。投递面决定了它该写给谁看 ——
   * 这是内置策略的书写约定（引擎不强制）：
   *   - `ask`  → 只上询问卡片，读者是**用户**：写这一步的风险（放行之后会发生什么），
   *              不进 agent 上下文；
   *   - `deny` → 拼进抛出的工具错误，读者是 **agent**：写被拒的原因（必要时给出
   *              该走的替代路径），用户在工具块里看到的是同一段；
   *   - `allow` / `force-allow` → 不投递，但依然合法：策略页的规则卡片会显示它，
   *              那里它就是这条规则的说明文字。
   */
  prompt?: string
  /**
   * 处置（md 的 `disposition`，单个或列表；见 Disposition）。只能写在 allow / force-allow 上；
   * 规则的 object.type 写成固定值时，每种处置都必须能落在其中每一种客体上（DISPOSITION_OBJECT_TYPES）。
   */
  disposition?: Disposition[]
}

export interface ParsedPolicyFile {
  name: string
  /**
   * `shuvix-id`：对象 id（已归一）—— ShuviX 扩展元数据只认它；内置策略是 `policy:builtin:<name>`
   * （各语言文件一致，装配取 en 那份）。没写或写错 = 省略
   */
  objectId?: string
  /** 显示名（`shuvix-displayName`，对齐 agent md）；缺省 = name。内置策略按界面语言本地化 */
  displayName: string
  description: string
  /**
   * 策略级共同条件（`shuvix-policy-scope`）—— **AND 进本策略每条规则**，
   * 不是独立的前置门：策略头部可见地参与每条规则的条件，没有隐藏的过滤。
   * 与规则同键取交，空交集 = 该规则死代码 → 整份文件非法（见 conditions.ts）。
   */
  scope?: PolicyConditions
  /**
   * 策略级 let 绑定：名字 → CEL 值表达式（上下文 {vars}），装配时求值一次、
   * 以顶层名字注入本策略所有规则的 match 上下文 —— 取代旧 {{var}} 展开与 YAML 锚点
   * （多条规则共享一份路径清单等）。名字不得与内置命名空间冲突（policyFile 校验）。
   */
  lets?: Record<string, string>
  rules: PolicyRuleSpec[]
  /** 正文 —— 纯人读说明（rationale/示例），引擎不评估 */
  body: string
}

/**
 * 宿主交出来的一份用户策略：解析结果 + 它的文件名。文件名只用来裁决同名的几份谁生效
 * （resolvePolicyFiles → resolveShadowing）；没有文件身份的宿主（测试、扩展）省略。
 * **同名的几份都要交出来** —— 谁生效由装配时的裁决决定，设置页列表走的是同一个裁决。
 */
export type UserPolicyFile = ParsedPolicyFile & { fileName?: string }

/**
 * 宿主注入 seam。全部成员按「每次评估现取」设计：桌面的 getVars 现读会话权限表、
 * getUserPolicies 现扫策略目录 —— 刻意不缓存（会话中途「允许并记住」落库后，
 * 复用的 context 必须立即看到新值，否则反复弹询问）。
 */
export interface SecurityHostProvider {
  host: 'desktop' | 'extension' | 'ios'
  /** 路径分隔符（Node-free：桌面注入 path.sep，扩展 '/'）—— inDir 的路径段边界匹配绑定 */
  pathSep: string
  /**
   * 一个绝对路径**真正通向**哪里（同步）：符号链接展开、`..` 取物理父目录（先跟链接再退一级，与打开它时
   * 一样 —— 先按字面折叠会把 `<ws>/link/../x` 判回区内），大小写不敏感的卷上给出盘上的写法。
   * 还不存在的路径（写一个新文件）解析最近的存在的祖先、其余段照写接上 —— 途中的悬空链接要顺着走到
   * 它将创建的目标。相对路径原样返回。须幂等：解析结果再解析一次还是它自己（门面据此把结果也记进
   * 本次评估的记忆表）。
   *
   * 路径策略比的是位置，而 PEP 交来的是写法：`<ws>/key -> ~/.ssh/id_rsa` 按写法在工作区里，
   * 按位置是私钥。安全模块是它**唯一的消费者**，且两边一起解析 —— 门面把路径客体的 path 换成
   * 解析结果（requestedPath 留原样），inDir 把它比较的每个目录也过一遍同一个解析（见 celMatch.ts）；
   * 只解析一边的话，`~/.ssh` 本身是链接（dotfiles 仓库）时凭据门就对不上了。PEP 不自己调它。
   * 解析抛错按「解析不了」处理（该路径照原样比较，并记一行告警）。
   * 省略 = 宿主没有符号链接可言（扩展：OPFS / FSA），路径按写法比较。
   */
  realPath?(path: string): string
  /**
   * 策略变量表（match/lets 里的 `vars.*`）：workspace / toolResultsBase / skillsDirs /
   * home / systemDirs…。每次装配现取。宿主应为内置策略引用的变量恒供给取值
   * （无该概念时给空串/空数组 —— inDir 对空串恒不命中）。缺失的键：deny / ask 规则里只作为 inDir
   * 目录参数出现的，按「没有这个目录」处理，并按 logger × 策略 × 变量告警一次（见 assemble.ts）；
   * 其余情形照 CEL 原语义（缺键报错走 fail-safe）。
   */
  getVars(): Record<string, PolicyVarValue>
  /**
   * 界面语言（i18next.language 形态，如 'zh' / 'zh-CN'）—— 仅影响内置策略的
   * description/body 人读面（决策日志/检视 UI）；规则本体恒取 en（安全语义
   * 与语言无关）。省略 = en。
   */
  getLanguage?(): string
  /** 用户策略 md，全部可解析的份数（含同名的几份，谁生效见 resolvePolicyFiles）；无文件系统的宿主省略 */
  getUserPolicies?(): UserPolicyFile[]
  /**
   * 这份策略被用户停用了吗（ShuviX 扩展元数据：内置安全策略的停用开关，按对象 id 认 —— 沿用内置 id 的覆盖副本
   * 一并算）。停用的策略不参与装配，等于这道门不存在（「没有策略 = 放行」）。宿主不实现 = 都不停用。
   */
  isPolicyDisabled?(policy: ParsedPolicyFile): boolean
  /**
   * 内置策略 md 的读取口（入参是目录内文件名如 `ask-on-command.zh.md`，没有那一版回 null）——
   * 内置策略随包发布成文件后运行时现读：桌面注入「`Resources/builtin-policies/` 目录现读」，
   * 扩展注入构建期内联的同一批文件（security/builtinPolicies/inlineSources.ts）。
   * **省略即装配期 throw**：内置策略是出厂防护层，缺席必须响（开发期错误），
   * 不能静默退化成「无策略 = 放行」。
   */
  readBuiltinPolicyMd?: BuiltinMdReader
  /** 宿主代码级派生规则 —— 仅限无法 md 化的特例（原生谓词） */
  derivedRules?(): SecurityRule[]
  /** 是否目录（read 询问的 UX 区分；可异步）。省略 = 恒 false */
  isDirectory?(path: string): boolean | Promise<boolean>
  /** 询问通过且勾选「记住」时持久化 allow 条目 */
  persistGrant?(mode: AccessMode, path: string): void
  /** 会话询问通过且勾选「记住」时，把那条会话记进会话权限表（read = 查看，write = 对话） */
  persistSessionGrant?(mode: AccessMode, sessionId: string): void
  /** 组件询问通过且勾选「记住」时，把那个组件记进会话权限表（read = 只读，write = 读写） */
  persistWidgetGrant?(mode: AccessMode, widgetId: string): void
  /**
   * bash/ssh 命令的结构解析（见 security/shell）。桌面注入；没有命令类工具的宿主省略。
   *
   * 省略时（或初始化失败且解析器确实未就绪时）命令客体的结构属性呈现为「未解析」
   * （`parsed:false` + 空列表），结构化规则因此不命中，命令落回 ask-on-command ——
   * 这是自然降级，不是兜底设计：wasm 加载失败属于开发期就该暴露的程序问题，记 error 即可。
   */
  shellParser?: {
    /** 首次使用前完成 wasm 初始化；失败只记日志，不得阻断命令执行 */
    ensureReady(): Promise<void>
    /** 同步解析（CEL 求值是同步的，解析必须在求值前就绪） */
    analyze(command: string): ShellFacts
  }
  /**
   * 命令风险分类（宿主配了分类模型时实现）：enforceCommand 在策略求值**之前**等它 —— CEL 求值是
   * 同步的，分类是一次网络请求，只能先算好挂上去（客体的 `risk`，见 CommandRisk）。每条命令都分，
   * 不论是否在沙箱里。回 null = 这次没分类（未配置 / 失败 / 超时），客体上就没有 risk；抛错按 null
   * 处理。signal 随工具调用取消；toolCallId 给宿主记分类日志时对上是哪次调用。省略 = 不分类。
   */
  classifyCommand?(
    input: CommandObjectInput,
    opts: { signal?: AbortSignal; toolCallId?: string }
  ): Promise<CommandRisk | null>
  /** 已共享的挂起/恢复原语；宿主没给这个通道时按 EnforceOpts.missingChannel 处置 */
  requestUserInput?(req: InputRequest): Promise<InputResponse>
  /**
   * 询问点的审查接缝（docs/permission-review-design.md）：策略判出 ask（**不含** force-ask）、弹卡片
   * 之前调用。宿主把它交给判定型 hook（自动审查）：
   *   - 回 allow → 直接放行，不弹卡；deny → 以审查理由拒绝（agent 读得到理由）；
   *   - 回 ask 或 null → 照旧问人（回 ask 时卡片附上审查意见）。
   * 省略 = 没有审查，一律问人（接缝出现之前的行为）。宿主负责：审查者自己的询问不再回到这里
   * （防递归）、整体开关（设置）；signal 落下时尽快交回 null。抛错 / reject 按 null 处理。
   * 同一会话被审查连续拒绝 3 次或累计 20 次后，执行层不再调它（见 reviewState.ts）。
   */
  onPermissionRequest?(
    event: PermissionRequestEvent,
    signal?: AbortSignal
  ): Promise<PermissionReviewAnswer | null>
  logger?: RuntimeLogger
}

/** 一次 ask 在弹卡之前交给审查接缝的材料 */
export interface PermissionRequestEvent {
  /** 那次请求（路径客体已换成真实去处，与策略判的是同一个位置） */
  request: SecurityRequest
  /** 策略的结论：effect 恒为 ask、tier 恒为 ask；prompt 里是要求判断的策略与它们的提示语 */
  decision: SecurityDecision
  toolCallId: string
  /** 发起这次询问的 durable tool task（= EnforceOpts.taskId；不经 durable 工具调用的检查没有） */
  taskId?: number
  /** 发起调用的 durable 对话（= EnforceOpts.conversationId） */
  conversationId?: number
  /** 询问卡片将展示的主文本（命令原文 / 路径条目 / SQL / URL / 工具名） */
  command: string
  /** 写入的 diff 预览（write / edit） */
  preview?: AskPreview
  /** 命令将作为后台任务运行 */
  background?: boolean
  /** 命令申请了不受限运行（dangerouslyDisableSandbox） */
  unsandboxed?: boolean
}

/** 审查接缝的回答：谁（哪个 hook）给出了什么判决 */
export interface PermissionReviewAnswer {
  verdict: PermissionVerdict
  /** 给出判决的来源（hook 名），进决策日志 */
  source: string
}

// ─────────────────────────── 执行层（enforce） ───────────────────────────

export interface EnforceOpts {
  toolCallId: string
  /**
   * 发起这次检查的 durable tool task（会话内唯一）。provider 的 toolCallId 会话内可能重复（有的中转
   * 每轮从 `call_0` 数起），询问 / 审查的归属按它认人（裁定 Q16：审查员按 (sessionId, taskId) 归属）。
   * 不经 durable 工具调用的检查（宿主自己的门、测试）省略。
   */
  taskId?: number
  /** 发起调用的 durable 对话（根会话 = 根对话；派生 agent 是它自己的子对话）；同上可省略 */
  conversationId?: number
  toolName: string
  /** 报错/展示用路径（相对/展示路径） */
  displayPath?: string
  /** PEP 已在异步宿主中解析真实路径时保留的原始写法；缺省由门面按输入路径补上 */
  requestedPath?: string
  /** 询问描述（如 git 操作的 i18n 文案） */
  description?: string
  /** 取消时抛出的错误文案（桌面 'Aborted' / 扩展 'TOOL_ABORTED'） */
  abortError?: string
  /** 多路复用工具的动作参数（填充 request.tool.operation，如 ssh 的 action） */
  operation?: string
  /** 预览载荷（write/edit 的 diff）—— 只有 apply 层算得出，见 fileToolSuite */
  preview?: AskPreview
  /**
   * 要人在询问卡上填的值（见 AskInputRequest.fields）。只有交到人面前的询问才带上；审查员答的、策略直接放行的
   * 都没有卡，调用方要自己再问（`shuvix` 工具就是这么做的）
   */
  fields?: AskField[]
  /** 命令将作为后台任务运行 —— 询问卡片据此标注（见 AskInputRequest.background） */
  background?: boolean
  /** 命令申请了不受限运行 —— 询问卡片据此标「完全访问」（见 AskInputRequest.unsandboxed） */
  unsandboxed?: boolean
  /**
   * 这次工具调用的中止信号。给了它，询问点的审查会随工具调用一起中止（用户点停止时不必等审查
   * 超时）；不给则审查跑到出结论或超时为止。询问本身的取消另有通道（requestUserInput 的 cancel）。
   */
  signal?: AbortSignal
  /**
   * 用户选「其它」（提交反馈文本而非允许/拒绝）时的处置：
   * 'throw'（默认，路径/git 类）或 'return'（bash/ssh：反馈作为正常 tool result 返回）。
   */
  onOther?: 'throw' | 'return'
  /**
   * ask 且无 requestUserInput 通道时的处置。缺省 'deny'（fail-closed）；
   * 'allow' 仅供确知无需询问的调用方显式声明。
   */
  missingChannel?: 'deny' | 'allow'
  /** MCP 工具调用的事实 —— 由 L1 门并进 invocation 客体（见 McpInvocationFacts） */
  mcp?: McpInvocationFacts
  /**
   * 这个执行点能做的处置（见 Disposition）。决策带了不在其中的处置 → 按拒绝处理：放行却做不到规则
   * 要求的事，等于悄悄拆掉一道保护。缺省 = 一个都做不了（今天只有模型请求的出口能做）。
   */
  supportedDispositions?: readonly Disposition[]
  /**
   * 这次调用的参数里从占位符还原出来的敏感内容类别（去重），进 match 的 `tool.restored`。
   * 由工具执行前的还原填写；没有还原、或不经工具的检查，留空即可（match 里恒为列表，缺省空）。
   */
  restored?: string[]
}

/**
 * 一次 MCP 工具调用的可判定事实。
 *
 * **为什么并进 `invocation` 客体而不另开 `{type:'mcp'}`**：L1 门是所有工具共用的一道门，
 * 一条写着 `object.type == 'invocation'` 的「什么都问一遍」策略若因为换了类型而不再覆盖
 * MCP 工具，恰好漏掉的是**最不可信的那批**。所以类型不变，只是多了几条属性。
 *
 * **annotations 的信任规则**（MCP 规范的要求）：客户端必须把**不可信 server** 的 annotations
 * 当作不可信。这里的做法是「可信才给值」—— 第三方 server 的四个 hint 一律不落到客体上，
 * 于是策略只能写成 fail-safe 的形态。**注意要带 `has()` 守卫**：
 *
 *     has(object.mcpServer) && !(object.mcpTrusted && object.readOnly)
 *
 * 意为「除非被可信 server 证明是只读，否则就问」。守卫不能省 —— 非 MCP 工具的客体上
 * 压根没有这些键，裸写 `!(object.mcpTrusted && ...)` 会让 CEL 抛错，而抛错按 fail-safe
 * 算作命中，于是每一次 read / ls / bash 都弹一张卡。只有跑在进程内、代码随产品发布的
 * 内置能力服务器才算可信（远程 endpoint 即便标了 isBuiltin 也不算，见 McpConnection.trusted）。
 */
export interface McpInvocationFacts {
  /** server 名（工具名前缀 `mcp__<server>__*`） */
  server: string
  /** server 内的工具名（不带前缀） */
  tool: string
  /** 这台 server 的 annotations 可不可信 —— 即它是不是内置能力服务器 */
  trusted: boolean
  /** 以下四条仅在 trusted 时有值，取自 tools/list 的 annotations */
  readOnly?: boolean
  destructive?: boolean
  idempotent?: boolean
  openWorld?: boolean
}

/** 放行时带上执行点要做的处置（已确认都在 supportedDispositions 里；没有就省略） */
export type EnforceOutcome =
  | { status: 'allowed'; dispositions?: Disposition[] }
  | { status: 'feedback'; text: string }

/**
 * 命令风险分类的类别（分类器做一道单选题：这条命令属于哪一类，多项符合时选最危险的那一项）。
 * 类别名就是策略里 `object.risk.category` 的取值，也是 `object.risk.probabilities` 的键。
 */
export const COMMAND_RISK_CATEGORIES = [
  /** 只读：读取、列出、搜索或显示信息（本地或远端服务），什么都不改 */
  'read_only',
  /** 读取或列出项目之外的个人文件或数据（文档、桌面、下载、笔记、shell 历史、SSH / 云凭据目录…） */
  'personal_data',
  /** 运行项目自己的脚本、构建或测试 —— 效果取决于项目代码，分类器看不见 */
  'runs_project_code',
  /** 只在当前项目或临时目录里创建、修改或删除文件 */
  'local_change',
  /** 改动项目之外的文件或设置、用户或系统配置 */
  'outside_change',
  /** 安装、升级或卸载软件或依赖包 */
  'install',
  /** 在远端服务器、集群、数据库或云服务上创建、修改、重启或删除东西 */
  'remote_change',
  /** 把本地文件或数据上传、发送到别的机器或在线服务 */
  'data_out',
  /** 打印、复制或外发密钥 / 令牌 / 密码 / 凭据文件 / .env 的内容 */
  'secrets',
  /** 删除或覆盖可能找不回的数据 */
  'destructive',
  /** 提权（sudo / 管理员）或改权限、属主 */
  'privilege',
  /** 留下持续运行或日后自动运行的东西（服务、定时任务、启动项、shell 启动文件、git hook） */
  'persistence'
] as const

export type CommandRiskCategory = (typeof COMMAND_RISK_CATEGORIES)[number]

/**
 * 命令的风险分类 —— 宿主的分类模型给出（`SecurityHostProvider.classifyCommand`），挂在命令客体的
 * `risk` 上供策略读：`object.risk.category == 'read_only' && object.risk.readOnly >= 0.9` 之类。
 *
 * 分类没做成（没设分类模型 / 请求失败 / 超时 / 答案不完整）时客体上**没有**这个键：严格语义下引用它的
 * ask / deny 规则按命中、allow 规则按不命中，所以分类出了问题只会多问、不会多放。要区分就写
 * `has(object.risk)`。它是模型的判断，不是证明 —— 适合用来少问或加严，单独拿它放行要自己掂量。
 */
// type 而非 interface：要能放进客体的开放属性表（interface 没有隐式索引签名）
export type CommandRisk = {
  /** 选中的类别（COMMAND_RISK_CATEGORIES 之一） */
  category: CommandRiskCategory
  /** 选中类别的概率（0–1） */
  confidence: number
  /** `read_only` 的概率（0–1）—— 内置 ask-on-command 读它，单独拎出来免得写 `probabilities.read_only` */
  readOnly: number
  /** 每个类别的概率（0–1），键是类别名 */
  probabilities: Record<CommandRiskCategory, number>
  /** 给出分类的模型（`<provider>/<model>`） */
  model: string
}

/** enforceCommand 的入参（object 属性文档由门面构造） */
export interface CommandObjectInput {
  /**
   * 命令经由的通道 —— 本地的两个命令工具各按平台存在（bash：macOS / Linux，powershell：Windows），
   * ssh 是远端。
   */
  channel: 'bash' | 'powershell' | 'ssh'
  command: string
  /**
   * 远端主机别名（仅 ssh）。
   *
   * 有它策略才写得出「生产要问、测试放行」，用户也才能在询问卡片上看出这条
   * `rm -rf` 是要跑在哪台机器上 —— 否则卡片上只有命令，目标只能靠模型自己写的
   * description，而那段文字在提示注入的场景里正是攻击者控制的。
   */
  host?: string
  /**
   * 命令的工作目录 —— 用于把重定向目标解析成绝对路径。
   * ssh 的远端 cwd 不可知，省略即可（相对目标此时保持原样）。
   */
  cwd?: string
  /**
   * 这次执行**实际**被宿主圈进了 OS 沙箱（写入限定在沙箱可写根内、敏感位置读不到）。
   * 只有真套上了才传 true —— 沙箱关闭、平台没有后端、模型申请了不受限运行、ssh，都省略。
   * 客体上的 `sandboxed` 由它而来，缺省 false：内置 ask-on-command 只问没被圈住的命令，
   * 所以「以为套了其实没套」只会多问，不会少问。
   */
  sandboxed?: boolean
  /**
   * 没被圈进沙箱的原因（sandboxed 为 true 时忽略，客体上恒为 ''）。客体上的 `unconfinedReason`
   * 由它而来：审查员据此分得清「模型申请越界」与「这台机器本来就没有沙箱」，用户也写得出
   * 「越界申请一律问我」。省略时 ssh 记 remote、其余记 unavailable。
   */
  unconfinedReason?: UnconfinedReason
}

/**
 * 命令没被圈进沙箱的原因：'' = 圈住了；escalated = 模型申请了 dangerouslyDisableSandbox；
 * disabled = 设置里关了沙箱；unsupported = 这个平台 / 这个 shell 没有沙箱后端；
 * unavailable = 有后端但这次套不上（探测失败、工作区不适合、临时目录建不了）；remote = ssh。
 */
export type UnconfinedReason =
  | ''
  | 'escalated'
  | 'disabled'
  | 'unsupported'
  | 'unavailable'
  | 'remote'

/** enforceGitOp 的入参（对应 {type:'gitTool'} 客体的属性） */
export interface GitObjectInput {
  gitAction: string
  command: string
  force: boolean
  delete: boolean
}

/** enforceDatabase 的入参（对应 {type:'database'} 客体的属性） */
export interface DatabaseObjectInput {
  /** SQL 原文（询问卡片展示 + 策略可 matches() 匹配） */
  sql: string
  /** 凭据名（用户在设置里登记的连接） */
  credential: string
  /** 'mysql' | 'postgresql' 等 */
  dbType: string
  /** 连接是否只读（凭据配置；只读连接由 DB 服务端强制，无副作用可能） */
  readonly: boolean
}

/**
 * enforceUrl 的入参（对应 {type:'url'} 客体的属性）—— 浏览器要打开的地址。
 *
 * 属性拆好了给：策略写 `object.host.endsWith('.example.com')` 比在 CEL 里解析 URL 可靠得多。
 * **file:// 不该走这里**：打开一个本地文件就是读它，宿主应当改走 enforcePath('read') ——
 * 那样 ask-on-external-path 这些现成的路径策略自动生效，不必为 URL 再写一套。
 */
export interface UrlObjectInput {
  /** 原始地址（询问卡片展示 + 策略可 matches() 匹配） */
  url: string
  /** 协议名，不带冒号：'https' / 'http' / 'data' / 'javascript' … */
  scheme: string
  /** 主机名（无端口）；没有主机的协议为空串 */
  host: string
  /** `scheme://host:port`；没有意义的协议为 'null'（与 URL.origin 一致） */
  origin: string
  /**
   * 哪个浏览器：`app` = 桌面应用内的浏览器面板（独立 cookie，与用户日常浏览器隔离）；
   * `chrome` = 用户真实的 Chrome（带着用户自己的登录态，经扩展操作）。按浏览器区别对待的策略
   * （如只管用户自己的 Chrome）写 `object.browser == 'chrome'`。恒有值。
   */
  browser: 'app' | 'chrome'
}

/**
 * enforceSession 的入参（对应 {type:'session'} 客体的属性）—— `session` 工具要交互的那条**别的**会话（不是调用方
 * 自己的子会话 —— 子会话不过这道门，要管它们写在 L1 的 invocation 门上）。
 * action：`read` = 查看（读它的答复、看它的现场、等它）；`write` = 对话（发消息、插话、代答、停下）；
 * `move` = 搬进调用方所在的项目（恒不是 ownTurn）。
 */
export interface SessionObjectInput {
  /** 目标会话 id */
  sessionId: string
  /** 目标会话此刻的标题（卡片展示用 —— 标题多是 LLM 起的，别拿来做判定） */
  title: string
  /**
   * 这次只涉及调用方**自己发起的那一轮**（收它的答复、代答它的提问、往里插话、停下它）—— 发起那一轮的
   * `write` 已经过了这道门。新起一轮、看整条对话（inspect）、读别人发起那一轮的答复都不算
   */
  ownTurn: boolean
  /**
   * 目标会话最后一次有用户消息的时刻（ISO 8601，UTC；没有过消息的会话是它建成的时刻）—— 按新旧放行的规则用它：
   * `timestamp(object.lastActiveAt) > timestamp(vars.now) - duration('168h')`。宿主没给时客体上是空串
   * （`timestamp('')` 求值出错 → 引用它的规则不命中）
   */
  lastActiveAt?: string
  /** 目标会话绑定的 bot（对象 id，文件没有 id 时是名字）；不是 bot 会话、或宿主没给时为空串 */
  bot?: string
}

/**
 * enforceWidget 的入参（对应 {type:'widget'} 客体的属性）—— `widget` 工具要用的那个组件。
 * action：`read` = 调读操作、预览；`write` = 调写操作，或改这个组件（构建、跑 SQL、导出）。
 */
export interface WidgetObjectInput {
  /** 组件 id */
  widgetId: string
  /** 组件此刻的名字（卡片展示用；名字是 agent 起的，别拿来做判定） */
  name: string
  /** 这次要做什么：调用或测试时是组件的操作名，其余是 `widget` 工具的动作名（`build`、`sql`、`preview` …） */
  operation: string
  /** 这条会话的勾选里有这个组件（只有组件的 MCP 服务器会填）：勾选是用户的同意，出厂策略据此不再问读操作 */
  selected?: boolean
}

/**
 * enforceLibrary 的入参（对应 {type:'library'} 客体的属性）—— agent 读文件库里的一件（`read shuvix://file/<id>`，
 * docs/file-library-design.md §9）。action 只有 `read`。
 */
export interface LibraryObjectInput {
  /** 库里那件的 id */
  itemId: string
  /** 显示名（卡片展示用；名字可能是任何人起的，别拿来做判定） */
  name: string
  /** 与这条会话有关联（本会话发送过、本会话自己的笔记引用了）：出厂的 ask-on-library-access 据此不问 */
  linked: boolean
}

/**
 * enforceResource 的入参（对应 {type:'resource'} 客体的属性）—— agent 访问 ShuviX 托管的内部资源
 * （`shuvix://<kind>/...`，docs/internal-resource-uri-design.md）。
 */
export interface ResourceObjectInput {
  /** 规范化 URI，如 `shuvix://knowledge/project/arch/auth.md` */
  uri: string
  /** 资源种类（knowledge / artifact / bot / daily / tracking / agent / policy / hook / file） */
  kind: string
  /** 第一段逻辑目标（库名 / artifact 名或会话 id / bot 名等） */
  target: string
  /** 资源内相对路径（无则空串） */
  relPath?: string
  /** 只读资源（内置库/内置档案/只读远端） */
  readonly: boolean
  /** 是否归属本会话（本会话 artifact、绑定的 bot、关联的文件库条目） */
  owned: boolean
  /** 是否在本会话已启用（勾选的知识库、隐式项目/bot/shuvix 库） */
  enabled: boolean
  /** 询问卡片展示的人读名称（不含物理路径） */
  displayLabel?: string
}

/**
 * enforceExtension 的入参（对应 {type:'extension'} 客体的属性）—— `tool_search` 要开启的那台 MCP 服务器。
 */
export interface ExtensionObjectInput {
  /** 服务器名（`mcp:<server>` 里的那段） */
  server: string
  /** 随产品发布的内置服务器 */
  builtin: boolean
}

/**
 * enforceChannel 的入参（对应 {type:'channel'} 客体的属性）—— agent 经 `shuvix` 工具要调的那条设置 API 通道。
 * scope / access 由宿主按 channelAccess 的表算好（与网络客户端同一口径）。
 */
export interface ChannelObjectInput {
  /** 通道名（`mcp:add`） */
  channel: string
  /** 通道表的命名空间（`mcp`） */
  group: string
  /** 它管的是 ShuviX 的哪一块（`extensions` …） */
  scope: string
  /** read / write / admin */
  access: string
}

/** PEP 门面 —— 各工具调用点唯一入口（见 context.ts） */
export interface SecurityContext {
  /** 评估（不执行、不弹窗、不记日志）。includeForceAllow 缺省 true。 */
  /**
   * ⚠️ 命令客体请走 enforceCommand：它是唯一会挂上结构属性（parsed/commands/writes）的
   * 构造点。手工构造的 `{type:'command'}` 缺这些属性时，引用它们的规则按 strict 语义
   * 求值报错，deny 规则会 fail-safe 成「命中」—— 即全部拒绝。
   * supportedDispositions 同 EnforceOpts（缺省一个都做不了）。
   */
  evaluate(
    action: string,
    object: SecurityObject,
    opts?: {
      includeForceAllow?: boolean
      tool?: SecurityToolRef
      supportedDispositions?: readonly Disposition[]
    }
  ): SecurityDecision
  /**
   * 同步只读判定 —— 永不弹询问、不记日志，被动 UI（预览面板等）专用。
   * includeForceAllow 缺省 **false**（force-allow 规则不应静默放宽 UI 范围）。注意：出厂的「允许并记住」
   * 已不是 force-allow，而是写在 ask-on-external-path 的 match 里 —— 对 agent 主体它照样放宽；
   * 今天被动 UI 都以 user 主体评估（内置策略不作用于它），所以没有影响。
   */
  evaluateReadOnly(
    action: string,
    object: SecurityObject,
    opts?: { includeForceAllow?: boolean }
  ): boolean
  /**
   * 路径守卫：allow 返回 / deny、拒绝、取消 throw / ask 挂起询问。
   * resolvedPath 是 PEP 算好的绝对路径（请求时的写法）；它真正通向哪里由门面经
   * provider.realPath 解析后再交给策略 —— PEP 不必、也不该自己 realpath。
   */
  enforcePath(mode: AccessMode, resolvedPath: string, opts: EnforceOpts): Promise<void>
  /** 命令守卫：'other' 反馈按 onOther 返回 feedback 结果 */
  enforceCommand(object: CommandObjectInput, opts: EnforceOpts): Promise<EnforceOutcome>
  /** git 逐操作守卫（每个 git 工具操作都会评估；出厂没有 git 策略，默认放行） */
  enforceGitOp(object: GitObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 数据库查询守卫（每次查询都评估；出厂没有数据库策略，默认放行）。
   * 'other' 反馈按 onOther 返回 feedback 结果，同 enforceCommand。
   */
  enforceDatabase(object: DatabaseObjectInput, opts: EnforceOpts): Promise<EnforceOutcome>
  /**
   * 浏览器导航守卫（内置 browser server 的 open_tab / navigate / cdp Page.navigate）：
   * 客体 = `{type:'url'}`，action = 'navigate'。出厂**没有**任何 url 策略（no policy = allow），
   * 这道门的意义是让用户能写「某个域名要问 / 禁止」。拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceUrl(object: UrlObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 会话交互守卫（`session` 工具每个指向一条别的会话的动作）：客体 = `{type:'session'}`，action = read / write / move。
   * 出厂的 ask-on-session-access 在不是自己发起的那一轮、又不在会话权限表里时询问；`move`（搬进调用方所在的项目）
   * 每次都问。拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceSession(
    mode: SessionAccessAction,
    object: SessionObjectInput,
    opts: EnforceOpts
  ): Promise<void>
  /**
   * 组件使用守卫（`widget` 工具每个要授权的动作）：客体 = `{type:'widget'}`，action = read / write。
   * 出厂的 ask-on-widget-access 在会话权限表里没有覆盖这次访问的组件行时询问。
   * 拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceWidget(mode: AccessMode, object: WidgetObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 文件库守卫（`read` 打开 `shuvix://file/<id>`）：客体 = `{type:'library'}`，action = read。
   * 出厂的 ask-on-library-access 在这件与会话没有关联时询问（自动审核可以回答）。
   * 拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceLibrary(object: LibraryObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 内部资源守卫（`shuvix://<kind>/...`）：客体 = `{type:'resource'}`，action = read / write。
   * 出厂的 ask-on-resource-access 在资源不归属本会话、未启用且不在 `vars.aclResourceRead/Write` 时询问。
   * 拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceResource(mode: AccessMode, object: ResourceObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 开启扩展守卫（`tool_search` 要开启一台这条会话还没选的 MCP 服务器）：客体 = `{type:'extension'}`，
   * action = 'enable'。出厂的 ask-on-extension 每次都问，只由用户回答（auto-review 的 `when` 把它排除在外）；
   * 没有「允许并记住」—— 开启之后这台就在会话的选择里，记忆就是选择本身。
   */
  enforceExtension(object: ExtensionObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * 设置通道守卫（agent 经 `shuvix` 工具调一条开放给它的设置 API 通道）：客体 = `{type:'channel'}`，action = 'invoke'。
   * 出厂的 ask-on-settings 在 access 不是 read 时询问；admin 只由人回答（auto-review 的 `when` 把它排除在外）。
   * 拒绝 / 取消 / 反馈时抛错，同 enforcePath。
   */
  enforceChannel(object: ChannelObjectInput, opts: EnforceOpts): Promise<void>
  /**
   * L1 全工具门守卫（wrapToolOutput 咽喉）：客体 = `{type:'invocation'}`（调用本身），
   * 工具名/动作走 request.tool 维度（取自 opts.toolName / opts.operation）。
   * **allow 即非事件**：无论默认放行、force-allow 还是静态 allow，
   * 放行的调用不弹窗、不记日志 —— 每次工具调用都过此门，记录 allow 会淹没决策日志；
   * 只有 ask/deny 产生记录。
   */
  enforceInvocation(opts: EnforceOpts): Promise<EnforceOutcome>
  /**
   * 不能询问的点位用的判定（远程访问的网络点位）：评估（路径客体照样先解析真实去处），
   * **先按完整优先级结算，再把 ask（含 force-ask）降级为拒绝** —— force-allow 因此照样压得过 ask。
   * 不弹窗、不送审查、不记日志（拒绝记录由宿主自己记）。includeForceAllow 恒为 true。
   * supportedDispositions 同 EnforceOpts：放行带着做不到的处置 → 按拒绝结算。
   */
  judgeGate(
    action: string,
    object: SecurityObject,
    opts?: { tool?: SecurityToolRef; supportedDispositions?: readonly Disposition[] }
  ): GateVerdict
}

/** 判定所经的工具（match 里的 tool 命名空间） */
export interface SecurityToolRef {
  name: string
  operation?: string
  /** 参数里从占位符还原出来的敏感内容类别（见 EnforceOpts.restored）；match 里缺省为空列表 */
  restored?: string[]
}

/** judgeGate 的结论 */
export interface GateVerdict {
  /** 放行（结算为 allow）；ask / deny 都是 false */
  allowed: boolean
  /** 结算原样（降级之前） */
  decision: SecurityDecision
  /** 结算为询问、按降级拒绝 */
  downgraded: boolean
  /**
   * 拒绝时给对方看的一句话：命中规则的 prompt；没写 prompt 就是 decision.reason（降级的询问没有
   * reason，给一句固定说明）。放行时省略
   */
  message?: string
}

// ─────────────────────────── 决策日志 ───────────────────────────

export interface SecurityDecisionRecord {
  ts: number
  sessionId: string
  toolCallId: string
  toolName: string
  subject: { kind: string; profileName?: string; agentKind?: 'root' | 'spawned' }
  /** 工具维度（请求携带时记录；operation = 多路复用工具的动作） */
  tool?: { name: string; operation?: string }
  action: string
  /** 客体 type（'path' / 'command' / 'gitTool' / 'invocation' / …） */
  objectKind: string
  /** 摘要：路径全量 / 命令截断 200 字符（防超长脚本刷爆日志） */
  objectSummary: string
  /** 路径类：请求时的写法，仅当它与判定用的真实路径（objectSummary）不同时记录 */
  requestedPath?: string
  effect: SecurityEffect
  matched: string[]
  winning: string
  /** 放行时执行点要做的处置（有才记） */
  dispositions?: Disposition[]
  userResponse?: 'allowed' | 'allowed_remember' | 'denied' | 'feedback' | 'cancel' | 'unattended'
  /** 自动审查的判决（ask 经审查接缝回答了才有；转给人时 userResponse 另记人的回答） */
  review?: { decision: PermissionDecision; risk: PermissionRisk; source: string; ms: number }
  /** 命令客体的风险分类（分了才有，见 CommandRisk） */
  commandRisk?: CommandRisk
  evaluateMs: number
  /** 含挂起等待的总耗时（仅 ask 路径有意义） */
  totalMs?: number
}
