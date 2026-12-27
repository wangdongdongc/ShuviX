/**
 * `platformBridge` —— 移动端原生平台适配层唯一集中入口（当前为 iOS Capacitor `ShuviXSystem`）。
 *
 * 架构边界：所有原生插件调用（外部链接、文件管理器打开目录、SSH 连通测试等）均收敛在此文件，
 * 上层 handler 与编排逻辑只依赖 `MobilePlatformBridge` 接口。
 * 后续在 Android 端复刻时，只需实现同契约的 Android 适配（替换此模块与 SQLite/Keystore/Execd 原生插件），
 * 所有业务核心与 handler 层均可原样复用。
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import type { AsyncSshCredentialStore } from '@shuvix/app-storage'
import { requestDirectoryPick } from '../../../../desktop/src/renderer/src/web/webDirectoryPick'
import { showServerPath } from '../../../../desktop/src/renderer/src/web/webPathNotice'
import { testIosSshCredentialConnection } from '../../runtime/iosSshBackend'
import { iosAppLog } from './appLog'
import { translateIosKey } from './types'

interface ShuviXSystemPlugin {
  openExternal(opts: { url: string }): Promise<{ success: boolean }>
  openDocumentsFolder?(opts: { relPath: string }): Promise<{ success: boolean; path?: string }>
  openHostFolder?(opts: { path: string }): Promise<{ success: boolean; path?: string }>
}

const ShuviXSystem = registerPlugin<ShuviXSystemPlugin>('ShuviXSystem')

export interface MobilePlatformBridge {
  isNativePlatform(): boolean
  openExternal(url: string): Promise<{ success: boolean }>
  openHostFolder(folderPath: string): Promise<{ success: boolean }>
  revealPath(filePath: string): { success: boolean }
  openRegistryFolder(channel: string, relPath: string): Promise<{ success: boolean }>
  openDirectoryDialog(): Promise<string | null>
  testSshConnection(
    params: Parameters<typeof testIosSshCredentialConnection>[0],
    store: AsyncSshCredentialStore,
    language: string
  ): Promise<{ success: boolean; error?: string }>
}

export const iosPlatformBridge: MobilePlatformBridge = {
  isNativePlatform: () => Capacitor.isNativePlatform(),

  async openExternal(url: string): Promise<{ success: boolean }> {
    if (!/^(https?|mailto):/i.test(url)) return { success: false }
    if (Capacitor.isNativePlatform()) {
      try {
        return await ShuviXSystem.openExternal({ url })
      } catch (err) {
        iosAppLog.append('warn', 'app', `openExternal native failed: ${String(err)}`)
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer')
    return { success: true }
  },

  async openHostFolder(folderPath: string): Promise<{ success: boolean }> {
    const trimmed = typeof folderPath === 'string' ? folderPath.trim() : ''
    if (!trimmed) return { success: false }
    if (Capacitor.isNativePlatform() && typeof ShuviXSystem.openHostFolder === 'function') {
      try {
        const res = await ShuviXSystem.openHostFolder({ path: trimmed })
        if (res?.success) return { success: true }
      } catch (err) {
        iosAppLog.append('warn', 'app', `openHostFolder(${trimmed}) failed: ${String(err)}`)
      }
    }
    showServerPath({ channel: 'app:open-folder', path: trimmed, target: 'folder' })
    return { success: true }
  },

  revealPath(filePath: string): { success: boolean } {
    const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
    if (!trimmed) return { success: false }
    showServerPath({ channel: 'app:reveal-path', path: trimmed, target: 'file' })
    return { success: true }
  },

  async openRegistryFolder(channel: string, relPath: string): Promise<{ success: boolean }> {
    const fallbackPath = `Documents/shuvix/${relPath}`
    if (Capacitor.isNativePlatform() && typeof ShuviXSystem.openDocumentsFolder === 'function') {
      try {
        const res = await ShuviXSystem.openDocumentsFolder({ relPath })
        if (res?.success) return { success: true }
        showServerPath({ channel, path: res?.path || fallbackPath, target: 'folder' })
        return { success: true }
      } catch (err) {
        iosAppLog.append('warn', 'app', `openDocumentsFolder(${relPath}) failed: ${String(err)}`)
      }
    }
    showServerPath({ channel, path: fallbackPath, target: 'folder' })
    return { success: true }
  },

  openDirectoryDialog: () => requestDirectoryPick({ mode: 'fixed-root' }),

  async testSshConnection(params, store, language) {
    if (!Capacitor.isNativePlatform()) {
      return {
        success: false,
        error: translateIosKey(language, 'settings.sshTestUnsupportedIos')
      }
    }
    return await testIosSshCredentialConnection(params, store)
  }
}
