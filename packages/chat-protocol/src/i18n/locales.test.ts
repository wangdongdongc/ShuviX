import { describe, it, expect } from 'vitest'
import en from './locales/en.json'
import zh from './locales/zh.json'
import ja from './locales/ja.json'
import { PERMISSION_RISKS } from '../types/permissionReview'

/**
 * 三语键集合齐平 —— UI 文案的唯一真源就是这三份 JSON，缺键的表现是界面上直接
 * 露出 `toolCall.imageMissing` 这样的原始键名（i18next 的兜底），而不是报错。
 * 加文案时漏译一门语言几乎无感，故用一条常驻断言把它钉住。
 */
function flatten(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    flatten(child, prefix ? `${prefix}.${key}` : key)
  )
}

/** a 有而 b 没有的键（排序后便于读失败输出） */
function missing(a: string[], b: string[]): string[] {
  const known = new Set(b)
  return a.filter((k) => !known.has(k)).sort()
}

/** 按扁平键路径取叶子值（非字符串叶子返回 undefined） */
function leaf(value: unknown, path: string): string | undefined {
  const found = path
    .split('.')
    .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value)
  return typeof found === 'string' ? found : undefined
}

/** 一句文案里的 `{{x}}` 插值名（去重、排序） */
function placeholders(text: string): string[] {
  const names = [...text.matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)].map((m) => m[1])
  return [...new Set(names)].sort()
}

