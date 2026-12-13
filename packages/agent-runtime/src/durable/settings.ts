/**
 * ShuviX 的 pi-durable 运行策略（`HarnessSettings`）—— 每个 Harness 一份。
 *
 * durable 在**每次使用时**现读 settings、从不拷贝（且部分读取发生在 Session 串行线上，必须同步），
 * 所以这里全部是同步 getter：上下文窗口一变（P1-09 锁定模型之后），下一次判定就用新值。
 *
 * 与 durable 默认值不同的几项都是有意写死的（测试拿 durable 的 DEFAULT_* 对照，证明是显式选择）：
 *  - retry：最多 10 次（durable 默认 3）。基础退避不写 —— 用 durable 的 2s 指数退避。
 *  - stream：单次请求 10 分钟超时；SDK 内重试 0 次（重试统一由 durable 的持久化重试负责，
 *    两层叠加会把一次失败放大成十几次请求）。
 *  - compaction：reserve = background = min(16384, ⌊窗口/10⌋)（裁决 Q2 调优；窗口 = 锁定模型与在跑的派生 agent
 *    模型里最小的那个，Q-P2-08），keepRecent = min(20000, ⌊窗口/4⌋)
 *    （PIN-1）。pi-durable 阻塞压缩线为 `window - reserve`，后台预压缩线为 `window - reserve - background`：
 *    两段各自收紧到 min(16384, ⌊窗口/10⌋) 后，合计最多预留 32768（128k 约 80%、200k 约 84%、256k 约 87% 启动后台压缩），
 *    兼顾后台无感压缩与上下文利用率；小窗口模型也能正常找到切点。
 *    窗口未知（未锁定 / 0 / 负数 / NaN / ∞ / 读取抛错）一律按 reserve 16384、keepRecent 20000。
 *  - steering / followUp：'all' —— 队列在输入框里对用户可见，看到几条就该一起走。
 */
import type {
  CompactionPolicy,
  CompactionSettings,
  ConversationRetryPolicy,
  ConversationStreamOptions,
  Extension,
  HarnessSettings,
  QueueMode,
  ToolExecutionMode
} from '@earendil-works/pi-durable'

/** 持久化重试（durable 的 attempt 重试；`baseDelayMs` 不写 = durable 默认 2000） */
export const SHUVIX_RETRY_POLICY: Readonly<Partial<ConversationRetryPolicy>> = Object.freeze({
  enabled: true,
  maxRetries: 10
})

/** 单次请求选项：10 分钟超时，SDK 内不重试 */
export const SHUVIX_STREAM_OPTIONS: Readonly<ConversationStreamOptions> = Object.freeze({
  timeoutMs: 600_000,
  maxRetries: 0
})

/** 压缩后原样保留的近期上下文（约数）的上限，也是窗口未知时的取值 */
export const SHUVIX_KEEP_RECENT_TOKENS = 20_000

/** reserve / background 的上限，也是窗口未知时的取值 */
export const SHUVIX_MAX_RESERVE_TOKENS = 16_384

/**
 * 压缩余量：`min(16384, ⌊contextWindow / 10⌋)`；窗口不是有限正数时按 16384。
 * 结果 0（窗口 < 10）在 durable 里意味着关闭后台压缩，这是有意保留的边界行为。
 */
export function compactionReserveTokens(contextWindow: number | undefined): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return SHUVIX_MAX_RESERVE_TOKENS
  }
  return Math.min(SHUVIX_MAX_RESERVE_TOKENS, Math.floor(contextWindow / 10))
}

/**
 * 压缩后原样保留的近期上下文：`min(20000, ⌊contextWindow / 4⌋)`；窗口不是有限正数时按 20000（PIN-1）。
 * 随窗口缩小：小窗口模型也找得到切点。
 */
export function compactionKeepRecentTokens(contextWindow: number | undefined): number {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return SHUVIX_KEEP_RECENT_TOKENS
  }
  return Math.min(SHUVIX_KEEP_RECENT_TOKENS, Math.floor(contextWindow / 4))
}

/** 逐段覆盖（测试与调试用）：给出的字段盖在 ShuviX 默认值之上，没给的保持不变 */
export interface ShuviXSettingsOverrides {
  readonly stream?: ConversationStreamOptions
  readonly retry?: Partial<ConversationRetryPolicy>
  readonly compaction?: CompactionSettings
  readonly toolExecution?: ToolExecutionMode
  readonly steeringMode?: QueueMode
  readonly followUpMode?: QueueMode
  readonly extensions?: readonly Extension[]
}

