/**
 * `CHANNEL_ACCESS`（安全策略的事实 `object.access`）—— 每条请求通道的访问级别。表与通道表的一致性在这里核对：
 * 请求通道 = `API_TABLE` 与 `API_OVERRIDE_CHANNELS` 里种类为 invoke / send 的通道（与网络分发器同一口径）。
 *
 *   CA-1 每条请求通道都有一条归类（缺了就列出来，叫人去 channelAccess.ts 里归类）
 *   CA-2 没有一条归类的不是请求通道（event 通道、已删掉的通道都不该留着）
 *   CA-3 每个值都是 read / write / admin 之一
 *   CA-4 `channelAccessOf` 对不认识的通道回 admin（最严）
 *   CA-5 几条钉死的抽查（策略写入是 admin、会话列表是 read、发消息是 write ……）
 *   CA-6 会话权限表：读是 read，增删改都是 admin
 *   CA-7 channelCallAccessOf：回答询问卡勾了「允许并记住」→ admin（与 session:grantAcl 同档），别的回答照通道那一档；
 *        别的通道就算参数长得像也照通道那一档
 *   XS-41 会话询问的「允许并记住」（`extra.remember`）同样往权限表里写一行 → admin；按真值判（与 rememberPath 同口径）；
 *        输入框 @ 会话的候选（session:mentionEntries）是 read 的请求通道
 *
 * scope（`object.scope`，2026-10-23，docs/network-scope/design.md）：
 *   CS-1 每条请求通道都有 scope：要么点名在 CHANNEL_SCOPE_OVERRIDES，要么所在分组在 GROUP_SCOPE
 *   CS-2 没有多余的：GROUP_SCOPE 的每个分组都有请求通道，CHANNEL_SCOPE_OVERRIDES 的每个键都是请求通道
 *   CS-3 取值都在词表里，词表里每个 scope 都有通道或设置项落进来；不在任何分组里的通道 → system
 *   CS-4 抽查：页面每次加载都调的读取是 app；会话权限表、停用内置、远程访问是 security ……
 *   CS-5 settingKeyFactsOf：精确 key 优先、其次最长前缀、都不中 → system + admin；非字符串 / 空串同样
 *   CS-6 channelCallFactsOf：settings:set 按 key；勾了「记住」的回答 → security + admin；别的照通道
 *   CS-7 触发源与跟踪项（实验，2026-10-24）：trigger:status 是 agents 的 read；tracking:list 是 sessions 的 read，
 *        开笔记本 / 开目录 / 删一项是 write；settings:set 写 triggers.timer.enabled → agents + admin；
 *        触发日志：trigger:logs 是 agents 的 read，trigger:clearLogs 是 agents 的 write
 *   CA-MC-1 压缩前的历史（message:listCompacted）：read，scope 与 message:list 一样
 *   CS-8 应用日志（2026-10-25）：appLog:info / appLog:tail 是 system 的 read（与 LLM 请求日志同级）
 *   CS-9 内置浏览器的历史记录（2026-10-29）：browser-history:suggest / :list 是 admin（历史里的网址可能带着登录
 *        令牌），:search-suggest / :remove / :remove-url / :clear 是 write，都在 browser scope（browserHistory 分组）；
 *        settings:set 写 browser.searchSuggest → browser + write（落在 browser. 前缀上）
 *
 * 询问计数（2026-11-02）：
 *   PAC-3 agent:askCounts 是请求通道：sessions 的 read（网络客户端能看，与读会话列表同档）
 *         bgTask:listAll（2026-11-04，侧栏的运行态）同档
 *
 * 冻结的系统提示词（2026-11-06）：
 *   SP-CH-1 agent:systemPromptStatus 是 sessions 的 read（只比对，不写）；agent:rebuildSystemPrompt 是 sessions 的
 *           write（删掉冻结的那份）；两条都是 API_TABLE.agent 里的 invoke，各一个参数（sessionId）
 *
 * 内置浏览器的标签页（2026-11-01，远程访问的本地文件读取修复）：
 *   AC-1 browser-view:list-tabs / get-url / capture 是 admin 的请求通道（地址里可能带登录令牌，截图给的比地址还多）；
 *        browser-view 里的 read 恰好是 host-info 与 is-window-open；create-tab / navigate / go-back / go-forward /
 *        reopen-closed-tab 仍是 write
 *   AC-2 channelCallFactsOf 对这三条回 { scope: 'browser', access: 'admin' }
 *   AC-3 browser-view:host-info → { browser, read }；browser-data:site-details 是 read（网络客户端拿到的没有 Cookie 值）
 *   AC-4 历史记录：clear / remove / remove-url 是 write，list / suggest 是 admin（经 channelCallFactsOf 看）
 */
import { describe, expect, it } from 'vitest'
import { CHROME_PANEL_CHANNEL_PATHS } from '@shuvix/chat-protocol/chromeBridge'
import { API_OVERRIDE_CHANNELS, API_TABLE, DESKTOP_ONLY_CHANNELS } from '../apiTable'
import {
  CHANNEL_ACCESS,
  CHANNEL_SCOPES,
  CHANNEL_SCOPE_OVERRIDES,
  GROUP_SCOPE,
  SETTING_KEY_FACTS,
  channelAccessOf,
  channelCallAccessOf,
  channelCallFactsOf,
  channelGroupOf,
  channelScopeOf,
  settingKeyFactsOf,
  type ChannelAccess,
  type ChannelScope
} from '../channelAccess'

