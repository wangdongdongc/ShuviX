/**
 * `DailyNotesCore` —— 日报业务核心（桌面与 iOS 单一真源）。
 *
 * 负责月内有日报的日子列举、单日摘录读取、本地日期与未来日期防写校验、
 * `_template.md` 优先模板建档与删除日报（先删笔记本会话再删文件）。
 */
import {
  DAILY_TEMPLATE_FILE,
  dailyExcerpt,
  dailyFileName,
  dayOfDailyFile,
  defaultDailyTemplate,
  isDayKey,
  localDayKey
} from '@shuvix/chat-protocol/dailyNotes'
import type { RegistryFsPort } from './fsPort'

export interface DailyNotesCoreDeps {
  fs: RegistryFsPort
  getDailyDir: () => string
  /** 默认模板标题的本地化文案（`t('daily.template.done')`） */
  doneHeading: () => string
  /** 删除某日报文件对应的打开中笔记本会话 */
  deleteNoteSession: (fileName: string) => Promise<string | null>
  /** 可选：写后持久化（iOS `flush()`） */
  flush?: () => Promise<void>
  /** 变更广播（`daily.changed`） */
  onChanged?: () => void
  /** 可选时钟（单测可注入） */
  now?: () => Date
}

export class DailyNotesCore {
  constructor(private readonly deps: DailyNotesCoreDeps) {}

  /** 入参校验：只接受合法且不晚于今天的本地日期 */
  assertWritableDay(day: string): void {
    if (!isDayKey(day)) throw new Error(`Invalid day: ${day}`)
    const today = localDayKey(this.deps.now ? this.deps.now() : new Date())
    if (day > today) {
      throw new Error(`Cannot write a daily report for a future day: ${day}`)
    }
  }

  /** 可见月里写了日报的日子（YYYY-MM-DD[]，month 为 1–12） */
  reportDaysInMonth(year: number, month: number): string[] {
    const dir = this.deps.getDailyDir()
    if (!this.deps.fs.exists(dir)) return []
    const prefix = `${year}-${String(month).padStart(2, '0')}-`
    let names: string[]
    try {
      names = this.deps.fs.listFiles(dir)
    } catch {
      return []
    }
    return names
      .map((name) => ({ name, day: dayOfDailyFile(name) }))
      .filter(
        (x): x is { name: string; day: string } =>
          !!x.day && x.day.startsWith(prefix) && this.deps.fs.isFile(this.deps.fs.join(dir, x.name))
      )
      .map((x) => x.day)
      .sort()
  }

  /** 那一天的日报摘录与路径；没有返回 null */
  reportOnDay(day: string): { excerpt: string; path: string } | null {
    if (!isDayKey(day)) return null
    const path = this.deps.fs.join(this.deps.getDailyDir(), dailyFileName(day))
    if (!this.deps.fs.isFile(path)) return null
    try {
      const content = this.deps.fs.readText(path)
      if (content === null) return null
      return { excerpt: dailyExcerpt(content), path }
    } catch {
      return null
    }
  }

  private templateSource(): string {
    const custom = this.deps.fs.join(this.deps.getDailyDir(), DAILY_TEMPLATE_FILE)
    if (this.deps.fs.isFile(custom)) {
      try {
        const text = this.deps.fs.readText(custom)
        if (text !== null) return text
      } catch {
        // 读不到就当没有
      }
    }
    return defaultDailyTemplate(this.deps.doneHeading())
  }

  /** 确保那一天的日报文件存在（不存在则按模板原子建档） */
  async ensureReportFile(
    day: string
  ): Promise<{ path: string; fileName: string; created: boolean }> {
    this.assertWritableDay(day)
    const dir = this.deps.getDailyDir()
    const fileName = dailyFileName(day)
    const path = this.deps.fs.join(dir, fileName)
    if (this.deps.fs.isFile(path)) return { path, fileName, created: false }
    if (this.deps.fs.exists(path)) throw new Error(`Not a file: ${path}`)
    this.deps.fs.writeText(path, this.templateSource(), { atomic: true })
    await this.deps.flush?.()
    return { path, fileName, created: true }
  }

  /** 删除日报：先删笔记本会话，再删文件，广播 `daily.changed` */
  async deleteReport(day: string): Promise<{ deleted: boolean; sessionId: string | null }> {
    if (!isDayKey(day)) throw new Error(`Invalid day: ${day}`)
    const fileName = dailyFileName(day)
    const sessionId = await this.deps.deleteNoteSession(fileName)
    const path = this.deps.fs.join(this.deps.getDailyDir(), fileName)
    if (!this.deps.fs.isFile(path)) return { deleted: false, sessionId }
    this.deps.fs.deleteFile(path)
    await this.deps.flush?.()
    this.deps.onChanged?.()
    return { deleted: true, sessionId }
  }
}
