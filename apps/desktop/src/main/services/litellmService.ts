import { join } from 'path'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { app } from 'electron'
import { is } from '@electron-toolkit/utils'
import { LiteLLMResolver } from '@shuvix/app-storage'
import type { ModelCapabilities } from '../types'
import { createLogger } from '../logger'
import { getDataDir } from '../utils/paths'
const log = createLogger('LiteLLM')

const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const FETCH_TIMEOUT = 10_000

/**
 * LiteLLM 模型数据缓存服务 — hosts only own fetch/cache/bundled I/O; matching/fill rules
 * live in the shared `LiteLLMResolver` used by both desktop and iOS.
 */
class LiteLLMService {
  private readonly resolver = new LiteLLMResolver()

  private get cachePath(): string {
    return join(getDataDir(), 'litellm-models.json')
  }

  /** 应用启动时调用，异步拉取 + 缓存（不阻塞主流程） */
  async init(): Promise<void> {
    try {
      const raw = await this.fetchFromRemote()
      this.parseAndLoad(raw)
      this.writeCache(raw)
      log.info(`远程拉取成功，已加载 ${this.resolver.size} 个 chat 模型`)
    } catch (err) {
      log.warn(`远程拉取失败，尝试加载本地缓存: ${(err as Error).message}`)
      if (!this.loadFromCache()) {
        this.loadFromBundled()
      }
    }
    this.resolver.markReady(true)
  }

  isReady(): boolean {
    return this.resolver.isReady()
  }

  getModelCapabilities(
    modelId: string,
    providerSlug?: string,
    baseUrl?: string
  ): ModelCapabilities | null {
    return this.resolver.getModelCapabilities(
      modelId,
      providerSlug,
      baseUrl
    ) as ModelCapabilities | null
  }

  private async fetchFromRemote(): Promise<string> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT)
    try {
      const res = await fetch(LITELLM_URL, { signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } finally {
      clearTimeout(timer)
    }
  }

  private parseAndLoad(raw: string): void {
    this.resolver.loadRaw(raw)
  }

  private writeCache(raw: string): void {
    try {
      writeFileSync(this.cachePath, raw, 'utf-8')
    } catch (err) {
      log.warn(`写入缓存失败: ${(err as Error).message}`)
    }
  }

  private get bundledPath(): string {
    if (is.dev) {
      return join(app.getAppPath(), 'resources', 'litellm-models.json')
    }
    return join(process.resourcesPath, 'litellm-models.json')
  }

  private loadFromCache(): boolean {
    try {
      if (!existsSync(this.cachePath)) {
        log.warn('无本地缓存文件')
        return false
      }
      const raw = readFileSync(this.cachePath, 'utf-8')
      this.parseAndLoad(raw)
      log.info(`从本地缓存加载 ${this.resolver.size} 个 chat 模型`)
      return true
    } catch (err) {
      log.warn(`加载缓存失败: ${(err as Error).message}`)
      return false
    }
  }

  private loadFromBundled(): void {
    try {
      const path = this.bundledPath
      if (!existsSync(path)) {
        log.warn(`内置兜底文件不存在: ${path}`)
        return
      }
      const raw = readFileSync(path, 'utf-8')
      this.parseAndLoad(raw)
      log.info(`从内置兜底文件加载 ${this.resolver.size} 个 chat 模型`)
    } catch (err) {
      log.warn(`加载内置文件失败: ${(err as Error).message}`)
    }
  }
}

export const litellmService = new LiteLLMService()