/** 通道表 + override 里的请求通道（invoke / send） */
function requestChannels(): Set<string> {
  const channels = new Set<string>()
  for (const ns of Object.values(API_TABLE)) {
    for (const member of Object.values(ns)) {
      if (member.kind === 'invoke' || member.kind === 'send') channels.add(member.channel)
    }
  }
  for (const ns of Object.values(API_OVERRIDE_CHANNELS)) {
    for (const member of Object.values(ns)) {
      if (member !== null && (member.kind === 'invoke' || member.kind === 'send')) {
        channels.add(member.channel)
      }
    }
  }
  return channels
}

const REQUEST_CHANNELS = requestChannels()
const KEYS = Object.keys(CHANNEL_ACCESS)

describe('CA-1 每条请求通道都有归类', () => {
  it('CA-1 API_TABLE 与 API_OVERRIDE_CHANNELS 的每条 invoke / send 通道都在 CHANNEL_ACCESS 里', () => {
    const missing = [...REQUEST_CHANNELS].filter((c) => !Object.hasOwn(CHANNEL_ACCESS, c)).sort()
    expect(
      missing,
      `这些请求通道没有访问级别，请在 src/shared/channelAccess.ts 里给它们归类（read / write / admin）：${missing.join(', ')}`
    ).toEqual([])
  })
})

describe('CA-2 没有多余的归类', () => {
  it('CA-2 CHANNEL_ACCESS 的每个键都是一条请求通道', () => {
    const stale = KEYS.filter((c) => !REQUEST_CHANNELS.has(c)).sort()
    expect(
      stale,
      `这些条目不是（或已不是）请求通道，请从 src/shared/channelAccess.ts 里删掉：${stale.join(', ')}`
    ).toEqual([])
    expect(KEYS.length).toBe(REQUEST_CHANNELS.size)
  })
})

describe('CA-3 取值', () => {
  it('CA-3 每个值都是 read / write / admin 之一', () => {
    const allowed: ReadonlySet<string> = new Set<ChannelAccess>(['read', 'write', 'admin'])
    for (const key of KEYS) expect(allowed.has(CHANNEL_ACCESS[key]), key).toBe(true)
  })
})

describe('CA-4 不认识的通道', () => {
  it('CA-4 channelAccessOf 对不在表里的通道回 admin', () => {
    expect(channelAccessOf('no-such:channel')).toBe('admin')
    expect(channelAccessOf('')).toBe('admin')
    // 原型链上的名字不算在表里
    expect(channelAccessOf('toString')).toBe('admin')
    expect(channelAccessOf('__proto__')).toBe('admin')
    // 表里有的照表回
    for (const key of KEYS) expect(channelAccessOf(key), key).toBe(CHANNEL_ACCESS[key])
  })
})

describe('CA-5 抽查', () => {
  it.each<[string, ChannelAccess]>([
    // 改安全 / 配置
    ['policy:create', 'admin'],
    ['policy:delete', 'admin'],
    ['hook:create', 'admin'],
    ['settings:set', 'admin'],
    ['mdMeta:setEnabled', 'admin'],
    ['network:setPort', 'admin'],
    ['provider:updateConfig', 'admin'],
    ['update:install', 'admin'],
    // 返回值带机密
    ['provider:listAll', 'admin'],
    ['mcp:list', 'admin'],
    ['browser-data:site-details', 'read'],
    // 驱动 agent / 改用户数据
    ['agent:prompt', 'write'],
    ['agent:abort', 'write'],
    ['agent:respondToInput', 'write'],
    ['session:create', 'write'],
    ['session:delete', 'write'],
    ['files:write', 'write'],
    ['terminal:write', 'write'],
    ['app:open-external', 'write'],
    // 只读
    ['session:list', 'read'],
    ['session:getById', 'read'],
    ['message:list', 'read'],
    ['policy:list', 'read'],
    ['provider:listAvailableModels', 'read'],
    ['network:status', 'read'],
    ['knowledge:baseOptions', 'read'],
    // 重配的预判（2026-10-26）：不连服务器、什么也不写
    ['agent:previewChange', 'read']
  ])('CA-5 %s → %s', (channel, access) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe(access)
  })
})

describe('CA-6 会话权限表', () => {
  it.each<[string, ChannelAccess]>([
    ['session:listAcl', 'read'],
    ['session:grantAcl', 'admin'],
    ['session:setAclAccess', 'admin'],
    ['session:removeAclEntry', 'admin']
  ])('CA-6 %s → %s', (channel, access) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe(access)
  })
})

describe('CA-7 channelCallAccessOf', () => {
  const answer = (extra?: Record<string, unknown>): unknown[] => [
    {
      sessionId: 's1',
      requestId: 'r1',
      response: { kind: 'ask', allowed: true, ...(extra ? { extra } : {}) }
    }
  ]
  it('CA-7 勾了「允许并记住」→ admin；别的回答 → write', () => {
    expect(channelCallAccessOf('agent:respondToInput', answer({ rememberPath: true }))).toBe(
      'admin'
    )
    expect(channelCallAccessOf('agent:respondToInput', answer())).toBe('write')
    expect(channelCallAccessOf('agent:respondToInput', answer({ rememberPath: false }))).toBe(
      'write'
    )
    expect(channelCallAccessOf('agent:respondToInput', [])).toBe('write')
    expect(channelCallAccessOf('agent:respondToInput', [null])).toBe('write')
  })
  it('CA-7 别的通道照通道那一档', () => {
    expect(channelCallAccessOf('agent:prompt', answer({ rememberPath: true }))).toBe('write')
    expect(channelCallAccessOf('session:list', [])).toBe('read')
    expect(channelCallAccessOf('no:such-channel', [])).toBe('admin')
  })
})