/** 某个在跑模型的上下文窗口（供 `compaction.modelOverrides` 按模型独立计算压缩阈值） */
export interface LiveModelContextWindow {
  /** `"provider/modelId"`，与 pi-durable `CompactionSettings.modelOverrides` 的键一致 */
  readonly key: string
  readonly contextWindow: number | undefined
}

export interface ShuviXSettingsOptions {
  /**
   * 该 Harness 根会话锁定模型的上下文窗口；同步读取，未知 / 未锁定返回 undefined。
   * 每次读取 `compaction` 都会现调一次（抛错按未知处理）。
   */
  readonly contextWindow?: () => number | undefined
  /**
   * 此刻在跑的派生 agent 模型的上下文窗口（按 `"provider/modelId"` 独立映射进 `compaction.modelOverrides`），
   * 使大窗口根会话与小窗口子 agent 各自按自己的上下文窗口压缩，互不拖累。
   */
  readonly liveModelContextWindows?: () => readonly LiveModelContextWindow[]
  /**
   * 旧版兼容（未提供 `liveModelContextWindows` 时生效）：压缩余量按「锁定模型 + 这些」里最小的那个算。
   */
  readonly liveContextWindows?: () => readonly (number | undefined)[]
  /** 逐段覆盖；每次读取时现读，改了下一次判定就生效 */
  readonly overrides?: ShuviXSettingsOverrides | (() => ShuviXSettingsOverrides | undefined)
}

/** 构造一个 Harness 的 settings（同步 getter；不缓存、不拷贝 durable 会再合并的默认值） */
export function createShuviXSettings(options: ShuviXSettingsOptions = {}): HarnessSettings {
  const overrides = (): ShuviXSettingsOverrides => {
    const source = options.overrides
    return (typeof source === 'function' ? source() : source) ?? {}
  }
  const known = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
  const readRootWindow = (): number | undefined => {
    try {
      return options.contextWindow?.()
    } catch {
      return undefined
    }
  }
  const contextWindow = (): number | undefined => {
    const lock = readRootWindow()
    if (options.liveModelContextWindows !== undefined) return lock
    let live: readonly (number | undefined)[] = []
    try {
      live = options.liveContextWindows?.() ?? []
    } catch {
      live = []
    }
    const windows = [lock, ...live].filter(known)
    return windows.length === 0 ? lock : Math.min(...windows)
  }
  return {
    get extensions() {
      return overrides().extensions
    },
    get stream() {
      return { ...SHUVIX_STREAM_OPTIONS, ...overrides().stream }
    },
    get retry() {
      return { ...SHUVIX_RETRY_POLICY, ...overrides().retry }
    },
    get compaction(): CompactionSettings {
      const window = contextWindow()
      const reserve = compactionReserveTokens(window)
      const override = overrides().compaction
      const { modelOverrides: overrideModels, ...overrideBase } = override ?? {}
      let modelOverrides: Record<string, Partial<CompactionPolicy>> | undefined
      if (options.liveModelContextWindows !== undefined) {
        let entries: readonly LiveModelContextWindow[] = []
        try {
          entries = options.liveModelContextWindows()
        } catch {
          entries = []
        }
        for (const entry of entries) {
          if (!entry.key || !known(entry.contextWindow)) continue
          const childReserve = compactionReserveTokens(entry.contextWindow)
          modelOverrides ??= {}
          modelOverrides[entry.key] = {
            keepRecentTokens: compactionKeepRecentTokens(entry.contextWindow),
            reserveTokens: childReserve,
            backgroundTokens: childReserve,
            ...overrideBase
          }
        }
      }
      if (overrideModels !== undefined) {
        modelOverrides ??= {}
        for (const [key, policy] of Object.entries(overrideModels)) {
          modelOverrides[key] = { ...modelOverrides[key], ...policy }
        }
      }
      return {
        keepRecentTokens: compactionKeepRecentTokens(window),
        reserveTokens: reserve,
        backgroundTokens: reserve,
        ...overrideBase,
        ...(modelOverrides === undefined ? {} : { modelOverrides })
      }
    },
    get toolExecution() {
      return overrides().toolExecution
    },
    get steeringMode() {
      return overrides().steeringMode ?? 'all'
    },
    get followUpMode() {
      return overrides().followUpMode ?? 'all'
    }
  }
}
