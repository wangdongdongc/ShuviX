import { afterEach, describe, expect, it, vi } from 'vitest'
import { DAILY_BOT_ID } from '../../bot/builtinBots'
import { parseBotDefinitionFile } from '../../bot/botFile'
import {
  BUILTIN_FILES_KEY,
  BUILTIN_SEED_MARKER,
  BotRegistryCore,
  createMemoryRegistryFs,
  type BuiltinBotTrustStore
} from '../index'

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function makeTrustStore(initial: Record<string, string> = {}): BuiltinBotTrustStore & {
  data: Map<string, string>
} {
  const data = new Map<string, string>(Object.entries(initial))
  return {
    data,
    get: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value)
    }
  }
}

const LEGACY_ZH_V2 = [
  '---',
  'shuvix: bot v2',
  `shuvix-id: ${DAILY_BOT_ID}`,
  'name: daily',
  'shuvix-displayName: 日报助手',
  'description: 每天傍晚翻一遍你最近的会话，维护需要持续跟进的事（跟踪项）。',
  'shuvix-bot-on:',
  '  - trigger: timer.fired',
  "    when: event.local.time == '18:00' && activeSessions(event.local.date) > 0",
  '    message: 整理自上次运行以来的会话，更新跟踪项。',
  '---',
  '',
  '## 我是谁',
  '',
  '我是这个用户的日报助手：每天傍晚被定时叫起来一次，翻一遍最近的会话，把需要持续跟进的事记成跟踪项。说话简短，结论先行。',
  '',
  '## 每次被叫起来时',
  '',
  '先加载 `builtin:tracking` 技能，照它整理跟踪项：翻看自上次运行以来有消息的会话和用户的日记，更新已有的项；用户自己说了还没完的事才直接新建，别的至多用 `suggest` 提议三条，建不建由用户定。',
  '',
  '## 记忆',
  '',
  '（用户告诉我的偏好记在这里：哪些事不用跟踪、进展怎么写更合适……）',
  ''
].join('\n')

afterEach(() => {
  vi.useRealTimers()
})