/**
 * XS-41 会话询问卡上的「允许并记住」：应答带 `extra.remember`（路径询问是 `extra.rememberPath`），宿主据此往会话
 * 权限表里写一行 `kind: 'session'` —— 与 session:grantAcl 同一档（admin）。判的是真值（`!!remember`），与
 * rememberPath 同口径：只许 write 的设备送一个 `'yes'` 也得按 admin 拦（安全模块只在 `remember === true` 时记住，
 * 这里宁可多拦）。
 */
describe('XS-41 会话询问的「允许并记住」与 @ 会话候选', () => {
  const answer = (extra?: Record<string, unknown>): unknown[] => [
    {
      sessionId: 's1',
      requestId: 'r1',
      response: { kind: 'ask', allowed: true, ...(extra ? { extra } : {}) }
    }
  ]

  it.each<[string, Record<string, unknown>, ChannelAccess]>([
    ['remember: true', { remember: true }, 'admin'],
    ['remember: false', { remember: false }, 'write'],
    ["remember: 'yes'（真值）", { remember: 'yes' }, 'admin'],
    ["remember: ''（假值）", { remember: '' }, 'write'],
    ['remember: 0（假值）', { remember: 0 }, 'write'],
    ['remember: true + rememberPath: false', { remember: true, rememberPath: false }, 'admin'],
    ['remember: false + rememberPath: true', { remember: false, rememberPath: true }, 'admin'],
    ['别的键', { note: 'x' }, 'write']
  ])('XS-41 agent:respondToInput %s → %s', (_label, extra, access) => {
    expect(channelCallAccessOf('agent:respondToInput', answer(extra))).toBe(access)
  })

  it('XS-41 别的通道带 remember 也照通道那一档', () => {
    expect(channelCallAccessOf('agent:prompt', answer({ remember: true }))).toBe('write')
    expect(channelCallAccessOf('session:list', answer({ remember: true }))).toBe('read')
  })

  it('XS-41 session:mentionEntries 是请求通道、read（API_TABLE.mentions.listSessions）', () => {
    expect(REQUEST_CHANNELS.has('session:mentionEntries')).toBe(true)
    expect(API_TABLE.mentions.listSessions).toMatchObject({
      kind: 'invoke',
      channel: 'session:mentionEntries'
    })
    expect(CHANNEL_ACCESS['session:mentionEntries']).toBe('read')
    expect(channelAccessOf('session:mentionEntries')).toBe('read')
    expect(channelCallAccessOf('session:mentionEntries', [{ query: 'x' }])).toBe('read')
  })
})

describe('CS-1 每条请求通道都有 scope', () => {
  it('CS-1 点名在 CHANNEL_SCOPE_OVERRIDES，或所在分组在 GROUP_SCOPE', () => {
    const missing = [...REQUEST_CHANNELS]
      .filter(
        (c) =>
          !Object.hasOwn(CHANNEL_SCOPE_OVERRIDES, c) &&
          !Object.hasOwn(GROUP_SCOPE, channelGroupOf(c))
      )
      .sort()
    expect(
      missing,
      `这些请求通道没有 scope，请在 src/shared/channelAccess.ts 的 GROUP_SCOPE（整个分组）或 CHANNEL_SCOPE_OVERRIDES 里归类：${missing.join(', ')}`
    ).toEqual([])
  })
})

describe('CS-2 没有多余的 scope 归类', () => {
  it('CS-2 GROUP_SCOPE 的分组都有请求通道；CHANNEL_SCOPE_OVERRIDES 的键都是请求通道', () => {
    const groups = new Set([...REQUEST_CHANNELS].map((c) => channelGroupOf(c)))
    expect(Object.keys(GROUP_SCOPE).filter((g) => !groups.has(g))).toEqual([])
    expect(Object.keys(CHANNEL_SCOPE_OVERRIDES).filter((c) => !REQUEST_CHANNELS.has(c))).toEqual([])
  })
})

describe('CS-3 取值', () => {
  it('CS-3 都在词表里；每个 scope 都用得上；不认识的通道 → system', () => {
    const vocabulary: ReadonlySet<string> = new Set(CHANNEL_SCOPES)
    for (const [k, v] of Object.entries(GROUP_SCOPE)) expect(vocabulary.has(v), k).toBe(true)
    for (const [k, v] of Object.entries(CHANNEL_SCOPE_OVERRIDES))
      expect(vocabulary.has(v), k).toBe(true)
    for (const [k, v] of Object.entries(SETTING_KEY_FACTS))
      expect(vocabulary.has(v.scope), k).toBe(true)
    const used = new Set<string>([
      ...[...REQUEST_CHANNELS].map((c) => channelScopeOf(c)),
      ...Object.values(SETTING_KEY_FACTS).map((f) => f.scope)
    ])
    expect(CHANNEL_SCOPES.filter((scope) => !used.has(scope))).toEqual([])
    expect(CHANNEL_SCOPES).toHaveLength(15)
    expect(channelScopeOf('no-such:channel')).toBe('system')
    expect(channelScopeOf('')).toBe('system')
    expect(channelScopeOf('toString')).toBe('system')
  })
})

