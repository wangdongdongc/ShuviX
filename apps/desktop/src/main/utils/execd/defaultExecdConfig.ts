/**
 * 外部默认 `shuvix-execd` 执行环境配置解析与校验（零 services/ 依赖，纯叶子工具）。
 *
 * 用于控制面容器（`SHUVIX_CONTAINER=1`）或显式指定外部执行环境时的启动配置：
 * - `SHUVIX_DEFAULT_EXECD_URL`：`tcp://host:port` 或 `unix:///path/to/execd.sock`
 * - `SHUVIX_DEFAULT_EXECD_PSK` / `SHUVIX_DEFAULT_EXECD_PSK_FILE`：64 位十六进制 PSK（二选一）
 * - `SHUVIX_DEFAULT_EXECD_TOKEN`：可选 auth token
 * - `SHUVIX_DEFAULT_EXECD_ISOLATED`：该外部环境本身是否视为沙箱隔离（默认 `false`）
 * - `SHUVIX_DEFAULT_EXECD_TEMP_DIR`：可选的外部临时会话根目录
 * - `SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE`：显式允许无 PSK 明文连接（仅用于本地调试，默认 `false`）
 */
import { readFileSync } from 'node:fs'
import type { RemoteExecdEnvConfig } from '@shuvix/chat-protocol/runtimeEnvironment'
import { parseExecdEndpoint } from './nodeTransports'

export const DEFAULT_EXECD_URL_ENV = 'SHUVIX_DEFAULT_EXECD_URL'
export const DEFAULT_EXECD_PSK_ENV = 'SHUVIX_DEFAULT_EXECD_PSK'
export const DEFAULT_EXECD_PSK_FILE_ENV = 'SHUVIX_DEFAULT_EXECD_PSK_FILE'
export const DEFAULT_EXECD_TOKEN_ENV = 'SHUVIX_DEFAULT_EXECD_TOKEN'
export const DEFAULT_EXECD_ISOLATED_ENV = 'SHUVIX_DEFAULT_EXECD_ISOLATED'
export const DEFAULT_EXECD_TEMP_DIR_ENV = 'SHUVIX_DEFAULT_EXECD_TEMP_DIR'
export const DEFAULT_EXECD_SKILLS_DIR_ENV = 'SHUVIX_DEFAULT_EXECD_SKILLS_DIR'
export const DEFAULT_EXECD_ALLOW_INSECURE_ENV = 'SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE'
export const WORKSPACE_DIR_ENV_KEY = 'SHUVIX_WORKSPACE_DIR'

const PSK_HEX_RE = /^[0-9a-fA-F]{64}$/

export interface ResolvedDefaultExecdConfig {
  readonly endpoint: string
  readonly pskHex?: string
  readonly authToken?: string
  readonly authMode: 'psk' | 'token' | 'none'
  readonly isolated: boolean
  readonly workspaceRoot?: string
  readonly tempDir?: string
  readonly skillsDir?: string
}

function envSaysYes(value: string | undefined): boolean {
  if (typeof value !== 'string') return false
  return ['1', 'true', 'yes'].includes(value.trim().toLowerCase())
}

function validatePskHex(raw: string, sourceLabel: string): string {
  const trimmed = raw.trim()
  if (!PSK_HEX_RE.test(trimmed)) {
    throw new Error(
      `Invalid PSK in ${sourceLabel}: expected 64 hexadecimal characters (32 bytes, e.g. generated with \`openssl rand -hex 32\`).`
    )
  }
  return trimmed.toLowerCase()
}

function normalizeOptionalPosixPath(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || !trimmed.startsWith('/')) return undefined
  return trimmed.replace(/\/+$/, '') || '/'
}

/**
 * 判断环境变量中是否声明了外部默认 `shuvix-execd` 端点（不做 IO 校验）。
 */
export function hasExternalDefaultExecd(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return Boolean(env[DEFAULT_EXECD_URL_ENV]?.trim())
}

/**
 * 解析外部默认 `shuvix-execd` 配置。
 * - 未设置 `SHUVIX_DEFAULT_EXECD_URL` → 返回 `null`（使用本机 `local` 驱动）；
 * - 已设置但配置不合法（URL 格式错误、PSK 与 PSK_FILE 冲突、PSK 文件不可读或格式非法）→ 抛出清晰错误。
 */
