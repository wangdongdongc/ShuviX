/**
 * AppEvent —— 通用内部事件（后端发布，前后端均可订阅）。
 *
 * 与 ChatEvent 并列：ChatEvent 是单会话 agent 流式协议（agent.onEvent）；AppEvent 是全局、
 * 非聊天的后端状态事件（events.subscribe），收编原本散落的「后端变更 → UI 重新同步」回调。
 *
 * 约束：载荷必须可序列化、不含密钥（要跨进程/网络发到渲染层）。详见 docs/internal-events.md。
 */

import type { SessionUnread } from './sessionUnread'

export type AppEvent =
  | {
      type: 'files.changed'
      /** 工作目录标识（= chatStore.projectPath） */
      root: string
      /** 本次变更的文件（已归一到该端 UI 路径空间）；省略表示"未知，保守整体刷新" */
      paths?: string[]
      kind?: 'write' | 'edit' | 'delete'
    }
  | {
      type: 'settings.changed'
      /** 变更的设置键（如 'general.language'）；省略 = 未指明，消费者全量重取 */
      keys?: string[]
    }
  /** 提供商/模型配置变更（增删改/同步/导入）—— 与通用设置 KV 区分，避免一条事件过泛 */
  | { type: 'providers.changed' }
  /** 文件库变了（进库、关联、删除）—— 时间线重取 */
  | { type: 'library.changed' }
  | { type: 'project.changed' }
  | { type: 'session.configChanged'; sessionId: string }
  /** 会话标题变更（AI 自动生成）—— 载荷带 title，消费者直接更新、无需回查；用户手动改名由发起端自更 */
  | { type: 'session.titleChanged'; sessionId: string; title: string }
  /**
   * 一条会话的已读状态变了（docs/inbox-read-state-design.md）：`unread` 带 `readAt` = 已读（保留在收件箱历史里），
   * 不带 `readAt` = 未读，`null` = 从收件箱移除。载荷就是新状态，消费者直接改、不用回查；错过的靠 `session.unread` 补种
   */
  | {
      type: 'session.unreadChanged'
      sessionId: string
      unread: SessionUnread | null
    }
  /**
   * 会话列表成员变化（创建 / 删除 / 移动项目）—— 信号事件，消费者重拉 session.list。
   * 不带载荷：列表查询是廉价本地读，快照载荷跨窗口重复且可能乱序；覆盖所有非 UI 发起的
   * 变更（IPC/CLI 直建、知识库/记忆笔记去重开会话等），UI 流程的乐观刷新照旧。
   */
  | { type: 'session.listChanged' }
  /**
   * bot 注册表变化（保存 / 新建 / 删除 / 非法文件修好）—— 信号事件，消费者重拉 bot.list。
   * 与 session.listChanged 同口径：不带载荷。只覆盖经 botService 落盘的变更；bot 自己在
   * 答话途中用 `edit` 改 md、用户往目录里丢文件这类写入不广播，由消费者在窗口聚焦时重扫兜底。
   */
  | { type: 'bot.changed' }
  /**
   * Chrome 扩展的连接状态变化（浏览器连上 / 断开 / 协议不符、原生消息宿主重装完）—— 信号事件，
   * 设置页重拉 chromeExtension.status。
   */
  | { type: 'chromeExtension.changed' }
  /**
   * 智能体档案注册表变化（新建 / 覆盖副本 / 删除 / 经笔记本落盘的编辑）—— 信号事件，
   * 消费者重拉 subAgent.list。侧栏那一组把档案的显示名直接摆在屏幕上，而改名就发生在
   * 同一个窗口的笔记本里（没有切窗口这一下可以兜底），所以 agent 目录与 bots 目录一样
   * 要回执；口径也一致：只覆盖经宿主落盘的写入，外部编辑器由窗口聚焦时的重扫兜底。
   */
  | { type: 'agent.changed' }
  /**
   * 安全策略注册表变化（新建 / 覆盖副本 / 删除 / 经笔记本落盘的编辑）—— 信号事件，
   * 消费者重拉 policy.list。与 agent.changed 同口径：只覆盖经宿主落盘的变更，
   * 外部编辑器写盘由窗口聚焦时的重扫兜底。评估侧本就每次现扫现装配，这个事件只为
   * 侧栏那一组的显示名 / 覆盖态。
   */
  | { type: 'policy.changed' }
  /**
   * hook 注册表变化（新建 / 覆盖副本 / 删除 / 经笔记本落盘的编辑）—— 信号事件，
   * 消费者重拉 hook.list。与 policy.changed 同口径：只覆盖经宿主落盘的变更，
   * 外部编辑器写盘由窗口聚焦时的重扫兜底（runner 每次 fire 现算注册表，不依赖它）。
   */
  | { type: 'hook.changed' }
  /**
   * 技能注册表变化（启用开关 / 增删外部目录 / 删除技能 / 经笔记本落盘的 SKILL.md 编辑）——
   * 信号事件，消费者重拉 skill.listGrouped。与 agent.changed 同口径：只覆盖经宿主落盘的变更，
   * 用户自己往目录里丢技能由窗口聚焦时的重扫兜底。
   */
  | { type: 'skill.changed' }
  | { type: 'pinChat.changed'; pinnedSessionIds: string[] }
  /** 内置浏览器的 tab 数变了（建 / 关）—— 主窗口侧栏的浏览器按钮据此显示计数 */
  | { type: 'browser.tabsChanged'; count: number }
  | { type: 'widget.changed' }
  /**
   * 知识库（OKF bundle）内容变化 —— 宿主观察到的写入（knowledge 工具 / 文件工具落在根目录下）
   * 完成投影与提交之后发出。信号事件、不带载荷：消费者重拉 knowledge.list；外部编辑
   * （Obsidian 等）不广播，由消费者在窗口聚焦时重扫兜底（与 bot.changed 同口径）。
   */
  | { type: 'knowledge.changed' }
  /** 知识库管理员（临时会话）的存在 / 忙闲 / 排队数变了 —— 信号事件，消费者重拉 knowledge:listLibrarians */
  | { type: 'knowledge.librariansChanged' }
  /**
   * 日报目录变化（新建、经笔记本落盘的编辑、从日历插入一条会话）—— 信号事件，日历重拉圆点与当天的摘录。
   * 与 bot.changed 同口径：只覆盖经宿主落盘的写入，外部编辑器写盘由日历下一次重拉兜底。
   */
  | { type: 'daily.changed' }
  /** 跟踪项目录变了（实验）：笔记本写入、bot 一次触发运行结束 —— 侧栏「跟踪项」分组重扫 */
  | { type: 'tracking.changed' }
  /** 触发日志变了（实验）：新记一条、一条运行有了结局、清空 —— 设置 → 触发源 一页重拉 */
  | { type: 'trigger.logged' }
  /**
   * 会话产物记下了新的一版（工具调用改了某场会话的 artifacts 目录）—— 会话面板的「产物」页重拉
   * artifact.list。`sessionIds` 是目录归属的会话（子会话的产物也在父会话的面板里，消费者自己对父子）；
   * 省略 = 不知道是谁的（重连后的重拉信号），开着的都重拉。
   */
  | { type: 'artifacts.changed'; sessionIds?: string[] }
  /**
   * 网络访问（局域网里的浏览器）的状态变了：开始 / 停止监听、监听失败、客户端连上 / 断开 —— 信号事件，
   * 设置页重拉 network.status。只有桌面应用有这一项。
   */
  | { type: 'network.changed' }

export type AppEventType = AppEvent['type']

/** 按 type 取具体事件形状（供 useAppEvent 等做精确回调类型） */
export type AppEventOf<T extends AppEventType> = Extract<AppEvent, { type: T }>

/** 纯 JS 发布订阅总线（Set-based，同步派发，无持久化/重放） */
export interface AppEventBus {
  publish(event: AppEvent): void
  subscribe(cb: (event: AppEvent) => void): () => void
}

export function createAppEventBus(): AppEventBus {
  const listeners = new Set<(event: AppEvent) => void>()
  return {
    publish(event) {
      // 复制一份再派发：回调内退订不影响本轮
      for (const cb of [...listeners]) {
        try {
          cb(event)
        } catch {
          /* 单个订阅者抛错不影响其它 */
        }
      }
    },
    subscribe(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    }
  }
}
