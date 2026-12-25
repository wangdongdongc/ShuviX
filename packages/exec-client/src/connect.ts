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
  pskHex: string,
  opts: { heartbeatIntervalMs?: number; sendPskLine?: boolean } = {}
): Promise<ExecClient> {
  // CLI --psk-stdin-line 模式的子进程先读一行明文 PSK；内嵌 FFI（serve_with_psk）直接把密钥传入握手、不读该行。
  if (opts.sendPskLine !== false) {
    await duplex.write(new TextEncoder().encode(`${pskHex}\n`))
  }
  const encrypted = await createEncryptedDuplex(duplex, pskHex)
  const client = new ExecClient(encrypted, {
    heartbeatIntervalMs: opts.heartbeatIntervalMs ?? 15_000
  })
  await client.connect()
  return client
}
