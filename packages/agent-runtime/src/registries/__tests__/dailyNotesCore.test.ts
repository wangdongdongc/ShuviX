import { describe, expect, it, vi } from 'vitest'
import { defaultDailyTemplate } from '@shuvix/chat-protocol/dailyNotes'
import { DailyNotesCore, createMemoryRegistryFs } from '../index'

describe('DailyNotesCore', () => {
  it('DLY-01 reportDaysInMonth() 返回升序合法日期、覆盖闰年、忽略模板/非法日期/他月/子目录与空目录', () => {
    const emptyCore = new DailyNotesCore({
      fs: createMemoryRegistryFs(),
      getDailyDir: () => '/daily',
      doneHeading: () => '今天做了什么',
      deleteNoteSession: async () => null
    })
    expect(emptyCore.reportDaysInMonth(2026, 5)).toEqual([])

    const fs = createMemoryRegistryFs({
      '/daily/2026-05-12.md': '- B',
      '/daily/2026-05-03.md': '- A',
      '/daily/2026-04-30.md': '- Prev month',
      '/daily/2026-02-30.md': '- Invalid Feb 30',
      '/daily/2024-02-29.md': '- Leap day',
      '/daily/2024-02-01.md': '- Start of leap month',
      '/daily/_template.md': '## Template',
      '/daily/notes.md': 'Not a date',
      '/daily/2026-05-15.md/nested.txt': 'directory collision'
    })

    const core = new DailyNotesCore({
      fs,
      getDailyDir: () => '/daily',
      doneHeading: () => 'Done',
      deleteNoteSession: async () => null
    })

    expect(core.reportDaysInMonth(2026, 5)).toEqual(['2026-05-03', '2026-05-12'])
    expect(core.reportDaysInMonth(2026, 2)).toEqual([])
    expect(core.reportDaysInMonth(2024, 2)).toEqual(['2024-02-01', '2024-02-29'])
  })

  it('DLY-02 reportOnDay() 返回摘录与路径（模板空项摘录为空串、多条按 · 拼接），缺失或非法日期返回 null', () => {
    const fs = createMemoryRegistryFs({
      '/daily/2026-05-01.md': defaultDailyTemplate('今天做了什么'),
      '/daily/2026-05-02.md': [
        '---',
        'shuvix: daily v1',
        '---',
        '',
        '## 今天做了什么',
        '- 完成 **测试设计**',
        '- 修复 [Bug #42](https://example.com)',
        '- ',
        '<!-- 注释不入摘录 -->'
      ].join('\n')
    })

    const core = new DailyNotesCore({
      fs,
      getDailyDir: () => '/daily',
      doneHeading: () => '今天做了什么',
      deleteNoteSession: async () => null
    })

    expect(core.reportOnDay('2026-05-01')).toEqual({
      excerpt: '',
      path: '/daily/2026-05-01.md'
    })
    expect(core.reportOnDay('2026-05-02')).toEqual({
      excerpt: '完成 测试设计 · 修复 Bug #42',
      path: '/daily/2026-05-02.md'
    })
    expect(core.reportOnDay('2026-05-03')).toBeNull()
    expect(core.reportOnDay('2026-02-30')).toBeNull()
    expect(core.reportOnDay('bad')).toBeNull()
  })

  it('DLY-03 ensureReportFile() 模板优先级、幂等保留与同名目录占坑抛错', async () => {
    const customTemplate = '---\nshuvix: daily v1\n---\n\n## Custom\n- item\n'
    const fsWithTpl = createMemoryRegistryFs({
      '/daily/_template.md': customTemplate,
      '/daily/2026-05-05.md': '# Existing content',
      '/daily/2026-05-06.md/child.txt': 'dir collision'
    })
    const flush1 = vi.fn(async () => undefined)
    const coreWithTpl = new DailyNotesCore({
      fs: fsWithTpl,
      getDailyDir: () => '/daily',
      doneHeading: () => 'Done today',
      deleteNoteSession: async () => null,
      flush: flush1,
      now: () => new Date(2026, 4, 10)
    })

    // (1) 优先 _template.md 建档并 flush
    await expect(coreWithTpl.ensureReportFile('2026-05-10')).resolves.toEqual({
      path: '/daily/2026-05-10.md',
      fileName: '2026-05-10.md',
      created: true
    })
    expect(fsWithTpl.readText('/daily/2026-05-10.md')).toBe(customTemplate)
    expect(flush1).toHaveBeenCalledTimes(1)

    // (3) 已存在返回 created: false 且不覆盖原内容、不再 flush
    await expect(coreWithTpl.ensureReportFile('2026-05-05')).resolves.toEqual({
      path: '/daily/2026-05-05.md',
      fileName: '2026-05-05.md',
      created: false
    })
    expect(fsWithTpl.readText('/daily/2026-05-05.md')).toBe('# Existing content')
    expect(flush1).toHaveBeenCalledTimes(1)

    // (4) 同名目录占坑抛 Not a file
    await expect(coreWithTpl.ensureReportFile('2026-05-06')).rejects.toThrow(/not a file/i)

    // (2) 无 _template.md 时使用 defaultDailyTemplate(doneHeading())
    const fsNoTpl = createMemoryRegistryFs()
    const flush2 = vi.fn(async () => undefined)
    const coreNoTpl = new DailyNotesCore({
      fs: fsNoTpl,
      getDailyDir: () => '/daily',
      doneHeading: () => '今日完成',
      deleteNoteSession: async () => null,
      flush: flush2,
      now: () => new Date(2026, 4, 10)
    })
    await expect(coreNoTpl.ensureReportFile('2026-05-09')).resolves.toEqual({
      path: '/daily/2026-05-09.md',
      fileName: '2026-05-09.md',
      created: true
    })
    expect(fsNoTpl.readText('/daily/2026-05-09.md')).toBe(defaultDailyTemplate('今日完成'))
    expect(flush2).toHaveBeenCalledTimes(1)
  })

  it('DLY-04 assertWritableDay / ensureReportFile 固定时钟下放行今天与过去，拒绝未来与非法日期', async () => {
    const fs = createMemoryRegistryFs()
    const core = new DailyNotesCore({
      fs,
      getDailyDir: () => '/daily',
      doneHeading: () => 'Done',
      deleteNoteSession: async () => null,
      now: () => new Date(2026, 4, 10) // 2026-05-10
    })

    expect(() => core.assertWritableDay('2026-05-10')).not.toThrow()
    expect(() => core.assertWritableDay('2026-05-09')).not.toThrow()
    expect(() => core.assertWritableDay('2024-02-29')).not.toThrow()

    expect(() => core.assertWritableDay('2026-05-11')).toThrow(/future day/i)
    await expect(core.ensureReportFile('2026-05-11')).rejects.toThrow(/future day/i)

    for (const bad of ['2026-02-30', '2026-5-1', '../2026-05-10', '']) {
      expect(() => core.assertWritableDay(bad), bad).toThrow(/invalid day/i)
      await expect(core.ensureReportFile(bad), bad).rejects.toThrow(/invalid day/i)
    }
    expect(fs.listFiles('/daily')).toEqual([])
  })

  it('DLY-05 deleteReport() 先删会话再删文件并广播，允许删除未来既有文件，不存在不广播，非法日期抛错', async () => {
    const events: string[] = []
    const fs = createMemoryRegistryFs(
      {
        '/daily/2026-05-10.md': '- today',
        '/daily/2026-06-01.md': '- future existing'
      },
      {
        onDelete: (p) => events.push(`delete:${p}`)
      }
    )

    const flush = vi.fn(async () => {
      events.push('flush')
    })
    const onChanged = vi.fn(() => {
      events.push('changed')
    })
    const deleteNoteSession = vi.fn(async (fileName: string) => {
      events.push(`deleteNote:${fileName}`)
      return fileName === '2026-05-10.md' ? 'daily-sess-1' : null
    })

    const core = new DailyNotesCore({
      fs,
      getDailyDir: () => '/daily',
      doneHeading: () => 'Done',
      deleteNoteSession,
      flush,
      onChanged,
      now: () => new Date(2026, 4, 10)
    })

    await expect(core.deleteReport('2026-05-10')).resolves.toEqual({
      deleted: true,
      sessionId: 'daily-sess-1'
    })
    expect(fs.exists('/daily/2026-05-10.md')).toBe(false)
    expect(events).toEqual([
      'deleteNote:2026-05-10.md',
      'delete:/daily/2026-05-10.md',
      'flush',
      'changed'
    ])

    // 未来日期的既有文件也允许删除
    events.length = 0
    await expect(core.deleteReport('2026-06-01')).resolves.toEqual({
      deleted: true,
      sessionId: null
    })
    expect(fs.exists('/daily/2026-06-01.md')).toBe(false)
    expect(events).toEqual([
      'deleteNote:2026-06-01.md',
      'delete:/daily/2026-06-01.md',
      'flush',
      'changed'
    ])

    // 文件不存在返回 deleted: false 且不广播、不 flush
    events.length = 0
    await expect(core.deleteReport('2026-05-01')).resolves.toEqual({
      deleted: false,
      sessionId: null
    })
    expect(events).toEqual(['deleteNote:2026-05-01.md'])

    // 非法日期抛错
    events.length = 0
    await expect(core.deleteReport('2026-02-30')).rejects.toThrow(/invalid day/i)
    expect(events).toEqual([])
  })
})