describe('CS-4 抽查', () => {
  it.each<[string, ChannelScope]>([
    // 页面每次加载都调（useAppInit 与外壳）
    ['settings:getAll', 'app'],
    ['settings:getKnownKeys', 'app'],
    ['project:getKnownFields', 'app'],
    ['tools:presentations', 'app'],
    ['app:window-ready', 'app'],
    ['notification:reportActiveSession', 'app'],
    ['notification:consumePendingOpenSession', 'app'],
    ['mdMeta:get', 'app'],
    // 会话
    ['agent:prompt', 'sessions'],
    ['agent:respondToInput', 'sessions'],
    ['agent:previewChange', 'sessions'],
    ['session:list', 'sessions'],
    ['session:delete', 'sessions'],
    ['session:mentionEntries', 'sessions'],
    ['calendar:openReport', 'sessions'],
    ['bgTask:stop', 'sessions'],
    ['bgTask:listAll', 'sessions'],
    ['sync:frame', 'sessions'],
    ['project:list', 'projects'],
    ['files:read', 'files'],
    ['files:write', 'files'],
    ['fs:listDirectories', 'files'],
    ['liveDoc:attach', 'files'],
    ['artifact:read', 'files'],
    ['artifact:list', 'files'],
    ['terminal:write', 'terminal'],
    ['browser-view:navigate', 'browser'],
    ['browser-data:site-details', 'browser'],
    ['widget:open', 'widgets'],
    ['widgetWindow:open', 'widgets'],
    ['knowledge:createEntry', 'knowledge'],
    ['knowledge:mentionEntries', 'knowledge'],
    ['subAgent:save', 'agents'],
    ['bot:createNew', 'agents'],
    ['mdMeta:setFill', 'agents'],
    ['mcp:add', 'extensions'],
    ['skill:update', 'extensions'],
    ['dbCredential:add', 'extensions'],
    ['chromeExtension:repair', 'extensions'],
    ['provider:listAll', 'models'],
    ['provider:oauthLogin', 'models'],
    // 安全：策略、hooks、会话权限表、停用内置、远程访问
    ['policy:create', 'security'],
    ['hook:delete', 'security'],
    ['session:listAcl', 'security'],
    ['session:grantAcl', 'security'],
    ['mdMeta:setEnabled', 'security'],
    ['network:setEnabled', 'security'],
    ['tts:speakOnce', 'preferences'],
    ['tts:setupQwen3', 'preferences'],
    ['telegram:addBot', 'telegram'],
    ['update:install', 'system'],
    ['config:applyImport', 'system'],
    ['httpLog:list', 'system'],
    ['classifierLog:list', 'system'],
    // 没给 key 的 settings:set 按最严
    ['settings:set', 'system']
  ])('CS-4 %s → %s', (channel, scope) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelScopeOf(channel)).toBe(scope)
  })
})

describe('CS-5 settingKeyFactsOf', () => {
  it.each<[unknown, ChannelScope, ChannelAccess, string]>([
    ['general.theme', 'preferences', 'write', 'general.theme'],
    ['general.language', 'preferences', 'write', 'general.language'],
    ['appearance.focusMode', 'preferences', 'write', 'appearance.'],
    ['voice.tts.openai.voice', 'preferences', 'write', 'voice.'],
    ['browser.searchEngine', 'browser', 'write', 'browser.'],
    // 最长前缀：tool.browser. 不落到 browser.
    ['tool.browser.ignoreCertificateErrors', 'browser', 'admin', 'tool.browser.'],
    ['general.defaultModel', 'models', 'admin', 'general.defaultModel'],
    ['general.defaultChatAgent', 'agents', 'admin', 'general.defaultChatAgent'],
    ['session.autoResume', 'sessions', 'admin', 'session.'],
    ['sandbox.enabled', 'security', 'admin', 'sandbox.'],
    ['general.classifierModel', 'security', 'admin', 'general.classifierModel'],
    ['network.enabled', 'security', 'admin', 'network.'],
    ['httpLog.enabled', 'system', 'admin', 'httpLog.'],
    ['updates.autoCheck', 'system', 'admin', 'updates.'],
    // 都不中 → 最严；非字符串、空串同样
    ['general.somethingNew', 'system', 'admin', ''],
    ['nope', 'system', 'admin', ''],
    ['', 'system', 'admin', ''],
    [undefined, 'system', 'admin', ''],
    [42, 'system', 'admin', '']
  ])('CS-5 %s → %s / %s', (key, scope, access, matched) => {
    expect(settingKeyFactsOf(key)).toEqual({ scope, access, matched })
  })
})

