/**
 * 实验性运行环境注册表（文件存储，零 DB 迁移）：
 *
 * - 内置默认环境 `host` 恒定存在，不可编辑、不可删除；
 * - 自定义运行环境（当前支持 `unikernel`）各占 `~/.shuvix/environments/<id>/` 子目录，
 *   配置写入 `env.json`（临时文件 + 原子重命名），与后续的 `data.img` 持久盘同目录自包含。
 *
 * 本模块是内聚服务子目录（不反向依赖上层平铺服务）：默认环境 ID 的读写由 IPC / 业务层经 settingsService 负责。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { v7 as uuidv7 } from 'uuid'
import {
  DEFAULT_ENVIRONMENT_CAPABILITIES,
  DEFAULT_UNIKERNEL_CONFIG,
  HOST_ENVIRONMENT_ID,
  type EnvironmentCapabilities,
  type RuntimeEnvironment,
  type RuntimeEnvironmentCreateParams,
  type RuntimeEnvironmentUpdateParams,
  type UnikernelEnvConfig
} from '@shuvix/chat-protocol/runtimeEnvironment'
import { getDefaultEnvironmentsDir } from '../../utils/paths'
import { createLogger } from '../../logger'

const log = createLogger('RuntimeEnv')

const ENV_FILE_NAME = 'env.json'
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/

const BUILTIN_HOST_ENV: Readonly<RuntimeEnvironment> = {
  id: HOST_ENVIRONMENT_ID,
  name: 'Local Host',
  kind: 'host',
  builtin: true,
  capabilities: {
    mcpViaHost: true
  },
  createdAt: 0,
  updatedAt: 0
}

function assertSafeId(id: string): void {
  if (!SAFE_ID_RE.test(id)) {
    throw new Error(`Invalid runtime environment id: ${id}`)
  }
}

function normalizeCapabilities(
  input?: Partial<EnvironmentCapabilities>,
  base: EnvironmentCapabilities = DEFAULT_ENVIRONMENT_CAPABILITIES
): EnvironmentCapabilities {
  return {
    mcpViaHost: input?.mcpViaHost ?? base.mcpViaHost
  }
}

function clampInt(val: number, min: number, max: number): number {
  const n = Math.round(Number(val))
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function normalizeUnikernelConfig(
  input?: Partial<UnikernelEnvConfig>,
  base: UnikernelEnvConfig = DEFAULT_UNIKERNEL_CONFIG
): UnikernelEnvConfig {
  const networkMode = input?.networkMode ?? base.networkMode
  const mountMode = input?.mountMode ?? base.mountMode
  return {
    distro: 'alpine',
    memoryMiB: clampInt(input?.memoryMiB ?? base.memoryMiB, 128, 8192),
    diskSizeMiB: clampInt(input?.diskSizeMiB ?? base.diskSizeMiB, 256, 65536),
    networkMode: networkMode === 'host-proxy' ? 'host-proxy' : 'none',
    // 强制挂载宿主机工作目录：历史配置中的 'none' 自动升级为 'rw'
    mountMode: mountMode === 'ro' ? 'ro' : 'rw'
  }
}

function normalizeName(raw: string): string {
  const name = raw.trim()
  if (!name) throw new Error('Runtime environment name cannot be empty')
  if (name.length > 80) throw new Error('Runtime environment name is too long (max 80 chars)')
  return name
}

function readEnvFile(filePath: string): RuntimeEnvironment | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<RuntimeEnvironment>
    if (!parsed || typeof parsed.id !== 'string' || !SAFE_ID_RE.test(parsed.id)) return null
    if (parsed.id === HOST_ENVIRONMENT_ID || parsed.kind !== 'unikernel') return null
    if (typeof parsed.name !== 'string' || !parsed.name.trim()) return null
    return {
      id: parsed.id,
      name: parsed.name.trim(),
      kind: 'unikernel',
      builtin: false,
      config: normalizeUnikernelConfig(parsed.config),
      capabilities: normalizeCapabilities(parsed.capabilities),
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
    }
  } catch (err) {
    log.warn(`Failed to read runtime env file ${filePath}: ${String(err)}`)
    return null
  }
}

function writeEnvFile(dir: string, env: RuntimeEnvironment): void {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, ENV_FILE_NAME)
  const tmp = join(dir, `${ENV_FILE_NAME}.tmp-${process.pid}-${Date.now()}`)
  writeFileSync(tmp, JSON.stringify(env, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
}

export class RuntimeEnvStore {
  constructor(private readonly baseDir: () => string = () => getDefaultEnvironmentsDir()) {}

  list(): RuntimeEnvironment[] {
    const custom: RuntimeEnvironment[] = []
    const root = this.baseDir()
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) {
          continue
        }
        const envPath = join(root, entry.name, ENV_FILE_NAME)
        if (!existsSync(envPath)) continue
        const env = readEnvFile(envPath)
        if (env && env.id === entry.name) custom.push(env)
      }
    }
    custom.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name))
    return [{ ...BUILTIN_HOST_ENV, capabilities: { ...BUILTIN_HOST_ENV.capabilities } }, ...custom]
  }

  get(id: string): RuntimeEnvironment | undefined {
    if (id === HOST_ENVIRONMENT_ID) {
      return { ...BUILTIN_HOST_ENV, capabilities: { ...BUILTIN_HOST_ENV.capabilities } }
    }
    if (!SAFE_ID_RE.test(id)) return undefined
    const envPath = join(this.baseDir(), id, ENV_FILE_NAME)
    if (!existsSync(envPath)) return undefined
    const env = readEnvFile(envPath)
    return env && env.id === id ? env : undefined
  }

  create(params: RuntimeEnvironmentCreateParams): RuntimeEnvironment {
    if (params.kind !== 'unikernel') {
      throw new Error(`Unsupported runtime environment kind: ${String(params.kind)}`)
    }
    const now = Date.now()
    const env: RuntimeEnvironment = {
      id: `uk-${uuidv7()}`,
      name: normalizeName(params.name),
      kind: 'unikernel',
      builtin: false,
      config: normalizeUnikernelConfig(params.config),
      capabilities: normalizeCapabilities(params.capabilities),
      createdAt: now,
      updatedAt: now
    }
    writeEnvFile(join(this.baseDir(), env.id), env)
    return env
  }

  update(params: RuntimeEnvironmentUpdateParams): RuntimeEnvironment {
    assertSafeId(params.id)
    if (params.id === HOST_ENVIRONMENT_ID) {
      throw new Error('Built-in host runtime environment cannot be modified')
    }
    const existing = this.get(params.id)
    if (!existing) {
      throw new Error(`Runtime environment not found: ${params.id}`)
    }
    const updated: RuntimeEnvironment = {
      ...existing,
      name: params.name !== undefined ? normalizeName(params.name) : existing.name,
      config: normalizeUnikernelConfig(params.config, existing.config),
      capabilities: normalizeCapabilities(params.capabilities, existing.capabilities),
      updatedAt: Date.now()
    }
    writeEnvFile(join(this.baseDir(), updated.id), updated)
    return updated
  }

  delete(id: string): void {
    assertSafeId(id)
    if (id === HOST_ENVIRONMENT_ID) {
      throw new Error('Built-in host runtime environment cannot be deleted')
    }
    const dir = join(this.baseDir(), id)
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

export const runtimeEnvStore = new RuntimeEnvStore()
