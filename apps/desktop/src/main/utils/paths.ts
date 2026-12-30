/**
 * 路径相关工具函数 — 所有数据目录的统一入口
 */

import { join, resolve, dirname, delimiter, isAbsolute } from 'path'
import { homedir } from 'os'
import { mkdirSync, existsSync } from 'fs'
import { app } from 'electron'
import i18next from 'i18next'
import {
  isSafeWorkspaceId,
  tempWorkspaceOwnerOf as sharedTempWorkspaceOwnerOf
} from '@shuvix/chat-protocol/sessionWorkspace'

/** 用户配置根目录覆盖环境变量（容器场景挂独立卷如 `/config` 替代 `~/.shuvix`） */
export const CONFIG_DIR_ENV = 'SHUVIX_CONFIG_DIR'

/**
 * ShuviX 用户配置根目录（不自动创建）：
 *   - 若环境变量 `SHUVIX_CONFIG_DIR` 是绝对路径则直接使用（如容器内 `/config`）；
 *   - 否则回退到 `~/.shuvix`。
 */
export function getShuvixConfigRoot(): string {
  const override = process.env[CONFIG_DIR_ENV]?.trim()
  if (override && isAbsolute(override)) return resolve(override)
  return join(homedir(), '.shuvix')
}

/** 确保目录存在并返回路径 */
function ensureDir(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  return dir
}

/** 应用数据目录：~/Library/Application Support/shuvix/data/ */
export function getDataDir(): string {
  return ensureDir(join(app.getPath('userData'), 'data'))
}

/**
 * 会话转写目录：<userData>/data/sessions/，每会话一个 `<sessionId>.jsonl`。
 *
 * 与 shuvix.db 同级 —— 二者共同构成「本地结构化数据」，备份时一起带走。
 * 不放 ~/.shuvix/：那里是用户自己编写的配置（skills / agents / policies / widgets），
 * 会话转写是运行时产物。
 */
export function getSessionsDir(): string {
  return ensureDir(join(getDataDir(), 'sessions'))
}

/** 用户配置目录：~/.shuvix/（容器下可由 SHUVIX_CONFIG_DIR 覆盖） */
export function getUserConfigDir(): string {
  return ensureDir(getShuvixConfigRoot())
}

/** TTS 临时音频文件缓存目录 */
export function getTtsCacheDir(): string {
  return ensureDir(join(app.getPath('userData'), 'tts_cache'))
}

/** Qwen3 TTS 基础目录：~/.shuvix/tts/qwen3/ */
export function getQwen3TtsDir(): string {
  return ensureDir(join(getShuvixConfigRoot(), 'tts', 'qwen3'))
}

/**
 * 会话 Artifacts 根 —— `~/.shuvix/artifacts/<rootSessionId>/`，一场会话一个目录。
 *
 * 放 `~/.shuvix/` 而不是 `<userData>/data/`：凡是「智能体为用户产出的东西」都在这里
 * （widgets / knowledge / bots / skills），用户找得到、拷得走；`data/sessions/*.jsonl`
 * 是应用自己的账本，不是给人看的。
 *
 * 目录名就是会话 id（与知识库的项目 bundle `projects/<projectId>/` 同策：目录名就是 id，
 * 永不冲突、改名不失效）。显示名从不来自目录 —— 由宿主用会话当前标题解析。
 * 不自动创建：首次写入时才建，看一眼就结束的图在磁盘上什么都不留。
 */
export function getSessionArtifactsDir(rootSessionId: string): string {
  return join(getShuvixConfigRoot(), 'artifacts', rootSessionId)
}

/**
 * 会话 id 是否能安全地拼进 artifacts 目录 —— 空串、含路径分隔符或 `..` 一律拒。
 *
 * 今天 id 是 DB 的 uuidv7、不可达；但这个目录有两个用法经不起一个坏 id：
 *  - artifacts/store 对它**递归删除**，而 `artifact:read` 的 sessionId 来自渲染端；
 *  - 它是会话权限表里的一行（system，`vars.aclWrite`）：外部目录访问策略不问、命令沙箱可读写。
 *    空 id 会把豁免放大到所有会话的 artifacts，`..` 会放大到 `~/.shuvix` —— 那里有 `policies/`，
 *    等于让 agent 不经询问改写自己的安全策略。
 * 两处共用这一个判定，别各写一份。
 */