describe('CS-6 channelCallFactsOf', () => {
  it('CS-6 settings:set 按 key；参数缺了按最严', () => {
    expect(channelCallFactsOf('settings:set', [{ key: 'general.theme', value: 'dark' }])).toEqual({
      scope: 'preferences',
      access: 'write'
    })
    expect(
      channelCallFactsOf('settings:set', [{ key: 'sandbox.enabled', value: 'false' }])
    ).toEqual({ scope: 'security', access: 'admin' })
    expect(channelCallFactsOf('settings:set', [])).toEqual({ scope: 'system', access: 'admin' })
    expect(channelCallFactsOf('settings:set', [null])).toEqual({ scope: 'system', access: 'admin' })
    expect(channelCallAccessOf('settings:set', [{ key: 'general.theme' }])).toBe('write')
  })
  it('CS-6 勾了「记住」的回答 → security + admin；别的照通道', () => {
    const remember = [{ response: { kind: 'ask', allowed: true, extra: { remember: true } } }]
    expect(channelCallFactsOf('agent:respondToInput', remember)).toEqual({
      scope: 'security',
      access: 'admin'
    })
    expect(channelCallFactsOf('agent:respondToInput', [])).toEqual({
      scope: 'sessions',
      access: 'write'
    })
    expect(channelCallFactsOf('terminal:write', [{ key: 'sandbox.enabled' }])).toEqual({
      scope: 'terminal',
      access: 'write'
    })
    expect(channelCallFactsOf('no:such-channel', [])).toEqual({ scope: 'system', access: 'admin' })
  })
})

describe('CS-7 触发源与跟踪项（实验）', () => {
  it.each<[string, ChannelAccess, ChannelScope]>([
    ['trigger:status', 'read', 'agents'],
    ['trigger:logs', 'read', 'agents'],
    ['trigger:clearLogs', 'write', 'agents'],
    ['tracking:list', 'read', 'sessions'],
    ['tracking:openNote', 'write', 'sessions'],
    ['tracking:openFolder', 'write', 'sessions'],
    ['tracking:deleteItem', 'write', 'sessions'],
    ['tracking:setStatus', 'write', 'sessions']
  ])('CS-7 %s → %s / %s', (channel, access, scope) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe(access)
    expect(channelScopeOf(channel)).toBe(scope)
    expect(channelCallFactsOf(channel, [])).toEqual({ scope, access })
  })

  it('CS-7 settings:set 写内置 timer 开关（triggers.timer.enabled）→ agents + admin（落在 triggers. 前缀上）', () => {
    expect(settingKeyFactsOf('triggers.timer.enabled')).toEqual({
      scope: 'agents',
      access: 'admin',
      matched: 'triggers.'
    })
    expect(
      channelCallFactsOf('settings:set', [{ key: 'triggers.timer.enabled', value: 'false' }])
    ).toEqual({ scope: 'agents', access: 'admin' })
    expect(SETTING_KEY_FACTS['triggers.']).toEqual({ scope: 'agents', access: 'admin' })
  })
})

describe('PAC-3 询问计数与后台任务快照', () => {
  it('PAC-3 agent:askCounts 是 API_TABLE 里的请求通道，sessions 的 read', () => {
    expect(API_TABLE.agent.askCounts.channel).toBe('agent:askCounts')
    expect(CHANNEL_ACCESS['agent:askCounts']).toBe('read')
    expect(channelScopeOf('agent:askCounts')).toBe('sessions')
    expect(channelCallFactsOf('agent:askCounts', [])).toEqual({
      scope: 'sessions',
      access: 'read'
    })
  })

  it('PAC-3 bgTask:listAll 是 API_TABLE 里的请求通道，sessions 的 read', () => {
    expect(API_TABLE.bgTask.listAll.channel).toBe('bgTask:listAll')
    expect(CHANNEL_ACCESS['bgTask:listAll']).toBe('read')
    expect(channelScopeOf('bgTask:listAll')).toBe('sessions')
    expect(channelCallFactsOf('bgTask:listAll', [])).toEqual({
      scope: 'sessions',
      access: 'read'
    })
  })
})

describe('UA-CH 无人值守的两条通道（docs/unattended-run-design.md §6）', () => {
  it('UA-CH-1 agent:unattended：零参的 invoke，sessions 的 read（只读的远程连接能补头部图标）', () => {
    expect(API_TABLE.agent.unattended).toEqual({
      kind: 'invoke',
      channel: 'agent:unattended',
      args: 0
    })
    expect(CHANNEL_ACCESS['agent:unattended']).toBe('read')
    expect(channelScopeOf('agent:unattended')).toBe('sessions')
    expect(channelCallFactsOf('agent:unattended', [])).toEqual({
      scope: 'sessions',
      access: 'read'
    })
  })

  it('UA-CH-2 agent:attend：一参的 invoke，sessions 的 write（与答一张卡同级，只读的连接不能说「我在这儿」）', () => {
    expect(API_TABLE.agent.attend).toEqual({ kind: 'invoke', channel: 'agent:attend', args: 1 })
    expect(CHANNEL_ACCESS['agent:attend']).toBe('write')
    expect(channelAccessOf('agent:attend')).toBe(channelAccessOf('agent:respondToInput'))
    expect(channelScopeOf('agent:attend')).toBe('sessions')
    expect(channelCallFactsOf('agent:attend', ['s1'])).toEqual({
      scope: 'sessions',
      access: 'write'
    })
    expect(channelCallFactsOf('agent:attend', [])).toEqual({ scope: 'sessions', access: 'write' })
  })

  it('UA-CH-3 Chrome 侧栏的通道白名单里没有这两条（侧栏不显示这个状态）', () => {
    expect(CHROME_PANEL_CHANNEL_PATHS).not.toContain('agent.attend')
    expect(CHROME_PANEL_CHANNEL_PATHS).not.toContain('agent.unattended')
  })
})