describe('BotRegistryCore', () => {
  it('REG-BT-01 首次按语言落种、删除幂等与信任撤权、伪造内置 id 降级与旧版安全升级', () => {
    // 1. 按语言首次落种 zh / en / ja
    for (const [lang, expectedDisplay] of [
      ['zh', '日记助手'],
      ['en', 'Diary'],
      ['ja', '日記']
    ] as const) {
      const fs = createMemoryRegistryFs()
      const trust = makeTrustStore()
      const onChanged = vi.fn()
      const registry = new BotRegistryCore({
        fs,
        getUserDir: () => '/user/bots',
        onChanged
      })
      registry.setBuiltinTrustStore(trust)

      registry.seedBuiltinBots(lang)

      expect(fs.exists('/user/bots/daily.md')).toBe(true)
      expect(fs.readText(`/user/bots/${BUILTIN_SEED_MARKER}`)).toContain('daily')
      expect(JSON.parse(trust.get(BUILTIN_FILES_KEY) ?? '{}')).toEqual({
        [DAILY_BOT_ID]: '/user/bots/daily.md'
      })
      const entry = registry.get('daily')
      expect(entry?.file.displayName).toBe(expectedDisplay)
      expect(registry.identityForFile(entry!.file, entry!.basePath)).toBe(DAILY_BOT_ID)
      expect(onChanged).toHaveBeenCalledTimes(1)
    }

    // 2. 删除 daily.md 后再次 seedBuiltinBots 不再重建，且 scanDir 撤销失效信任记录
    const fs = createMemoryRegistryFs()
    const trust = makeTrustStore()
    const registry = new BotRegistryCore({ fs, getUserDir: () => '/user/bots' })
    registry.setBuiltinTrustStore(trust)

    registry.seedBuiltinBots('zh')
    expect(registry.delete('daily')).toEqual({ success: true })
    expect(fs.exists('/user/bots/daily.md')).toBe(false)

    registry.seedBuiltinBots('zh')
    expect(fs.exists('/user/bots/daily.md')).toBe(false)
    expect(registry.listAll()).toEqual([])
    expect(JSON.parse(trust.get(BUILTIN_FILES_KEY) ?? '{}')).toEqual({})

    // 3. 伪造 shuvix-id: bot:builtin:daily 的非受信任文件 fail-closed 降级回 file.name
    fs.writeText(
      '/user/bots/forged.md',
      [
        '---',
        'shuvix: bot v2',
        `shuvix-id: ${DAILY_BOT_ID}`,
        'name: forged-bot',
        'description: Impostor',
        '---',
        '',
        'Body'
      ].join('\n')
    )
    const forged = registry.get('forged-bot')
    expect(forged).not.toBeNull()
    expect(forged!.file.objectId).toBe(DAILY_BOT_ID)
    expect(registry.identityForFile(forged!.file, forged!.basePath)).toBe('forged-bot')

    // 4. 旧版未改正文被 upgrade 升级；用户改过步骤节则整份不动
    const fsUpgrade = createMemoryRegistryFs({
      '/user/bots/daily.md': LEGACY_ZH_V2,
      [`/user/bots/${BUILTIN_SEED_MARKER}`]: 'daily\n'
    })
    const upgradeTrust = makeTrustStore({
      [BUILTIN_FILES_KEY]: JSON.stringify({ [DAILY_BOT_ID]: '/user/bots/daily.md' })
    })
    const onUpgradeChanged = vi.fn()
    const upgradeRegistry = new BotRegistryCore({
      fs: fsUpgrade,
      getUserDir: () => '/user/bots',
      onChanged: onUpgradeChanged
    })
    upgradeRegistry.setBuiltinTrustStore(upgradeTrust)

    upgradeRegistry.seedBuiltinBots('zh')
    expect(onUpgradeChanged).toHaveBeenCalledTimes(1)
    expect(upgradeRegistry.get('daily')?.file.displayName).toBe('日记助手')
    expect(fsUpgrade.readText('/user/bots/daily.md')).toContain('shuvix://daily/')

    // 用户改过「每次被叫起来时」一节 → 整份不动
    const customized = LEGACY_ZH_V2.replace(
      '先加载 `builtin:tracking` 技能',
      '先加载 `builtin:tracking` 技能（用户自定义）'
    )
    const fsCustom = createMemoryRegistryFs({
      '/user/bots/daily.md': customized,
      [`/user/bots/${BUILTIN_SEED_MARKER}`]: 'daily\n'
    })
    const customTrust = makeTrustStore({
      [BUILTIN_FILES_KEY]: JSON.stringify({ [DAILY_BOT_ID]: '/user/bots/daily.md' })
    })
    const onCustomChanged = vi.fn()
    const customRegistry = new BotRegistryCore({
      fs: fsCustom,
      getUserDir: () => '/user/bots',
      onChanged: onCustomChanged
    })
    customRegistry.setBuiltinTrustStore(customTrust)

    customRegistry.seedBuiltinBots('zh')
    expect(onCustomChanged).not.toHaveBeenCalled()
    expect(fsCustom.readText('/user/bots/daily.md')).toBe(customized)
  })

  it('REG-BT-02 createNew 避让占用名与盖 UUIDv7、改名迁移与重名防误迁、归档/恢复冲突与路径安全', () => {
    const fs = createMemoryRegistryFs({
      '/user/bots/archived/archived-slot.md': [
        '---',
        'shuvix: bot v2',
        'name: my-bot-3',
        'description: Archived slot',
        '---',
        'Body'
      ].join('\n'),
      '/user/secret.md': 'outside'
    })
    const boundNames = new Set<string>()
    const onRename = vi.fn()
    const onChanged = vi.fn()
    const registry = new BotRegistryCore({
      fs,
      getUserDir: () => '/user/bots',
      listBoundBotNames: () => [...boundNames],
      onRename,
      onChanged
    })

    // createNew：my-bot -> my-bot-2；再避开归档 my-bot-3 与 listBoundBotNames 占用的 my-bot-4 -> my-bot-5
    const b1 = registry.createNew()
    expect(b1).toEqual({ success: true, name: 'my-bot', fileName: 'my-bot.md' })
    expect(
      parseBotDefinitionFile(fs.readText('/user/bots/my-bot.md')!, 'my-bot')?.objectId
    ).toMatch(UUID_V7_RE)

    const b2 = registry.createNew()
    expect(b2).toEqual({ success: true, name: 'my-bot-2', fileName: 'my-bot-2.md' })

    boundNames.add('my-bot-4')
    const b3 = registry.createNew()
    expect(b3).toEqual({ success: true, name: 'my-bot-5', fileName: 'my-bot-5.md' })

    // noteWriting + 改名写入 + noteWritten 触发 onRename 与 300ms 防抖 onChanged
    vi.useFakeTimers()
    onChanged.mockClear()

    const path1 = '/user/bots/my-bot.md'
    registry.noteWriting(path1)
    const raw1 = fs.readText(path1)!
    fs.writeText(path1, raw1.replace('name: my-bot', 'name: helper-bot'))
    registry.noteWritten()

    expect(onRename).toHaveBeenCalledTimes(1)
    expect(onRename).toHaveBeenCalledWith('my-bot', 'helper-bot')
    expect(onChanged).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    expect(onChanged).toHaveBeenCalledTimes(1)

    // 重名冲突时不误迁（把 my-bot-2.md 改为已存在的 helper-bot）
    onRename.mockClear()
    const path2 = '/user/bots/my-bot-2.md'
    registry.noteWriting(path2)
    const raw2 = fs.readText(path2)!
    fs.writeText(path2, raw2.replace('name: my-bot-2', 'name: helper-bot'))
    registry.noteWritten()
    expect(onRename).not.toHaveBeenCalled()
    vi.advanceTimersByTime(300)
    vi.useRealTimers()

    // 恢复 my-bot-2 名字以便测试归档与恢复冲突
    fs.writeText(path2, raw2)
    registry.listAll()

    // archive 成功
    expect(registry.archive('my-bot-2')).toEqual({ success: true })
    expect(fs.exists('/user/bots/archived/my-bot-2.md')).toBe(true)

    // 目标归档文件已存在时 archive 拒绝
    fs.writeText('/user/bots/my-bot-2.md', raw2)
    const dupArchive = registry.archive('my-bot-2')
    expect(dupArchive.success).toBe(false)
    expect(dupArchive.error).toContain('already exists')

    // restore 遇同名文件时拒绝
    const fileConflict = registry.restore('my-bot-2.md')
    expect(fileConflict.success).toBe(false)
    expect(fileConflict.error).toContain('already exists')

    // 删除同名文件，改用不同文件名但声明同名 name: my-bot-2 → restore 遇同名活跃 bot 拒绝
    fs.deleteFile('/user/bots/my-bot-2.md')
    fs.writeText('/user/bots/alias-bot.md', raw2)
    const nameConflict = registry.restore('my-bot-2.md')
    expect(nameConflict.success).toBe(false)
    expect(nameConflict.error).toContain('already in use')

    // 删掉冲突文件后 restore 成功
    fs.deleteFile('/user/bots/alias-bot.md')
    expect(registry.restore('my-bot-2.md')).toEqual({ success: true })
    expect(registry.get('my-bot-2')).not.toBeNull()

    // deleteByFile 拒绝路径穿越
    for (const badName of [
      '../secret.md',
      'a/b.md',
      'a\\b.md',
      '.hidden.md',
      'bad.txt',
      'missing.md'
    ]) {
      expect(registry.deleteByFile(badName).success, badName).toBe(false)
    }
    expect(fs.exists('/user/secret.md')).toBe(true)
  })
})