describe('i18n 语言包', () => {
  const keys = { en: flatten(en), zh: flatten(zh), ja: flatten(ja) }

  it('zh / ja 与 en 的键集合完全一致', () => {
    expect({
      zhMissing: missing(keys.en, keys.zh),
      zhExtra: missing(keys.zh, keys.en),
      jaMissing: missing(keys.en, keys.ja),
      jaExtra: missing(keys.ja, keys.en)
    }).toEqual({ zhMissing: [], zhExtra: [], jaMissing: [], jaExtra: [] })
  })

  it('键数量三语相等', () => {
    expect(keys.en.length).toBeGreaterThan(0)
    expect([keys.zh.length, keys.ja.length]).toEqual([keys.en.length, keys.en.length])
  })

  /**
   * L：`bot.*` 里的插值就是那句话点名的对象（空态里 bot 的名字）—— 一门语言漏了 `{{name}}`，
   * 运行期不报错，只是那句话里少了它本该点名的东西
   * （i18next 对缺参的插值露出原始占位符）。键集合齐平那条断言看不见这种漏译。
   */
  it('L-1 bot.* 每个键的 {{x}} 占位符集合三语一致', () => {
    const botKeys = keys.en.filter((k) => k.startsWith('bot.'))
    expect(botKeys).toContain('bot.emptyHint')
    // 抽一句钉住「确实在比较插值」：emptyHint 三语都点名 bot 的名字
    expect(placeholders(leaf(en, 'bot.emptyHint')!)).toEqual(['name'])

    const drift = Object.fromEntries(
      botKeys
        .map((k) => [
          k,
          {
            en: placeholders(leaf(en, k) ?? ''),
            zh: placeholders(leaf(zh, k) ?? ''),
            ja: placeholders(leaf(ja, k) ?? '')
          }
        ])
        .filter(([, v]) => {
          const { en: a, zh: b, ja: c } = v as Record<'en' | 'zh' | 'ja', string[]>
          return a.join() !== b.join() || a.join() !== c.join()
        })
    )
    expect(drift).toEqual({})
  })

  /**
   * L-2：会话内切换档案（输入框的档案选择器 + 「默认项目/聊天智能体」设置组）已下线，
   * 它们的文案不该还留在语言包里 —— 留着的键没有任何 UI 会读，却会让下一个人以为那个入口
   * 还在。`shuvix-session-awareness` 随后也整个退役，它给用户看的那句文案
   * （`tool.subAgentSessionAwareness`）同样不该留。zh / ja 的键集合由上面那条齐平断言自动跟随。
   */
  it('L-2 en 无 agentProfile.* 与默认智能体设置组的键；会话感知文案三语都已删', () => {
    expect(keys.en.filter((k) => k.startsWith('agentProfile.'))).toEqual([])
    // 按叶名匹配而不钉死章节：这组键曾在 settings 章节下，搬到别的章节复活同样算复活
    const GONE =
      /\.(defaultAgentGroup|defaultAgentGroupDesc|defaultProjectAgentRow|defaultProjectAgentDesc|defaultChatAgentRow|defaultChatAgentDesc)$/
    expect(keys.en.filter((k) => GONE.test(k))).toEqual([])

    // `shuvix-session-awareness` 这个键本身也退役了（子会话的 agent_profile 只看「不是基座」），
    // 它给用户看的那句定义随之一起走 —— 留着的文案会让下一个人以为卡片上还有这一行
    for (const lang of ['en', 'zh', 'ja'] as const) {
      expect(keys[lang], lang).not.toContain('tool.subAgentSessionAwareness')
    }
    // 正控制组：邻居键还在
    expect(keys.en).toContain('tool.subAgentPromptBlocks')
    // 提示词块取代了指令文件清单与项目感知两个键（2026-11-13）：它们在卡片上的文案随之下线
    for (const lang of ['en', 'zh', 'ja'] as const) {
      expect(keys[lang], lang).not.toContain('tool.subAgentProjectAwareness')
      expect(keys[lang], lang).not.toContain('tool.subAgentInstructionFiles')
    }
  })

  /**
   * L-3：侧栏只剩一个知识库分组。旧 wiki 整体拆除后，它那两条文案（`sidebar.wikiGroup` /
   * `sidebar.wikiEmpty`）与 `notebook.frontmatter.wiki*` 一并下线 —— 留着会让下一个读语言包的人
   * 以为侧栏还有第二个知识库分组。
   */
  it('L-3 sidebar.knowledgeGroup 三语都非空；旧 wiki 的文案键三语都已下线', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      expect(leaf(bundle, 'sidebar.knowledgeGroup'), lang).toBeTruthy()
      const wikiKeys = flatten(bundle).filter((k) => /(^|\.)wiki/i.test(k))
      expect(wikiKeys, lang).toEqual([])
    }
    expect(leaf(en, 'sidebar.knowledgeGroup')).toBe('Knowledge Base')
  })

  /**
   * H-1：mermaid 卡片上的文案。`diagramGenerating` 是流式期间那一行占位（「已写多少行」），
   * 一门语言漏了 `{{lines}}` 运行期不报错，只是那一行里露出原始占位符 —— 齐平断言只比键，看不见。
   * 另外三句是三颗按钮上唯一的字：`diagramUnfold` / `diagramFold` 是就地「展开 / 收起」（工具栏一颗、
   * 图底下一条，同一个开关的两种状态），`diagramExpand` 是「放大查看」弹窗。空串会留下一个只有图标、
   * 说不出自己干什么的按钮；两句撞成一样，用户就分不清哪颗是就地展开、哪颗是弹窗 —— 所以每门语言
   * 里三句两两不同，都不带插值（没有要填的东西）。en 的三句钉死：e2e 与 DOM 单测按 i18n.t 取，
   * 这里是唯一看得见「Expand 现在是就地展开、弹窗改叫 Full size」的地方。
   */
  it('H-1 message.diagramGenerating 三语都只插 {{lines}}；diagramExpand / diagramUnfold / diagramFold 三语都非空、不含插值、两两不同', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const generating = leaf(bundle, 'message.diagramGenerating')
      expect(generating, `${lang} 缺 message.diagramGenerating`).toBeTypeOf('string')
      expect(placeholders(generating!), lang).toEqual(['lines'])
      const texts = ['diagramExpand', 'diagramUnfold', 'diagramFold'].map((key) => {
        const text = leaf(bundle, `message.${key}`)
        expect(text?.trim(), `${lang} message.${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} message.${key}`).toEqual([])
        return text!.trim()
      })
      expect(new Set(texts).size, `${lang}: ${JSON.stringify(texts)}`).toBe(3)
    }
    expect(leaf(en, 'message.diagramExpand')).toBe('Full size')
    expect(leaf(en, 'message.diagramUnfold')).toBe('Expand')
    expect(leaf(en, 'message.diagramFold')).toBe('Collapse')
  })

  /**
   * L-5：交互图卡片的五句文案。`interactiveBuilding` 是围栏写完之前那一行占位（「已写多少行」），
   * 一门语言漏了 `{{lines}}` 运行期不报错，只是那一行里露出原始占位符；其余四句（卡片名、重跑、
   * iframe 标题、「只在桌面端运行」）是按钮与卡片上唯一的字，空串会留下一个说不出自己是什么的控件，
   * 也都不该有插值 —— 它们没有要填的东西。
   */
  it('L-5 message.interactiveBuilding 三语都只插 {{lines}}；另外四句三语都非空、不含插值', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const building = leaf(bundle, 'message.interactiveBuilding')
      expect(building, `${lang} 缺 message.interactiveBuilding`).toBeTypeOf('string')
      expect(placeholders(building!), lang).toEqual(['lines'])
      for (const key of [
        'interactive',
        'interactiveRerun',
        'interactiveFrameTitle',
        'interactiveDesktopOnly'
      ]) {
        const text = leaf(bundle, `message.${key}`)
        expect(text?.trim(), `${lang} message.${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} message.${key}`).toEqual([])
      }
    }
  })

  /**
   * L-4：KnowledgeGroup / ProjectKnowledgeFolder 组件读的每个键在 en 里都是非空字符串（zh / ja 由齐平断言跟随）。
   * 缺键的表现是侧栏直接露出 `knowledge.badgeStale` 这样的原始键名 —— 组件不报错，只有肉眼
   * 能发现。清单与组件里的 t() 调用逐一对应，改组件时同步这里。
   */
  it('L-4 KnowledgeGroup / ProjectKnowledgeFolder 用到的键在 en 里齐全且非空', () => {
    const KNOWLEDGE_GROUP_KEYS = [
      'sidebar.knowledgeGroup',
      'sidebar.knowledgeEmpty',
      'sidebar.projectKnowledge',
      'sidebar.projectKnowledgeHint',
      'sidebar.projectKnowledgeEmpty',
      'panel.filesRefresh',
      'knowledge.badgeDraft',
      'knowledge.badgeVerified',
      'knowledge.badgeVerifiedOutdated',
      'knowledge.badgeStale',
      'knowledge.badgeDeprecated',
      'knowledge.openFolder',
      'knowledge.revealFile',
      'knowledge.copyPath'
    ]
    const missingOrEmpty = KNOWLEDGE_GROUP_KEYS.filter((k) => !leaf(en, k)?.trim())
    expect(missingOrEmpty).toEqual([])
  })

  /**
   * L-6..8：自动审查在界面上的文案 —— 工具卡的「审查中」/「已审查」、询问卡片上的审查意见、设置里的
   * 开关。缺键的表现是卡片上露出 `toolCall.reviewRisk.high` 这样的原始键名；`reviewedHint` 漏了
   * `{{risk}}` 运行期不报错，只是那句悬停提示里少了风险等级；多出一个插值则会露出原始占位符 ——
   * 其余几句都不该有要填的东西（审查员写的那句是拼在 hint 后面的，不走插值）。
   * 风险四档的说法一旦撞了（两档同字），盾牌的悬停提示就分不出轻重。
   */
  const REVIEW_KEYS = [
    'toolCall.reviewingHint',
    'toolCall.reviewedHint',
    'toolCall.reviewNoSummary',
    'toolCall.reviewReasonLabel',
    'toolCall.reviewRisk.low',
    'toolCall.reviewRisk.medium',
    'toolCall.reviewRisk.high',
    'toolCall.reviewRisk.critical'
  ]

  it('L-6 自动审查的文案三语都有且非空', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of REVIEW_KEYS) {
        expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
      }
    }
  })

  it('L-7 reviewedHint 三语都恰好只插 {{risk}}；其余这些键都不含插值', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of REVIEW_KEYS) {
        const expected = key === 'toolCall.reviewedHint' ? ['risk'] : []
        expect(placeholders(leaf(bundle, key) ?? ''), `${lang} ${key}`).toEqual(expected)
      }
    }
  })

  it('L-8 toolCall.reviewRisk 的子键三语都与 PERMISSION_RISKS 逐项相等；同一语言四个说法两两不同', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const risks = (bundle as { toolCall: { reviewRisk: Record<string, string> } }).toolCall
        .reviewRisk
      expect(Object.keys(risks), lang).toEqual([...PERMISSION_RISKS])
      const labels = Object.values(risks)
      expect(new Set(labels).size, `${lang} ${labels.join(' / ')}`).toBe(labels.length)
    }
  })

  /**
   * EO-52：「用别的应用打开这个链接？」询问框的六句文案（面板、主窗口、设置、悬浮聊天、widget
   * 共用这一份）。目标地址与发起者是不可信字符串，由 services/externalOpen 逐行拼进 detail ——
   * 这几句里一旦出现 `{{x}}`，就是又有人把地址交给了 i18next 插值（插值会连地址里写的 `{{…}}`
   * 一起换掉，框里显示的就不是要打开的那个地址了）。旧的 `browser.external.*` 是它上一个家，
   * 留着会有人继续往那儿加文案。open 与 cancel 同字，两个按钮就分不出来。
   */
  it('EO-52 externalOpen.* 六句三语都非空、都不含 {{x}} 插值，open ≠ cancel；旧的 browser.external.* 三语都已下线', () => {
    const EXTERNAL_KEYS = ['title', 'fromPanel', 'fromWidget', 'hint', 'open', 'cancel'].map(
      (name) => `externalOpen.${name}`
    )
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of EXTERNAL_KEYS) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual([])
      }
      expect(leaf(bundle, 'externalOpen.open'), lang).not.toBe(leaf(bundle, 'externalOpen.cancel'))
      const oldKeys = flatten(bundle).filter((k) => /^browser\.external(\.|$)/.test(k))
      expect(oldKeys, lang).toEqual([])
    }
    // 正控制组：确实读到了那几句（取错路径时上面的「非空」断言会先失败，这里再钉一句原文）
    expect(leaf(en, 'externalOpen.open')).toBe('Open')
  })

  /**
   * P3-13-26：监控页换成 durable 的数之后 —— interrupted 相位、已暂停的请求日志横幅是新的；孤儿徽章、累计计数器、
   * 分支摘要相位的文案三语都下线；队列只剩两个数，命中率不再插调用次数。花费、会话总花费的文案 2026-11-09 随花费一起下线。
   */
  it('P3-13-26 monitor copy: the new keys in all three languages, the removed ones in none', () => {
    const ADDED = ['settings.httpLogPausedHint', 'settings.agentMonitorPhase_interrupted']
    const REMOVED = [
      'settings.agentMonitorOrphan',
      'settings.agentMonitorOrphanHint',
      'settings.agentMonitorCounters',
      'settings.agentMonitorFieldCounters',
      'settings.agentMonitorPhase_branch_summary',
      'settings.agentMonitorFieldCost',
      'settings.agentMonitorFieldSessionCost',
      'settings.agentMonitorCostUnpriced',
      'panel.agentCostTitle',
      'panel.agentCostUnpricedTitle'
    ]
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const present = new Set(flatten(bundle))
      for (const key of ADDED) expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
      for (const key of REMOVED) expect(present.has(key), `${lang} ${key}`).toBe(false)
      expect(leaf(bundle, 'settings.agentMonitorFieldQueue'), lang).not.toContain('nextTurn')
      expect(
        placeholders(leaf(bundle, 'settings.agentMonitorCacheHit') ?? ''),
        `${lang} agentMonitorCacheHit`
      ).toEqual(['percent'])
    }
  })

  it('P3-11-11 队列：「下一轮」那一档的键都去掉了；撤回的文案三语齐全（插值对得上）', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const present = new Set(flatten(bundle))
      for (const key of ['queue.nextTurn', 'queue.nextTurnHint']) {
        expect(present.has(key), `${lang} ${key}`).toBe(false)
      }
      for (const key of ['queue.withdraw', 'queue.withdrawHint', 'queue.alreadyPlaced']) {
        expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
      }
      expect(placeholders(leaf(bundle, 'queue.withdrawFailed') ?? ''), lang).toEqual(['error'])
    }
  })

  /**
   * LOC-1 订阅登录：三家各自的按钮与说明、浏览器登录的提示与粘贴地址那一栏，三语都有、都不是空串 ——
   * 界面按 `settings.oauthProviders.<slug>` 取文案、缺了退回通用那句，所以漏译不报错，只是悄悄变成通用文案。
   */
  it('LOC-1 subscription sign-in copy: per-provider label and description, browser hint, paste field', () => {
    const KEYS = [
      ...['xai', 'kimi-coding', 'openai'].flatMap((slug) => [
        `settings.oauthProviders.${slug}.signIn`,
        `settings.oauthProviders.${slug}.desc`
      ]),
      'settings.oauthBrowserHint',
      'settings.oauthManualLabel',
      'settings.oauthManualSubmit'
    ]
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of KEYS) expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
    }
  })
  /**
   * MDM：md 扩展元数据的界面文案（2026-10-10）—— 补缺值改在卡片自己的行上（小标 / 没保存上 / 未生效），
   * 「ShuviX 设置」条只剩内置 hook / 安全策略的停用开关，侧栏行菜单有同一个开关。分配 / 换新 id 与
   * 「正在保存」那一套 UI 已经没有，它们的文案三语都应下线。
   */
  it('MDM-1 停用开关与补缺小标的文案三语都有且非空；metaWriteFailed 恰插 {{reason}}，其余不含插值', () => {
    const KEYS = [
      'sidebar.disabledBadge',
      'common.enable',
      'common.disable',
      ...[
        'metaTitle',
        'metaHint',
        'metaEnabled',
        'metaHookDisabled',
        'metaPolicyDisabled',
        'metaWriteFailed',
        'fillTagHint',
        'fillSaveFailed',
        'fillNotApplied'
      ].map((k) => `notebook.frontmatter.${k}`)
    ]
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of KEYS) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual(
          key === 'notebook.frontmatter.metaWriteFailed' ? ['reason'] : []
        )
      }
    }
  })

  it('MDM-2 已下线的 id 分配 / 换新 / 保存中文案三语都没有', () => {
    const REMOVED = [
      'metaSaving',
      'metaNotSaved',
      'metaCannotAssign',
      'metaDeclared',
      'metaRegenerate',
      'metaRegenerateHint',
      'metaNoId',
      'metaMalformed',
      'metaAssign'
    ].map((k) => `notebook.frontmatter.${k}`)
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const present = new Set(flatten(bundle))
      for (const key of REMOVED) expect(present.has(key), `${lang} ${key}`).toBe(false)
    }
  })

  it('CM-L1 命令分类模型一行的说明三语都点名策略读的属性 object.risk 与豁免的类别 read_only（写策略的人要靠它找到字段）', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const desc = leaf(bundle, 'settings.classifierModelRowDesc')
      expect(desc, lang).toBeDefined()
      expect(desc, lang).toContain('object.risk')
      expect(desc, lang).toContain('read_only')
      for (const key of ['settings.classifierModelRow', 'settings.classifierModelNone']) {
        expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
      }
    }
  })

  it('CM-L2 分类器日志页的文案三语齐全：classifierLog.* 每个叶子非空、子页标签与 command-risk 场景名在；状态恰六种且同一门语言里标签互不相同；hint 恰插值 {{max}}', () => {
    const STATUSES = ['ok', 'incomplete', 'failed', 'timeout', 'aborted', 'misconfigured']
    const enKeys = flatten(en).filter((k) => k.startsWith('settings.classifierLog.'))
    expect(enKeys.length).toBeGreaterThan(0)
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const langKeys = flatten(bundle).filter((k) => k.startsWith('settings.classifierLog.'))
      expect(langKeys.sort(), lang).toEqual([...enKeys].sort())
      for (const key of langKeys) expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()

      expect(leaf(bundle, 'settings.monitorSubTabClassifier')?.trim(), lang).toBeTruthy()
      expect(leaf(bundle, 'settings.classifierLog.scenes.command-risk')?.trim(), lang).toBeTruthy()

      const statusKeys = langKeys
        .filter((k) => k.startsWith('settings.classifierLog.status.'))
        .map((k) => k.slice('settings.classifierLog.status.'.length))
      expect(statusKeys.sort(), lang).toEqual([...STATUSES].sort())
      const labels = STATUSES.map((s) => leaf(bundle, `settings.classifierLog.status.${s}`))
      expect(new Set(labels).size, `${lang} ${labels.join(' / ')}`).toBe(STATUSES.length)

      const hint = leaf(bundle, 'settings.classifierLog.hint')!
      expect(placeholders(hint), lang).toEqual(['max'])
      for (const key of langKeys.filter((k) => k !== 'settings.classifierLog.hint')) {
        expect(placeholders(leaf(bundle, key)!), `${lang} ${key}`).toEqual([])
      }
    }
  })

  it('LOC-TS-1 / LOC-TS-2 / LOC-TS-3 只提供分类模型的提供商（TypeSafe）：提示与标签三语都非空；提示恰插 {{name}}，标签与其悬停说明不含插值且互不相同', () => {
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const hint = leaf(bundle, 'settings.classifierOnlyProviderHint')
      const tag = leaf(bundle, 'settings.classifierTag')
      const tagTitle = leaf(bundle, 'settings.classifierTagTitle')
      for (const [key, text] of Object.entries({ hint, tag, tagTitle })) {
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
      }
      expect(placeholders(hint!), lang).toEqual(['name'])
      expect(placeholders(tag!), lang).toEqual([])
      expect(placeholders(tagTitle!), lang).toEqual([])
      expect(tag, lang).not.toBe(tagTitle)
    }
  })

  /**
   * UPD-L1：无头运行时关于页的手动更新区块（说明 / 没有命令时的说明 / 复制钮的两种状态）。命令本身是代码拼的，
   * 不进文案，所以四句都不含插值；zh / ja 不能是没翻的英文原文；复制钮的两种状态在同一门语言里得分得清。
   */
  it('UPD-L1 about 的手动更新四句三语都非空、不含插值，zh / ja 与 en 不同；复制 ≠ 已复制', () => {
    const KEYS = [
      'about.updateManual',
      'about.updateManualNoCommand',
      'about.copyCommand',
      'about.commandCopied'
    ]
    for (const key of KEYS) {
      for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text!), `${lang} ${key}`).toEqual([])
        expect(text!, `${lang} ${key}`).not.toMatch(/\{\{|\}\}/)
      }
      expect(leaf(zh, key), `zh ${key}`).not.toBe(leaf(en, key))
      expect(leaf(ja, key), `ja ${key}`).not.toBe(leaf(en, key))
    }
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      expect(leaf(bundle, 'about.copyCommand'), lang).not.toBe(leaf(bundle, 'about.commandCopied'))
      expect(leaf(bundle, 'about.updateManual'), lang).not.toBe(
        leaf(bundle, 'about.updateManualNoCommand')
      )
    }
  })

  /**
   * HL-1：对话流里扣下的图片（HeldImage）上的三句 —— 没有 alt 时的兜底文字、远端占位的悬停说明（点名要去取的
   * 主机）、非远端占位的悬停说明。`imageClickToLoad` 漏了 `{{host}}` 运行期不报错，只是说明里少了那个主机 ——
   * 用户点之前看不到要连去哪；多出一个插值则会露出原始占位符。三句撞成同字，兜底文字与说明就分不出来。
   */
  it('HL-1 message.imageAltFallback / imageClickToLoad / imageNotShown 三语都非空；imageClickToLoad 恰插 {{host}}，另两句不含插值；同一门语言里三句两两不同', () => {
    const KEYS = ['imageAltFallback', 'imageClickToLoad', 'imageNotShown'].map(
      (name) => `message.${name}`
    )
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const texts = KEYS.map((key) => {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual(
          key === 'message.imageClickToLoad' ? ['host'] : []
        )
        return text!.trim()
      })
      expect(new Set(texts).size, `${lang}: ${JSON.stringify(texts)}`).toBe(KEYS.length)
    }
  })

  /**
   * AT-L1：已归档的跟踪项挪到设置 → 已归档 → 跟踪项（2026-11-14）。新的三句三语都有、非空、不含插值；
   * 收件箱里那个归档开关、恢复按钮、「再显示 N 项」的文案三语都已下线（复数形式的 `_one` / `_other` 也是）。
   */
  it('AT-L1 settings.archivedSubTabTracking / archivedTrackingEmpty / archivedTrackingRestore 三语都有；收件箱的归档 / 恢复文案三语都已下线', () => {
    const ADDED = [
      'archivedSubTabTracking',
      'archivedTrackingEmpty',
      'archivedTrackingRestore'
    ].map((name) => `settings.${name}`)
    const REMOVED = [
      'trackingRestore',
      'trackingArchivedCount',
      'trackingArchivedCount_one',
      'trackingArchivedCount_other',
      'trackingShowMore',
      'trackingShowMore_one',
      'trackingShowMore_other'
    ].map((name) => `inbox.${name}`)
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of ADDED) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual([])
      }
      const present = new Set(flatten(bundle))
      for (const key of REMOVED) expect(present.has(key), `${lang} ${key}`).toBe(false)
    }
  })

  /**
   * AF-23：ask 结构化表单（text + secret）新增的 6 个 pendingInputs 键与敏感输入显隐按钮 2 个键在三语中齐全非空。
   */
  it('AF-23 pendingInputs 表单 6 键（recordSubmittedFields 恰插 {{count}}）与 input.secretHide / secretShow 三语齐全非空', () => {
    const FORM_KEYS = [
      'pendingInputs.formSecretHint',
      'pendingInputs.formSecretBadge',
      'pendingInputs.formSubmit',
      'pendingInputs.otherPlaceholderForm',
      'pendingInputs.recordSubmittedFields',
      'pendingInputs.recordNotProvided',
      'input.secretHide',
      'input.secretShow'
    ]
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of FORM_KEYS) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual(
          key === 'pendingInputs.recordSubmittedFields' ? ['count'] : []
        )
      }
      expect(leaf(bundle, 'input.secretHide'), lang).not.toBe(leaf(bundle, 'input.secretShow'))
    }
  })

  /**
   * UHI-PR-04：对话历史用户消息定位器新增的 6 个 chat.userHistory* 键在 zh/en/ja 中齐全非空，
   * 且 userHistoryImages 恰含 {{count}} 插值。
   */
  it('UHI-PR-04 chat.userHistory* 四键三语齐全非空且 userHistoryImages 含 {{count}}', () => {
    const KEYS = [
      'chat.userHistoryOutline',
      'chat.userHistoryLoadOlder',
      'chat.userHistoryImage',
      'chat.userHistoryImages'
    ]
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      for (const key of KEYS) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual(
          key === 'chat.userHistoryImages' ? ['count'] : []
        )
      }
    }
  })

  /**
   * TC-09：手动压缩（/compact）三语完整与插值对齐。
   */
  it('TC-09 compact.*（11 键）与 run.compactingReasonManual 三语齐全非空，compact.failed 恰含 {{error}}', () => {
    const COMPACT_KEYS = [
      'compact.dividerLabel',
      'compact.commandDescription',
      'compact.placeholder',
      'compact.busy',
      'compact.interrupted',
      'compact.alreadyCompacting',
      'compact.nothingToCompact',
      'compact.noModel',
      'compact.unsupported',
      'compact.closed',
      'compact.failed'
    ]
    const ALL_KEYS = [...COMPACT_KEYS, 'run.compactingReasonManual']
    expect(COMPACT_KEYS).toHaveLength(11)
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const compactSectionKeys = flatten(bundle).filter((k) => k.startsWith('compact.'))
      expect(compactSectionKeys.sort(), lang).toEqual([...COMPACT_KEYS].sort())
      for (const key of ALL_KEYS) {
        const text = leaf(bundle, key)
        expect(text?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(text ?? ''), `${lang} ${key}`).toEqual(
          key === 'compact.failed' ? ['error'] : []
        )
      }
    }
  })

  /**
   * I18N-01：智能体监视迁入设置 → 监视器后，胶囊提示 `panel.agentChipTitle` 不再指向右栏面板，
   * 且 `panel.agentFilter*` 筛选栏旧键已在三语中清理。
   */
  it('I18N-01 panel.agentChipTitle 三语均恰含 {{name}}、{{profile}} 且不含旧右栏文案；panel.agentFilter* 已清理', () => {
    const LEGACY_PHRASES = ['智能体面板', 'Agents panel', 'エージェントパネル']
    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      const title = leaf(bundle, 'panel.agentChipTitle')
      expect(title?.trim(), `${lang} panel.agentChipTitle`).toBeTruthy()
      expect(placeholders(title!), `${lang} panel.agentChipTitle`).toEqual(['name', 'profile'])
      for (const phrase of LEGACY_PHRASES) {
        expect(title, `${lang} should not mention ${phrase}`).not.toContain(phrase)
      }
      const staleFilterKeys = flatten(bundle).filter((k) => k.startsWith('panel.agentFilter'))
      expect(staleFilterKeys, `${lang} panel.agentFilter*`).toEqual([])
    }
  })

  /**
   * I18N-02：`panel.agents`、`settings.monitorSubTab*`、`settings.agentMonitor*` 三语键完整对齐、非空且插值一致。
   */
  it('I18N-02 panel.agents、settings.monitorSubTab*、settings.agentMonitor* 三语键完整对齐且非空', () => {
    const pick = (bundle: unknown): string[] =>
      flatten(bundle)
        .filter(
          (k) =>
            k === 'panel.agents' ||
            k.startsWith('settings.monitorSubTab') ||
            k.startsWith('settings.agentMonitor')
        )
        .sort()

    const enKeys = pick(en)
    expect(enKeys).toContain('panel.agents')
    expect(enKeys).toContain('settings.monitorSubTabLlm')
    expect(enKeys).toContain('settings.monitorSubTabClassifier')
    expect(enKeys).toContain('settings.monitorSubTabAppLog')
    expect(enKeys.filter((k) => k.startsWith('settings.agentMonitor')).length).toBeGreaterThan(0)

    for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
      expect(pick(bundle), lang).toEqual(enKeys)
      for (const key of enKeys) {
        expect(leaf(bundle, key)?.trim(), `${lang} ${key}`).toBeTruthy()
        expect(placeholders(leaf(bundle, key)!), `${lang} ${key}`).toEqual(
          placeholders(leaf(en, key)!)
        )
      }
    }
  })

  it('I18N-01 (stopped/truncated) chat.outputTruncated 与 toolCall.skipped 三语均存在且非空', () => {
    for (const key of ['chat.outputTruncated', 'toolCall.skipped'] as const) {
      for (const [lang, bundle] of Object.entries({ en, zh, ja })) {
        const value = leaf(bundle, key)
        expect(typeof value, `${lang} ${key}`).toBe('string')
        expect(value?.trim(), `${lang} ${key}`).toBeTruthy()
      }
    }
  })
})