export function isSafeSessionId(id: string): boolean {
  return isSafeWorkspaceId(id)
}

/** 全局 Skills 目录：~/.shuvix/skills/（不自动创建，由 skillService 管理） */
export function getDefaultSkillsDir(): string {
  return join(getShuvixConfigRoot(), 'skills')
}

/**
 * 与别的智能体共用的用户级 Skills 目录 —— 宿主固定列出，不用用户手动添加：
 *   - `~/.claude/skills`：Claude Code 的用户级技能目录；
 *   - `~/.agents/skills`：Agent Skills 的跨工具约定（Codex、pi 等原生就读它；`npx skills add -g`
 *     在它推荐的符号链接模式下，真目录总落在这里，别的工具目录里放的是指向它的链接）。
 * 只给路径、不建目录 —— 没用过那些工具的人，这两个目录不该凭空出现。
 */
export function getSharedSkillsDirs(): { claude: string; agents: string } {
  return {
    claude: join(homedir(), '.claude', 'skills'),
    agents: join(homedir(), '.agents', 'skills')
  }
}

/** 内置 Skills 资源根 —— 打包后 Resources/skills/，开发时 resources/skills/；下面按语言分层 */
function getBuiltinSkillsRoot(): string {
  // `app?.` 与 getBuiltinKnowledgeDir 同策：单测常只桩半个 electron，少这一个问号就 TypeError
  return app?.isPackaged
    ? join(process.resourcesPath, 'skills')
    : resolve(__dirname, '../../resources/skills')
}

/** 语言回退的兜底（与内置知识库同一个常量语义：整份回退到 en，不做半中半英） */
const BUILTIN_SKILL_FALLBACK_LANGUAGE = 'en'

/**
 * 内置 Skills 目录 —— 随应用版本包发布，只读，**按界面语言分层**
 * （`skills/<lang>/<name>/SKILL.md`，与内置知识库的 `knowledge/<base>/<lang>/` 同策）。
 *
 * 为什么按语言分目录而不是一份英文：内置技能的正文是**提示散文**，与 builtinAgents 的
 * md 属同一类东西，而那一类在本仓的规矩就是一语言一份、按整份回退。技能是目录不是单文件，
 * 所以回退发生在这一层：界面语言的目录存在就用它，否则整个落到 en。
 *
 * 随之而来的约定（有守护测试）：**每个语言目录都要有每一个内置技能**，尚未翻译的那份
 * 先放英文原文 —— 与「未翻译的语言文件里正文先放英文原文」同一条规矩，翻译债因此出现在
 * 正确的位置，而不是变成「某个语言的用户静默少一个技能」。
 *
 * skillService 每次 findAll 都现扫，所以切换界面语言无需额外刷新。
 */
export function getBuiltinSkillsDir(): string {
  const root = getBuiltinSkillsRoot()
  const lang = (i18next.language || BUILTIN_SKILL_FALLBACK_LANGUAGE).split('-')[0].toLowerCase()
  return existsSync(join(root, lang))
    ? join(root, lang)
    : join(root, BUILTIN_SKILL_FALLBACK_LANGUAGE)
}

/**
 * 内置知识库资源目录 —— 随应用版本包发布，只读（`knowledge` 工具里的保留名 `shuvix`）。
 * 打包后位于 Resources/knowledge/，开发时位于 resources/knowledge/；里面一库一目录、目录下按语言分层
 * （`shuvix/en/…` / `shuvix/zh/…` / `shuvix/ja/…`），生效的只有界面语言那一版（services/knowledge）。
 */
export function getBuiltinKnowledgeDir(): string {
  // `locateBundle` 走到这里 —— 文件工具的每次写入都会经过它，而它们的单测只桩了半个 electron
  // （没有 app）：没有 app 就按未打包算，落到开发期的资源目录
  return app?.isPackaged
    ? join(process.resourcesPath, 'knowledge')
    : resolve(__dirname, '../../resources/knowledge')
}