describe('SP-CH-1 冻结的系统提示词的两条通道', () => {
  it.each<[string, 'systemPromptStatus' | 'rebuildSystemPrompt', ChannelAccess]>([
    ['agent:systemPromptStatus', 'systemPromptStatus', 'read'],
    ['agent:rebuildSystemPrompt', 'rebuildSystemPrompt', 'write']
  ])('SP-CH-1 %s：API_TABLE.agent.%s 是一参的 invoke，%s / sessions', (channel, member, access) => {
    expect(API_TABLE.agent[member]).toEqual({ kind: 'invoke', channel, args: 1 })
    expect(CHANNEL_ACCESS[channel]).toBe(access)
    expect(channelAccessOf(channel)).toBe(access)
    expect(channelScopeOf(channel)).toBe('sessions')
    expect(channelCallFactsOf(channel, ['s1'])).toEqual({ scope: 'sessions', access })
  })
})

describe('CS-8 应用日志', () => {
  it.each<[string, ChannelAccess, ChannelScope]>([
    ['appLog:info', 'read', 'system'],
    ['appLog:tail', 'read', 'system']
  ])('CS-8 %s → %s / %s', (channel, access, scope) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe(access)
    expect(channelScopeOf(channel)).toBe(scope)
    expect(channelCallFactsOf(channel, [])).toEqual({ scope, access })
  })
})

describe('CS-9 内置浏览器的历史记录', () => {
  it.each<[string, ChannelAccess]>([
    ['browser-history:suggest', 'admin'],
    ['browser-history:list', 'admin'],
    ['browser-history:search-suggest', 'write'],
    ['browser-history:remove', 'write'],
    ['browser-history:remove-url', 'write'],
    ['browser-history:clear', 'write']
  ])('CS-9 %s → %s / browser', (channel, access) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe(access)
    expect(channelGroupOf(channel)).toBe('browserHistory')
    expect(channelScopeOf(channel)).toBe('browser')
    expect(channelCallFactsOf(channel, [])).toEqual({ scope: 'browser', access })
  })

  it('CS-9 GROUP_SCOPE.browserHistory = browser', () => {
    expect(GROUP_SCOPE.browserHistory).toBe('browser')
  })

  it('CS-9 settings:set 写 browser.searchSuggest → browser + write（落在 browser. 前缀上）', () => {
    expect(settingKeyFactsOf('browser.searchSuggest')).toEqual({
      scope: 'browser',
      access: 'write',
      matched: 'browser.'
    })
    expect(
      channelCallFactsOf('settings:set', [{ key: 'browser.searchSuggest', value: 'false' }])
    ).toEqual({ scope: 'browser', access: 'write' })
  })
})

describe('AC-1 / AC-2 内置浏览器的标签页', () => {
  const ADMIN = ['browser-view:list-tabs', 'browser-view:get-url', 'browser-view:capture']

  it.each(ADMIN)('AC-1 %s 是 admin 的请求通道', (channel) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(CHANNEL_ACCESS[channel]).toBe('admin')
    expect(channelAccessOf(channel)).toBe('admin')
  })

  it('AC-1 browser-view 里的 read 恰好是 host-info 与 is-window-open', () => {
    const reads = KEYS.filter(
      (c) => c.startsWith('browser-view:') && CHANNEL_ACCESS[c] === 'read'
    ).sort()
    expect(reads).toEqual(['browser-view:host-info', 'browser-view:is-window-open'])
    expect(REQUEST_CHANNELS.has('browser-view:is-window-open')).toBe(true)
    expect(REQUEST_CHANNELS.has('browser-view:host-info')).toBe(true)
  })

  it.each([
    'browser-view:create-tab',
    'browser-view:navigate',
    'browser-view:go-back',
    'browser-view:go-forward',
    'browser-view:reopen-closed-tab'
  ])('AC-1 %s 仍是 write', (channel) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(channelAccessOf(channel)).toBe('write')
  })

  it.each(ADMIN)(
    "AC-2 channelCallFactsOf(%s) → { scope: 'browser', access: 'admin' }",
    (channel) => {
      expect(channelCallFactsOf(channel, [])).toEqual({ scope: 'browser', access: 'admin' })
      expect(channelCallFactsOf(channel, ['tab-1', 800])).toEqual({
        scope: 'browser',
        access: 'admin'
      })
    }
  )
})

describe('AC-3 / AC-4 浏览器管理页用到的通道', () => {
  it("AC-3 channelCallFactsOf('browser-view:host-info', []) → { browser, read }", () => {
    expect(channelCallFactsOf('browser-view:host-info', [])).toEqual({
      scope: 'browser',
      access: 'read'
    })
  })

  it('AC-3 browser-data:site-details 是 read：channelCallFactsOf → { browser, read }', () => {
    expect(CHANNEL_ACCESS['browser-data:site-details']).toBe('read')
    expect(channelCallFactsOf('browser-data:site-details', ['github.com'])).toEqual({
      scope: 'browser',
      access: 'read'
    })
  })

  it.each<[string, ChannelAccess]>([
    ['browser-history:clear', 'write'],
    ['browser-history:remove', 'write'],
    ['browser-history:remove-url', 'write'],
    ['browser-history:list', 'admin'],
    ['browser-history:suggest', 'admin']
  ])('AC-4 %s → %s（browser）', (channel, access) => {
    expect(channelCallFactsOf(channel, [])).toEqual({ scope: 'browser', access })
  })
})

