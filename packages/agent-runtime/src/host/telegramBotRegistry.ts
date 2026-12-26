/**
 * `telegramBotRegistry` —— Telegram Bot Token 校验共享逻辑（桌面与 iOS 单一真源）。
 *
 * 直接请求 Telegram Bot API `getMe` 获取 Bot 身份信息，不引入长轮询运行时。
 * 所有错误消息自动脱敏 token 原文与 URL 编码形式，避免泄露给界面或日志。
 */
export interface TelegramBotIdentity {
  id: number
  first_name: string
  username?: string
}

export type TelegramFetch = (url: string) => Promise<{
  status: number
  json: () => Promise<unknown>
}>

function scrubToken(message: string, token: string): string {
  if (!token) return message
  let out = message.split(token).join('[token]')
  const encoded = encodeURIComponent(token)
  if (encoded && encoded !== token) {
    out = out.split(encoded).join('[token]')
  }
  return out
}

export async function fetchTelegramBotIdentity(
  token: string,
  fetchFn: TelegramFetch = (url) => fetch(url)
): Promise<TelegramBotIdentity> {
  let res: Awaited<ReturnType<TelegramFetch>>
  try {
    res = await fetchFn(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`)
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err)
    throw new Error(scrubToken(raw, token))
  }
  let body: {
    ok?: boolean
    description?: string
    result?: TelegramBotIdentity
  } | null = null
  try {
    body = (await res.json()) as {
      ok?: boolean
      description?: string
      result?: TelegramBotIdentity
    }
  } catch {
    body = null
  }
  if (!body?.ok || !body.result) {
    const msg = body?.description || `Telegram API returned ${res.status}`
    throw new Error(scrubToken(msg, token))
  }
  return body.result
}

export async function validateTelegramBotToken(
  token: string,
  fetchFn?: TelegramFetch
): Promise<{ valid: true; username?: string; id: number } | { valid: false; error: string }> {
  try {
    const me = await fetchTelegramBotIdentity(token, fetchFn)
    return { valid: true, username: me.username, id: me.id }
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err)
    return { valid: false, error: scrubToken(raw, token) }
  }
}