/**
 * 交互图沙箱能加载的库（Chart.js / D3）—— 随包发布，只读，由 `shuvix-lib://` 协议按名字白名单
 * 取用（见 customProtocols.ts 与 resources/sandbox-libs/README.md）。
 */
export function getSandboxLibsDir(): string {
  return app?.isPackaged
    ? join(process.resourcesPath, 'sandbox-libs')
    : resolve(__dirname, '../../resources/sandbox-libs')
}

/**
 * 内置 agent 档案目录 —— **内置档案的唯一事实源**。随包发布（`Resources/builtin-agents/`，
 * 见 electron-builder.yml 的 extraResources），开发期指向仓库里
 * `packages/agent-runtime/src/subagent/builtinAgents/md`。
 *
 * 运行时按当前语言现读这里的文件（agentService → buildBuiltinProfiles 的 readMd），侧栏点开
 * 一份内置档案时打开的也是同一份文件的只读笔记本 —— 不再有「跑的是内联字符串、看的是另一份」。
 * 与 getBuiltinKnowledgeDir 同策：没有 app（半桩的单测）按未打包算。
 */
export function getBuiltinAgentsDir(): string {
  return app?.isPackaged
    ? join(process.resourcesPath, 'builtin-agents')
    : // out/main → out → apps/desktop → apps → 仓库根
      resolve(__dirname, '../../../../packages/agent-runtime/src/subagent/builtinAgents/md')
}

/**
 * 内置安全策略目录 —— **内置策略的唯一事实源**。随包发布（`Resources/builtin-policies/`，
 * 见 electron-builder.yml 的 extraResources），开发期指向仓库里
 * `packages/agent-runtime/src/security/builtinPolicies/md`。
 *
 * 运行时按当前语言现读这里的文件（policyService / 桌面 SecurityHostProvider 的
 * readBuiltinPolicyMd → buildBuiltinPolicies），侧栏点开一份内置策略时打开的
 * 也是同一份文件的只读笔记本。与 getBuiltinAgentsDir 同策：没有 app（半桩的单测）按未打包算。
 */
export function getBuiltinPoliciesDir(): string {
  return app?.isPackaged
    ? join(process.resourcesPath, 'builtin-policies')
    : resolve(__dirname, '../../../../packages/agent-runtime/src/security/builtinPolicies/md')
}

/**
 * 内置 hook 目录 —— **内置 hook 的唯一事实源**。随包发布（`Resources/builtin-hooks/`，
 * 见 electron-builder.yml 的 extraResources），开发期指向仓库里
 * `packages/agent-runtime/src/hook/builtinHooks/md`。
 *
 * 运行时按当前语言现读这里的文件（hookService → buildBuiltinHooks 的 readMd），侧栏点开
 * 一份内置 hook 时打开的也是同一份文件的只读笔记本。与 getBuiltinAgentsDir 同策：
 * 没有 app（半桩的单测）按未打包算。
 */
export function getBuiltinHooksDir(): string {
  return app?.isPackaged
    ? join(process.resourcesPath, 'builtin-hooks')
    : resolve(__dirname, '../../../../packages/agent-runtime/src/hook/builtinHooks/md')
}

/** 全局 Agents 目录：~/.shuvix/agents/（用户自己的档案；不自动创建，由 agentService 管理） */
export function getDefaultAgentsDir(): string {
  return join(getShuvixConfigRoot(), 'agents')
}

/** 全局安全策略目录：~/.shuvix/policies/（不自动创建，由 policyService 管理；内置策略硬编码进 @shuvix/agent-runtime） */
export function getDefaultPoliciesDir(): string {
  return join(getShuvixConfigRoot(), 'policies')
}

/** 全局 hook 目录：~/.shuvix/hooks/（不自动创建，由 hookService 管理；内置 hook 随包发布至 Resources/builtin-hooks/） */
export function getDefaultHooksDir(): string {
  return join(getShuvixConfigRoot(), 'hooks')
}

