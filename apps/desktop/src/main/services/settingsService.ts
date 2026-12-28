import { desktopSettings } from '../dao/settingsDao'
import { appEventBus } from '../utils/appEventBus'

// ---------- 设置元数据注册表 ----------

export interface SettingMeta {
  /** 对应设置页面的 i18n key（用于前端展示） */
  labelKey: string
  /** AI 可读描述（用于工具参数 description 和 prompt） */
  desc: string
}

/**
 * 所有已知系统设置的元数据注册表
 * 新增设置时在此追加一行，工具参数描述、AI prompt、询问弹窗标签自动同步
 */
export const KNOWN_SETTINGS: Record<string, SettingMeta> = {
  'general.theme': { labelKey: 'settings.theme', desc: 'dark | light | system' },
  'general.darkTheme': {
    labelKey: 'settings.darkThemeVariant',
    desc: 'default-dark | github-dark | dracula | one-dark | catppuccin-mocha | gruvbox-dark | nord | tokyo-night'
  },
  'general.lightTheme': {
    labelKey: 'settings.lightThemeVariant',
    desc: 'default-light | github-light | one-light | catppuccin-latte | solarized-light'
  },
  'general.language': { labelKey: 'settings.language', desc: 'zh | en | ja' },
  'general.fontSize': { labelKey: 'settings.fontSize', desc: 'number as string, 12-20' },
  'general.uiZoom': { labelKey: 'settings.uiZoom', desc: 'number as string, 50-200 (percent)' },
  'notification.ask': {
    labelKey: 'settings.notificationAsk',
    desc: 'true | false — system notification when the agent is waiting for an answer (only while the session is not in the foreground); default true'
  },
  'notification.done': {
    labelKey: 'settings.notificationDone',
    desc: 'true | false — system notification when a run finishes (only while the session is not in the foreground); default true'
  },
  'notification.failed': {
    labelKey: 'settings.notificationFailed',
    desc: 'true | false — system notification when a run fails (only while the session is not in the foreground); default true'
  },
  'appearance.focusMode': {
    labelKey: 'settings.focusMode',
    desc: 'true | false — fade unselected sidebar items, chat header, input area, settings button, inactive right-panel tabs, and the bottom terminal panel when a session is selected'
  },
  'general.defaultProvider': { labelKey: 'settings.defaultProvider', desc: 'provider id' },
  'general.defaultModel': { labelKey: 'settings.defaultModel', desc: 'model id' },
  'general.defaultThinkingLevel': {
    labelKey: 'settings.defaultThinkingLevel',
    desc: 'off | low | medium | high | xhigh | max — initial thinking level of new sessions; default medium'
  },
  'tool.browser.ignoreCertificateErrors': {
    labelKey: 'settings.toolBrowserIgnoreCertificateErrors',
    desc: 'true | false — bypass HTTPS certificate validation for the embedded browser'
  },
  'browser.searchEngine': {
    labelKey: 'settings.toolBrowserSearchEngine',
    desc: 'google | bing | baidu | duckduckgo — what the in-app browser address bar searches with when the input is not a web address; default google'
  },
  'webSearch.provider': {
    labelKey: 'settings.webSearchProvider',
    desc: 'browser | tavily | exa — how the built-in web_search MCP server searches: the in-app browser with its search engine (default), or the full official remote MCP of Tavily / Exa whose key is saved under Settings → MCP → web_search; a failing provider is reported, never replaced by another method'
  },
  'voice.tts.enabled': {
    labelKey: 'settings.voiceTtsEnabled',
    desc: 'true | false — auto-play TTS after agent response'
  },
  'voice.tts.openai.voice': {
    labelKey: 'settings.voiceTtsVoice',
    desc: 'alloy | echo | fable | onyx | nova | shimmer — OpenAI TTS voice'
  },
  'voice.tts.openai.speed': {
    labelKey: 'settings.voiceTtsSpeed',
    desc: 'number as string, 0.25-4.0 — OpenAI TTS playback speed'
  },
  'voice.tts.openai.model': {
    labelKey: 'settings.voiceTtsModel',
    desc: 'tts-1 | tts-1-hd — OpenAI TTS model quality'
  },
  'voice.tts.backend': {
    labelKey: 'settings.voiceTtsBackend',
    desc: 'openai | qwen3 — text-to-speech engine'
  },
  'voice.tts.qwen3.voice': {
    labelKey: 'settings.voiceTtsQwen3Voice',
    desc: 'Vivian | Chelsie | Ryan | ... — Qwen3 TTS voice'
  },
  'voice.tts.qwen3.speed': {
    labelKey: 'settings.voiceTtsQwen3Speed',
    desc: 'number as string, 0.5-2.0 — Qwen3 TTS speech speed'
  },
  'voice.tts.qwen3.emotion': {
    labelKey: 'settings.voiceTtsQwen3Emotion',
    desc: 'emotion/style instruction text for Qwen3 TTS'
  },
  'httpLog.enabled': {
    labelKey: 'settings.httpLogEnabled',
    desc: 'true | false — record LLM request payloads (default off; payloads are large)'
  },
  'triggers.timer.enabled': {
    labelKey: 'settings.triggersTimerEnabled',
    desc: 'true | false — the built-in timer trigger source (experimental): fires timer.fired every minute so bots can run on a schedule; off = no bot is started by time; default true'
  },
  'sandbox.enabled': {
    labelKey: 'settings.sandboxEnabled',
    desc: 'true | false — run agent bash commands confined in the macOS sandbox, without asking (default true; takes effect for new conversations)'
  }
}

/** 所有已知设置 key 描述列表（供 AI prompt / 参数 description 使用） */
export function getSettingKeyDescriptions(): string {
  return Object.entries(KNOWN_SETTINGS)
    .map(([key, e]) => `${key} (${e.desc})`)
    .join(', ')
}

// ---------- 设置服务 ----------

/**
 * 设置服务 — 编排设置相关的业务逻辑
 * 目前为薄封装，后续可扩展校验、缓存等逻辑
 */
export class SettingsService {
  /** 获取所有设置 */
  getAll(): Record<string, string> {
    return desktopSettings.getAll()
  }

  /** 获取单个设置 */
  get(key: string): string | undefined {
    return desktopSettings.get(key)
  }

  /** 保存设置 —— 落库后发布 settings.changed（无论调用方是 IPC 还是后端服务） */
  async set(key: string, value: string): Promise<void> {
    await desktopSettings.set(key, value)
    appEventBus.publish({ type: 'settings.changed', keys: [key] })
  }

  /** 在同一队列内读取、合并并保存，防止并发完成记录相互覆盖 */
  async update(key: string, merge: (current: string | undefined) => string): Promise<void> {
    await desktopSettings.update(key, merge)
    appEventBus.publish({ type: 'settings.changed', keys: [key] })
  }

  /** 删除设置 —— 落库后发布变更；不存在也视为成功 */
  async remove(key: string): Promise<void> {
    await desktopSettings.remove(key)
    appEventBus.publish({ type: 'settings.changed', keys: [key] })
  }
}

export const settingsService = new SettingsService()
