/**
 * 在任意 `ByteDuplex` 上按桌面 `LocalExecDriver` 同一三步握手连接 `shuvix-execd`：
 * 写 PSK 行（可选）→ `createEncryptedDuplex` → `new ExecClient` → `connect()`。
 * 供桌面原生 execd、iOS 内嵌 host execd 等共用，避免各端各写握手流程。
 */
import { createEncryptedDuplex } from './encryptedDuplex'
import { ExecClient } from './client'
import type { ByteDuplex } from './transport'

export async function connectExecdDuplex(
  duplex: ByteDuplex,
  pskHex?: string,
  opts: {
    heartbeatIntervalMs?: number
    handshakeTimeoutMs?: number
    authToken?: string
    sendPskLine?: boolean
  } = {}
): Promise<ExecClient> {
  // CLI --psk-stdin-line 模式的子进程先读一行明文 PSK；TCP/Unix 监听与内嵌 FFI 直接握手、不读该行。
  const effectiveDuplex = pskHex
    ? await (async () => {
        if (opts.sendPskLine !== false) {
          await duplex.write(new TextEncoder().encode(`${pskHex}\n`))
        }
        return await createEncryptedDuplex(duplex, pskHex)
      })()
    : duplex
  const client = new ExecClient(effectiveDuplex, {
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 15_000,
    handshakeTimeoutMs: opts.handshakeTimeoutMs,
    authToken: opts.authToken
  })
  await client.connect()
  return client
}