/** 全局 Bots 目录：~/.shuvix/bots/（不自动创建，由 botService 管理；不内置任何 bot） */
export function getDefaultBotsDir(): string {
  return join(getShuvixConfigRoot(), 'bots')
}

/** 实验性运行环境目录：~/.shuvix/environments/（每个自定义环境一个子目录，含 env.json 与 data.img） */
export function getDefaultEnvironmentsDir(): string {
  return join(getShuvixConfigRoot(), 'environments')
}

/** 日报目录：~/.shuvix/daily/（一天一份 `YYYY-MM-DD.md`；第一次写某天的日报时才创建，见 dailyNotes） */
export function getDefaultDailyDir(): string {
  return join(getShuvixConfigRoot(), 'daily')
}

/**
 * 跟踪项目录：~/.shuvix/tracking/（实验；一项一个 `<名字>.md`，由 bot 维护；第一次写入时才创建，见 trackingNotes）
 */
export function getDefaultTrackingDir(): string {
  return join(getShuvixConfigRoot(), 'tracking')
}

/**
 * 知识库 v2 的两个根（都不自动创建 —— 首次写入或首次打开入口才由 services/knowledge 懒建；
 * 与用户自己的知识库根并存、互不相干）。
 *
 * ShuviX 维护的那个根（容器）：一个绑定实体一个 bundle，全套簿记归宿主。
 */
export function getShuvixKnowledgeRootDir(): string {
  return join(getShuvixConfigRoot(), 'knowledge-shuvix')
}

/**
 * 用户自己的知识库根（容器）：每个非隐藏子目录都是一个用户知识库，不要求任何标记；
 * 簿记（index/log 投影、git 提交）与 ShuviX 维护的库一视同仁
 */
export function getUserKnowledgeRootDir(): string {
  return join(getShuvixConfigRoot(), 'knowledge')
}

/** Widgets 根目录：~/.shuvix/widgets/（懒创建） */
export function getWidgetsDir(): string {
  return ensureDir(join(getShuvixConfigRoot(), 'widgets'))
}

/**
 * 一个组件的源码目录（`~/.shuvix/widgets/<id>`），只算路径、不建目录 —— 会话权限表派生它时组件可能还没建，
 * 读权限表也不该在家目录里留下目录
 */
export function widgetDirPath(id: string): string {
  return join(getShuvixConfigRoot(), 'widgets', id)
}

/**
 * SQLite 组件的数据根：~/.shuvix/widgets-data/<id>/（不创建）。每个组件一个子目录，放它的 `data.sqlite`
 * （带 -wal / -shm）和宿主的 API 构建快照；故意在组件目录之外 —— 组件目录是 agent 可写的 git 仓库，
 * 数据和「只有经过 build 才生效」的快照都不该在那里
 */
export function getWidgetsDataDir(): string {
  // 不顺手创建：「数据目录在不在」本身就是组件存储归属的判据，只看路径不该改磁盘
  return join(getShuvixConfigRoot(), 'widgets-data')
}

/** 临时工作区的根（不自动创建） */
export function getTempWorkspaceBase(): string {
  return join(app.getPath('userData'), 'temp_workspace')
}

/** 获取临时会话的工作目录（缺省顺手建出来；`create: false` 只算路径 —— 会话权限表对账用它，不替会话建目录） */
export function getTempWorkspace(sessionId: string, opts?: { create?: boolean }): string {
  const dir = join(getTempWorkspaceBase(), sessionId)
  return opts?.create === false ? dir : ensureDir(dir)
}

/**
 * `dir` 是不是某条会话的临时工作区本身（`temp_workspace/<会话 id>`）→ 那条会话的 id；不是 → undefined。
 * 只比路径，不碰磁盘（会话 fork、临时会话的子会话共用别的会话的临时工作区，删除时据此判断它归谁）。
 */
export function tempWorkspaceOwnerOf(dir: string): string | undefined {
  return sharedTempWorkspaceOwnerOf(dir, getTempWorkspaceBase())
}

