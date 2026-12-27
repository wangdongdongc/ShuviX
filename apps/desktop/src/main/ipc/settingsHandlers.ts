import { BrowserWindow, nativeTheme } from 'electron'
import { defineHandler } from './registry'
import { settingsService, KNOWN_SETTINGS } from '../services/settingsService'
import { desktopSettings } from '../dao/settingsDao'
import { changeLanguage } from '../i18n'
import { refreshBuiltinKnowledge } from '../services/knowledge'
import { syncKnowledgeBuiltinProject } from '../services/knowledgeNotes'
import { syncSkillBuiltinProject } from '../services/skillNotes'
import { appEventBus } from '../utils/appEventBus'
import type { SettingsSetParams } from '../types'
import { sandboxStatus } from '../services/sandbox'
import { resetWebSearchMcp } from '../services/mcpService'
import { WEB_SEARCH_PROVIDER_SETTING } from '../../shared/webSearchProviders'

/**
 * 同步 ShuviX 主题选择到 Electron nativeTheme.themeSource
 * 影响所有 webContents（含 widget WebContentsView）的 prefers-color-scheme，
 * 让 widget 在用户显式选 light/dark 时也能跟随，而不仅是跟随 OS
 */
export function applyNativeThemeSource(mode: string | null | undefined): void {
  if (mode === 'light' || mode === 'dark') {
    nativeTheme.themeSource = mode
  } else {
    nativeTheme.themeSource = 'system'
  }
}

/**
 * 设置管理 IPC 处理器
 * 负责参数解析，委托给 SettingsService
 */
export function registerSettingsHandlers(): void {
  /** 获取所有设置 */
  defineHandler('settings:getAll', () => {
    return desktopSettings.getAll()
  })

  /** 获取单个设置（公开读取默认只给已提交值；乐观值仅限明确的内部流程） */
  defineHandler('settings:get', (_ctx, key: string) => {
    return desktopSettings.get(key)
  })

  /** 获取已知设置 key 的元数据（labelKey + desc） */
  defineHandler('settings:getKnownKeys', () => {
    return KNOWN_SETTINGS
  })

  /** 命令沙箱的状态（平台支持 / 探测是否可用 / 开关）—— 设置页 bash 子页读 */
  defineHandler('settings:sandboxStatus', () => {
    return sandboxStatus()
  })

  /** 保存设置，并广播通知所有窗口刷新 */
  defineHandler('settings:set', async (_ctx, params: SettingsSetParams) => {
    await settingsService.set(params.key, params.value)
    // 语言变更时同步更新主进程 i18n
    if (params.key === 'general.language') {
      changeLanguage(params.value)
      // 内置知识库按界面语言选目录：失效它的扫描 / 检索缓存、把承载项目指向新语言那一版、让侧栏重扫
      refreshBuiltinKnowledge()
      await syncKnowledgeBuiltinProject()
      // 内置档案按界面语言选**文件**（`work.zh.md`）：目录不变、没有缓存要失效，但侧栏那一组
      // 把显示名直接摆在屏幕上，而它只在展开 / 窗口聚焦 / agent.changed 时重扫 —— 语言就是在
      // 另一个窗口切的，回主窗前那批行还挂着上一种语言的名字
      appEventBus.publish({ type: 'agent.changed' })
      // 内置策略的显示名 / 描述同样按界面语言取（规则恒取 en）：侧栏「安全策略」那一组跟着重扫
      appEventBus.publish({ type: 'policy.changed' })
      // 内置 hook 的显示名 / 描述同样按界面语言取：侧栏「Hooks」那一组跟着重扫
      appEventBus.publish({ type: 'hook.changed' })
      // 内置技能同样按语言分目录：承载项目改指新语言那一版，侧栏那一组重扫（行标签取自 SKILL.md）
      await syncSkillBuiltinProject()
      appEventBus.publish({ type: 'skill.changed' })
    }
    // 主题变更时同步 nativeTheme（让 widget 等 webContents 的 prefers-color-scheme 跟随）
    if (params.key === 'general.theme') {
      applyNativeThemeSource(params.value)
    }
    // UI 缩放变更时立即应用到所有窗口
    if (params.key === 'general.uiZoom') {
      const zoom = Math.max(0.5, Math.min(2.2, Number(params.value) / 100 || 1))
      BrowserWindow.getAllWindows().forEach((win) => {
        win.webContents.setZoomFactor(zoom)
      })
    }
    // 搜索方式变更时断开内置 web_search MCP 并清空旧工具缓存，便于下次按新提供商刷新工具
    if (params.key === WEB_SEARCH_PROVIDER_SETTING) {
      await resetWebSearchMcp()
    }
    // settings.changed 由 settingsService.set 在数据层发布（覆盖所有调用方），此处不再重复广播
    return { success: true }
  })
}
