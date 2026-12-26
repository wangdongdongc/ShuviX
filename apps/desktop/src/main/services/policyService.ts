/**
 * PolicyService — 桌面安全策略注册表宿主适配（业务逻辑单一真源见 `@shuvix/agent-runtime` `PolicyRegistryCore`）。
 */
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { shell } from 'electron'
import i18next from 'i18next'
import {
  POLICY_CHECK_INTERVAL_MS,
  PolicyRegistryCore,
  type InvalidPolicyFile,
  type ParsedPolicyFile,
  type PolicyListItem,
  type UserPolicyFile
} from '@shuvix/agent-runtime'
import { getBuiltinPoliciesDir, getDefaultPoliciesDir } from '../utils/paths'
import { appEventBus } from '../utils/appEventBus'
import { nodeRegistryFs } from '../utils/nodeRegistryFs'
import { createLogger } from '../logger'

const log = createLogger('PolicyService')

export { POLICY_CHECK_INTERVAL_MS }
export type { InvalidPolicyFile, PolicyListItem }

class PolicyService {
  private disabledReader: ((objectId: string) => boolean) | null = null
  private readonly core: PolicyRegistryCore

  constructor() {
    this.core = new PolicyRegistryCore({
      fs: nodeRegistryFs,
      getUserDir: () => getDefaultPoliciesDir(),
      getLanguage: () => i18next.language,
      readBuiltinPolicyMd: (fileName) => this.readBuiltinPolicyMd(fileName),
      builtinPolicyFileExists: (fileName) => existsSync(join(getBuiltinPoliciesDir(), fileName)),
      builtinMdPath: (fileName) => join(getBuiltinPoliciesDir(), fileName),
      isDisabledByObjectId: (objectId) => !!this.disabledReader?.(objectId),
      onChanged: () => appEventBus.publish({ type: 'policy.changed' }),
      logger: {
        info: (msg) => log.info(msg),
        warn: (msg, err) => (err === undefined ? log.warn(msg) : log.warn(msg, err))
      }
    })
  }

  configureCache(opts: { checkIntervalMs?: number; now?: () => number }): void {
    this.core.configureCache(opts)
  }

  invalidate(): void {
    this.core.invalidate()
  }

  refresh(): boolean {
    return this.core.refresh()
  }

  setDisabledReader(reader: ((objectId: string) => boolean) | null): void {
    this.disabledReader = reader
  }

  isDisabled(policy: ParsedPolicyFile): boolean {
    return this.core.isDisabled(policy)
  }

  getUserPolicies(): UserPolicyFile[] {
    return this.core.getUserPolicies()
  }

  readBuiltinPolicyMd = (fileName: string): string | null => {
    try {
      return readFileSync(join(getBuiltinPoliciesDir(), fileName), 'utf-8')
    } catch {
      return null
    }
  }

  builtinSourceFile(name: string): string | null {
    return this.core.builtinSourceFile(name)
  }

  listInvalid(): InvalidPolicyFile[] {
    return this.core.listInvalid()
  }

  listForSettings(): PolicyListItem[] {
    return this.core.listForSettings()
  }

  getSource(name: string, source: 'builtin' | 'user'): { text: string } | { error: string } {
    return this.core.getSource(name, source)
  }

  createPolicy(text: string): { success: boolean; name?: string; error?: string } {
    return this.core.createPolicy(text)
  }

  deleteByFile(fileName: string): { success: boolean; error?: string } {
    return this.core.deleteByFile(fileName)
  }

  deletePolicy(name: string): { success: boolean; error?: string } {
    return this.core.deletePolicy(name)
  }

  getUserDir(): string {
    return getDefaultPoliciesDir()
  }

  async openUserFolder(): Promise<void> {
    const dir = getDefaultPoliciesDir()
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    await shell.openPath(dir)
  }
}

export const policyService = new PolicyService()