/**
 * AF-CA 发送时带 `attachedPaths`（输入框添加的文件）是往会话权限表里写行：与 session:grantAcl 同一格，只许 write 的设备
 * 送一条带路径的消息不能绕过去。不带 / 空数组照通道那一档。
 */
describe('AF-CA 添加的文件要 admin', () => {
  it.each(['agent:prompt', 'agent:steer', 'agent:followUp', 'agent:respondToInput'])(
    'AF-CA-1 %s：带路径 → security + admin；不带 / 空 / 不是数组 → 通道那一档',
    (channel) => {
      const call = (attachedPaths?: unknown): unknown[] => [{ sessionId: 's1', attachedPaths }]
      expect(channelCallFactsOf(channel, call(['/etc/hosts']))).toEqual({
        scope: 'security',
        access: 'admin'
      })
      const plain = channelCallFactsOf(channel, [])
      expect(plain.access).toBe('write')
      expect(channelCallFactsOf(channel, call())).toEqual(plain)
      expect(channelCallFactsOf(channel, call([]))).toEqual(plain)
      expect(channelCallFactsOf(channel, call('/etc/hosts'))).toEqual(plain)
    }
  )

  it('AF-CA-2 别的通道带这个键也照通道那一档', () => {
    expect(channelCallAccessOf('session:list', [{ attachedPaths: ['/x'] }])).toBe('read')
  })
})

/**
 * `web_search` 的搜索 API 密钥（2026-11-16）：四条通道都是 extensions 的 admin —— 读 config 也要 admin（它说出
 * 哪家存了密钥、末四位），test 拿存着的密钥向外发一次请求。没有任何一条通道把密钥交回来。
 */
describe('CA-WS web_search 的搜索 API 密钥', () => {
  const CHANNELS = [
    ['webSearch:config', 'config', 0],
    ['webSearch:setKey', 'setKey', 1],
    ['webSearch:deleteKey', 'deleteKey', 1],
    ['webSearch:test', 'test', 1]
  ] as const

  it.each(CHANNELS)('CA-WS-1 %s 是 admin / extensions', (channel) => {
    expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
    expect(CHANNEL_ACCESS[channel]).toBe('admin')
    expect(channelAccessOf(channel)).toBe('admin')
    expect(channelScopeOf(channel)).toBe('extensions')
    expect(channelCallFactsOf(channel, [])).toEqual({ scope: 'extensions', access: 'admin' })
  })

  it('CA-WS-2 API_TABLE.webSearch 恰好这四个成员，都是 invoke', () => {
    expect(API_TABLE.webSearch).toEqual(
      Object.fromEntries(
        CHANNELS.map(([channel, member, args]) => [member, { kind: 'invoke', channel, args }])
      )
    )
  })

  it('CA-WS-3 scope 来自分组（GROUP_SCOPE.webSearch），没有一条点名在 CHANNEL_SCOPE_OVERRIDES', () => {
    expect(GROUP_SCOPE.webSearch).toBe('extensions')
    for (const [channel] of CHANNELS) {
      expect(channelGroupOf(channel)).toBe('webSearch')
      expect(Object.hasOwn(CHANNEL_SCOPE_OVERRIDES, channel), channel).toBe(false)
    }
  })

  it('CA-WS-4 webSearch: 前缀的请求通道只有这四条（没有读密钥的通道）', () => {
    const all = new Set([...REQUEST_CHANNELS, ...Object.keys(CHANNEL_ACCESS)])
    expect([...all].filter((c) => c.toLowerCase().startsWith('websearch:')).sort()).toEqual(
      CHANNELS.map(([channel]) => channel).sort()
    )
  })
})

describe('压缩前的历史（message:listCompacted，2026-11-23）', () => {
  it('CA-MC-1 是请求通道、read，scope 与 message:list 相同（来自 message 分组，不点名覆盖）', () => {
    expect(REQUEST_CHANNELS.has('message:listCompacted')).toBe(true)
    expect(CHANNEL_ACCESS['message:listCompacted']).toBe('read')
    expect(channelAccessOf('message:listCompacted')).toBe('read')
    expect(channelScopeOf('message:listCompacted')).toBe(channelScopeOf('message:list'))
    expect(channelGroupOf('message:listCompacted')).toBe('message')
    expect(Object.hasOwn(CHANNEL_SCOPE_OVERRIDES, 'message:listCompacted')).toBe(false)
    expect(API_TABLE.message.listCompacted).toEqual({
      kind: 'invoke',
      channel: 'message:listCompacted',
      args: 1
    })
  })

  it('UHI-CA-01 message:listCompactedUserIndex 是 1 参 invoke、read，scope 与 message:list / listCompacted 一致且不在 DESKTOP_ONLY_CHANNELS 中', () => {
    expect(API_TABLE.message.listCompactedUserIndex).toEqual({
      kind: 'invoke',
      channel: 'message:listCompactedUserIndex',
      args: 1
    })
    expect(REQUEST_CHANNELS.has('message:listCompactedUserIndex')).toBe(true)
    expect(CHANNEL_ACCESS['message:listCompactedUserIndex']).toBe('read')
    expect(channelAccessOf('message:listCompactedUserIndex')).toBe('read')
    expect(channelScopeOf('message:listCompactedUserIndex')).toBe(channelScopeOf('message:list'))
    expect(channelScopeOf('message:listCompactedUserIndex')).toBe(
      channelScopeOf('message:listCompacted')
    )
    expect(channelGroupOf('message:listCompactedUserIndex')).toBe('message')
    expect(Object.hasOwn(CHANNEL_SCOPE_OVERRIDES, 'message:listCompactedUserIndex')).toBe(false)
    expect(Object.hasOwn(DESKTOP_ONLY_CHANNELS, 'message:listCompactedUserIndex')).toBe(false)
  })
})

