/**
 * 内置 timer 触发源（实验）—— 触发源是一项系统设置（设置 → 触发源）：今天只有这一个实例，开箱即开，每分钟
 * 触发一次 `timer.fired`（全局埋点，见 agent-runtime triggerPoints），订阅它的 bot 在 CEL `when` 里比时间
 * （`event.local.time == '18:00'`）。用户不用先配一个 timer 就能驱动 bot。
 *
 *  - **对齐整分钟**：每次排到下一分钟的起点（多等几十毫秒，免得落在上一分钟的尾巴上）；
 *  - **按分钟去重**：同一分钟（按真实时刻，即 `firedAt`）只触发一次 —— 睡眠唤醒、计时器提前 / 推迟都可能让同一分钟
 *    进来两次。夏令时回拨的那一小时里，本地时刻会重复出现一遍：那是两个不同的真实分钟，各触发一次；
 *  - **错过就错过**：电脑睡着、app 没开的那些分钟不补。唤醒后迟到的那一次按**当下**这一分钟算；
 *  - 开关是设置项 `triggers.timer.enabled`（缺省开），每次触发现读：关掉之后计时器照走，只是不发事件。
 *
 * 主进程（桌面与无头）在 main 启动时 `start`，退出时 `stop`。
 */
import { timerPayloadAt as payloadAt, type TimerFiredPayload } from '@shuvix/agent-runtime'
import { settingsService } from './settingsService'
import { createLogger } from '../logger'

const log = createLogger('TimerSource')

/** 内置 timer 实例的 id（事件里的 `sourceId`、来源记录里的 `sourceId`） */
export const BUILTIN_TIMER_ID = 'timer:builtin:minute'

/** 内置 timer 的开关（缺省开；写坏的值按开） */
export const TIMER_ENABLED_KEY = 'triggers.timer.enabled'

/** 排到下一分钟起点之后再多等一点，免得计时器提前几毫秒醒来、落在上一分钟里 */
const ALIGN_SLACK_MS = 50

/** 仅 E2E 使用：加速 timer tick 周期（ms，≥100 生效）；生产环境未设置，零影响 */
function readE2eTickMs(): number | null {
  const raw = Number(process.env.SHUVIX_E2E_TIMER_TICK_MS)
  return Number.isFinite(raw) && raw >= 100 ? Math.floor(raw) : null
}

function readE2eBaseMs(): number | null {
  const raw = Number(process.env.SHUVIX_E2E_TIMER_BASE_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null
}

/** 某一刻所在的本地分钟 → 事件 payload（agent-runtime 的 timerPayloadAt —— bot 文件的排期预演用的也是它） */
export function timerPayloadAt(at: Date, sourceId: string = BUILTIN_TIMER_ID): TimerFiredPayload {
  return payloadAt(at, sourceId)
}

/** 内置 timer 此刻开着没有 */
export function isBuiltinTimerEnabled(): boolean {
  return settingsService.get(TIMER_ENABLED_KEY) !== 'false'
}

export class TimerSource {
  private handle: ReturnType<typeof setTimeout> | null = null
  /** 上一次触发的那一分钟（`firedAt`，真实时刻）—— 按分钟去重 */
  private lastMinute: string | null = null
  /** 上一次真正发出事件的时刻（设置页显示用；进程内） */
  private lastFired: TimerFiredPayload | null = null
  private listener: ((payload: TimerFiredPayload) => void) | null = null
  /** 仅 E2E 加速模式下使用的虚拟整分钟游标（每 tick 步进 +60s） */
  private e2eNextMinuteMs: number | null = null

  constructor(
    private readonly enabled: () => boolean = isBuiltinTimerEnabled,
    private readonly now: () => Date = () => new Date()
  ) {}

  start(listener: (payload: TimerFiredPayload) => void): void {
    this.stop()
    this.listener = listener
    const tickMs = readE2eTickMs()
    this.e2eNextMinuteMs =
      tickMs !== null
        ? (readE2eBaseMs() ?? Math.ceil((this.now().getTime() + 5_000) / 60_000) * 60_000)
        : null
    this.scheduleNext()
  }

  stop(): void {
    if (this.handle) clearTimeout(this.handle)
    this.handle = null
    this.listener = null
    this.e2eNextMinuteMs = null
  }

  /** 上一次发出的事件（没发过 → null） */
  get lastFiredPayload(): TimerFiredPayload | null {
    return this.lastFired
  }

  private scheduleNext(): void {
    const tickMs = readE2eTickMs()
    let delay: number
    if (tickMs !== null) {
      delay = tickMs
    } else {
      const now = this.now()
      delay = 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + ALIGN_SLACK_MS
    }
    this.handle = setTimeout(() => this.tick(), delay)
    // 不为一个计时器把进程留住（退出流程照常走）
    this.handle.unref?.()
  }

  /** 到点：同一本地分钟只发一次，然后排下一次（发事件的异常不打断计时） */
  tick(): void {
    this.handle = null
    try {
      const at = this.e2eNextMinuteMs !== null ? new Date(this.e2eNextMinuteMs) : this.now()
      if (this.e2eNextMinuteMs !== null) this.e2eNextMinuteMs += 60_000
      const payload = timerPayloadAt(at)
      if (payload.firedAt !== this.lastMinute) {
        this.lastMinute = payload.firedAt
        if (this.enabled() && this.listener) {
          this.lastFired = payload
          this.listener(payload)
        }
      }
    } catch (err) {
      log.warn(`timer tick failed: ${err instanceof Error ? err.message : err}`)
    } finally {
      if (this.listener) this.scheduleNext()
    }
  }
}

/** 主进程里唯一的内置 timer */
export const builtinTimer = new TimerSource()