export function resolveDefaultExecdConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): ResolvedDefaultExecdConfig | null {
  const rawUrl = env[DEFAULT_EXECD_URL_ENV]?.trim()
  if (!rawUrl) return null

  const parsed = parseExecdEndpoint(rawUrl)

  const rawPsk = env[DEFAULT_EXECD_PSK_ENV]?.trim()
  const rawPskFile = env[DEFAULT_EXECD_PSK_FILE_ENV]?.trim()
  if (rawPsk && rawPskFile) {
    throw new Error(
      `Cannot set both ${DEFAULT_EXECD_PSK_ENV} and ${DEFAULT_EXECD_PSK_FILE_ENV}; choose one.`
    )
  }

  let pskHex: string | undefined
  if (rawPsk) {
    pskHex = validatePskHex(rawPsk, DEFAULT_EXECD_PSK_ENV)
  } else if (rawPskFile) {
    let content: string
    try {
      content = readFileSync(rawPskFile, 'utf8')
    } catch (err) {
      throw new Error(
        `Failed to read ${DEFAULT_EXECD_PSK_FILE_ENV} (${rawPskFile}): ${err instanceof Error ? err.message : String(err)}`
      )
    }
    pskHex = validatePskHex(content, `${DEFAULT_EXECD_PSK_FILE_ENV} (${rawPskFile})`)
  }

  const authToken = env[DEFAULT_EXECD_TOKEN_ENV]?.trim() || undefined
  const authMode: 'psk' | 'token' | 'none' = pskHex ? 'psk' : authToken ? 'token' : 'none'

  return {
    endpoint: parsed.label,
    ...(pskHex ? { pskHex } : {}),
    ...(authToken ? { authToken } : {}),
    authMode,
    isolated: envSaysYes(env[DEFAULT_EXECD_ISOLATED_ENV]),
    workspaceRoot: normalizeOptionalPosixPath(env[WORKSPACE_DIR_ENV_KEY]),
    tempDir: normalizeOptionalPosixPath(env[DEFAULT_EXECD_TEMP_DIR_ENV]),
    skillsDir: normalizeOptionalPosixPath(env[DEFAULT_EXECD_SKILLS_DIR_ENV])
  }
}

/**
 * 容器模式（`SHUVIX_CONTAINER=1` / `--container`）强制校验：
 * 必须配置合法的外部 `shuvix-execd` 端点与 PSK（除非显式设置 `SHUVIX_DEFAULT_EXECD_ALLOW_INSECURE=1`）。
 */
export function validateContainerExecdConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): ResolvedDefaultExecdConfig {
  const cfg = resolveDefaultExecdConfig(env)
  if (!cfg) {
    throw new Error(
      `Container mode requires an external shuvix-execd execution environment. ` +
        `Set ${DEFAULT_EXECD_URL_ENV} (e.g. tcp://shuvix-runner:7767 or unix:///run/shuvix/execd.sock) ` +
        `and ${DEFAULT_EXECD_PSK_ENV} (or ${DEFAULT_EXECD_PSK_FILE_ENV}).`
    )
  }
  if (!cfg.pskHex && !envSaysYes(env[DEFAULT_EXECD_ALLOW_INSECURE_ENV])) {
    throw new Error(
      `Container mode requires PSK authentication for ${cfg.endpoint}. ` +
        `Set ${DEFAULT_EXECD_PSK_ENV} or ${DEFAULT_EXECD_PSK_FILE_ENV} (64 hex chars), ` +
        `or explicitly set ${DEFAULT_EXECD_ALLOW_INSECURE_ENV}=1 for local unencrypted debugging.`
    )
  }
  return cfg
}

/**
 * 脱敏投影为可安全下发给渲染进程的公开配置（永不暴露 PSK / authToken）。
 */
export function toPublicRemoteExecdConfig(cfg: ResolvedDefaultExecdConfig): RemoteExecdEnvConfig {
  return {
    endpoint: cfg.endpoint,
    authMode: cfg.authMode,
    isolated: cfg.isolated,
    ...(cfg.workspaceRoot ? { workspaceRoot: cfg.workspaceRoot } : {}),
    ...(cfg.tempDir ? { tempDir: cfg.tempDir } : {})
  }
}