describe('TC-08 手动触发上下文压缩（agent:compact）', () => {
  it('TC-08 agent:compact 是 write、sessions scope，且不在 DESKTOP_ONLY_CHANNELS 中', () => {
    expect(API_TABLE.agent.compact).toEqual({
      kind: 'invoke',
      channel: 'agent:compact',
      args: 1
    })
    expect(REQUEST_CHANNELS.has('agent:compact')).toBe(true)
    expect(CHANNEL_ACCESS['agent:compact']).toBe('write')
    expect(channelAccessOf('agent:compact')).toBe('write')
    expect(channelScopeOf('agent:compact')).toBe('sessions')
    expect(channelCallFactsOf('agent:compact', [{ sessionId: 's1' }])).toEqual({
      scope: 'sessions',
      access: 'write'
    })
    expect(Object.hasOwn(DESKTOP_ONLY_CHANNELS, 'agent:compact')).toBe(false)
  })
})

describe('CA-CS-01 会话上下文快照（agent:contextStatus）', () => {
  it('CA-CS-01 agent:contextStatus 是 1 参 invoke、read、sessions scope，非 desktop-only、非 chrome-panel', () => {
    expect(API_TABLE.agent.contextStatus).toEqual({
      kind: 'invoke',
      channel: 'agent:contextStatus',
      args: 1
    })
    expect(REQUEST_CHANNELS.has('agent:contextStatus')).toBe(true)
    expect(CHANNEL_ACCESS['agent:contextStatus']).toBe('read')
    expect(channelAccessOf('agent:contextStatus')).toBe('read')
    expect(channelScopeOf('agent:contextStatus')).toBe('sessions')
    expect(channelCallFactsOf('agent:contextStatus', ['s1'])).toEqual({
      scope: 'sessions',
      access: 'read'
    })
    expect(Object.hasOwn(DESKTOP_ONLY_CHANNELS, 'agent:contextStatus')).toBe(false)
    expect(CHROME_PANEL_CHANNEL_PATHS).not.toContain('agent.contextStatus')
  })
})

describe('SPD-CA-01 系统提示词段落差异查询（agent:systemPromptDiff）', () => {
  it('SPD-CA-01 agent:systemPromptDiff 是 2 参 invoke、read、sessions scope，非 desktop-only、非 chrome-panel', () => {
    expect(API_TABLE.agent.systemPromptDiff).toEqual({
      kind: 'invoke',
      channel: 'agent:systemPromptDiff',
      args: 2
    })
    expect(REQUEST_CHANNELS.has('agent:systemPromptDiff')).toBe(true)
    expect(CHANNEL_ACCESS['agent:systemPromptDiff']).toBe('read')
    expect(channelAccessOf('agent:systemPromptDiff')).toBe('read')
    expect(channelScopeOf('agent:systemPromptDiff')).toBe('sessions')
    expect(channelCallFactsOf('agent:systemPromptDiff', ['s1', 'claude_md'])).toEqual({
      scope: 'sessions',
      access: 'read'
    })
    expect(Object.hasOwn(DESKTOP_ONLY_CHANNELS, 'agent:systemPromptDiff')).toBe(false)
    expect(CHROME_PANEL_CHANNEL_PATHS).not.toContain('agent.systemPromptDiff')
  })
})

describe('CT-06 技能分层与多运行环境通道契约', () => {
  it('CT-06 API_TABLE.skill 新旧成员 arity、CHANNEL_ACCESS / scope 与 DESKTOP_ONLY_CHANNELS 完整对齐', () => {
    expect(API_TABLE.skill.listBuiltin).toEqual({
      kind: 'invoke',
      channel: 'skill:listBuiltin',
      args: 0
    })
    expect(API_TABLE.skill.listByEnv).toEqual({
      kind: 'invoke',
      channel: 'skill:listByEnv',
      args: 1
    })
    expect(API_TABLE.skill.getDefaultDir).toEqual({
      kind: 'invoke',
      channel: 'skill:getDefaultDir',
      args: 1
    })
    expect(API_TABLE.skill.listExternalDirs).toEqual({
      kind: 'invoke',
      channel: 'skill:listExternalDirs',
      args: 1
    })

    for (const channel of ['skill:listBuiltin', 'skill:listByEnv']) {
      expect(REQUEST_CHANNELS.has(channel), channel).toBe(true)
      expect(CHANNEL_ACCESS[channel], channel).toBe('read')
      expect(channelAccessOf(channel), channel).toBe('read')
      expect(channelScopeOf(channel), channel).toBe('extensions')
      expect(channelCallFactsOf(channel, []), channel).toEqual({
        scope: 'extensions',
        access: 'read'
      })
    }

    expect(Object.hasOwn(DESKTOP_ONLY_CHANNELS, 'skill:pickExternalDir')).toBe(true)
  })
})