/**
 * 摆给用户看的图的快照根目录（`show_image` / 带图提议，docs/show-image-design.md §4.3）：`<userData>/shown/<会话 id>/`。
 * **刻意不在会话权限表里**（不像 `tool_results/<id>`）：快照落进模型可自由读的目录，就等于「摆一张权限表外的图、
 * 再 read 快照」绕过外部路径询问。不自动创建：首次快照时才建。
 */
export function getShownImagesBase(): string {
  return join(app.getPath('userData'), 'shown')
}

/** 一条会话的快照目录（不创建；会话 id 先过 isSafeSessionId） */
export function getShownImagesDir(sessionId: string): string {
  return join(getShownImagesBase(), sessionId)
}

/**
 * 文件库的文件根目录（docs/file-library-design.md §3）：`~/.shuvix/library/files/<id 前两位>/<id>/<文件名>`。
 * 同快照目录，**不在会话权限表里**：agent 读库只走 `library` 客体与 `ask-on-library-access`，不会因为库目录落在某个
 * 读权限行里绕过询问。不自动创建：首次进库时才建。
 */
export function getLibraryFilesDir(): string {
  return join(getShuvixConfigRoot(), 'library', 'files')
}

/** 工具大结果持久化根目录（不自动创建） */
export function getToolResultsBase(): string {
  return join(app.getPath('userData'), 'tool_results')
}

/** 工具大结果持久化目录：~/Library/Application Support/shuvix/tool_results/{sessionId}/ */
export function getToolResultsDir(sessionId: string): string {
  return ensureDir(join(getToolResultsBase(), sessionId))
}

/**
 * 合并 PATH — 打包后的 Electron GUI 应用不继承 shell PATH，
 * 需要手动追加常见路径以便找到 npx / docker 等命令。
 */
const EXTRA_PATHS = ['/usr/local/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin']
export const mergedPATH = [
  ...new Set([...(process.env.PATH?.split(':') ?? []), ...EXTRA_PATHS])
].join(':')

/**
 * shuvix CLI 入口绝对路径：
 *   - SHUVIX_ELECTRON  当前 Electron 二进制（CLI 用 ELECTRON_RUN_AS_NODE 复用之）
 *   - SHUVIX_CLI_JS    打包后的 cli 入口（out/main/cli.js / Resources/app.asar 内）
 *   - SHUVIX_CLI       wrapper 脚本绝对路径（同时 wrapper 所在目录会被 prepend 到 PATH，
 *                      AI 直接 `shuvix task …` 即可，不必引用此 env）
 */
export function getShuvixCliEnv(): {
  SHUVIX_ELECTRON: string
  SHUVIX_CLI_JS: string
  SHUVIX_CLI: string
} {
  const electron = process.execPath
  const isWin = process.platform === 'win32'
  const wrapperName = isWin ? 'shuvix.cmd' : 'shuvix'
  const cliJs = app?.isPackaged
    ? join(app.getAppPath(), 'out', 'main', 'cli.js')
    : resolve(__dirname, '../../out/main/cli.js')
  const wrapper = app?.isPackaged
    ? join(process.resourcesPath, 'cli', wrapperName)
    : resolve(__dirname, '../../resources/cli', wrapperName)
  return {
    SHUVIX_ELECTRON: electron,
    SHUVIX_CLI_JS: cliJs,
    SHUVIX_CLI: wrapper
  }
}

/**
 * 构建 spawn 用环境变量：
 *   - PATH 合并系统 PATH + EXTRA_PATHS + shuvix CLI wrapper 所在目录（prepended）
 *     这样 AI 可直接 `shuvix task …`，不需要引用 $SHUVIX_CLI
 *   - 额外注入 SHUVIX_ELECTRON / SHUVIX_CLI_JS / SHUVIX_CLI（debugging / fallback）
 */
export function buildSpawnEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const cliEnv = getShuvixCliEnv()
  const cliDir = dirname(cliEnv.SHUVIX_CLI)
  // 仅 POSIX 走 mergedPATH（用 ":" 解析）；Windows 直接用原始 PATH
  const basePath = process.platform === 'win32' ? (process.env.PATH ?? '') : mergedPATH
  const PATH = [cliDir, basePath].filter(Boolean).join(delimiter)
  return { ...process.env, ...cliEnv, ...extra, PATH }
}
