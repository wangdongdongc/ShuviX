import { fetchTelegramBotIdentity, validateTelegramBotToken } from '@shuvix/agent-runtime'
import { defineHandler } from './registry'
import { telegramService } from '../services/telegram'
import type { TelegramBotAddParams, TelegramBotUpdateParams } from '../types'

/**
 * Telegram Bot 登记 IPC 处理器 —— 只有 CRUD 与 token 校验，没有会话绑定与启停。
 */
export function registerTelegramHandlers(): void {
  // ─── Bot CRUD ────────────────────────────────

  defineHandler('telegram:listBots', () => telegramService.listBots())

  defineHandler('telegram:addBot', async (_ctx, params: TelegramBotAddParams) => {
    const me = await fetchTelegramBotIdentity(params.token)
    return telegramService.addBot({
      id: String(me.id),
      name: me.first_name,
      token: params.token,
      username: me.username ?? ''
    })
  })

  defineHandler('telegram:updateBot', async (_ctx, params: TelegramBotUpdateParams) => {
    let username: string | undefined
    if (params.token) {
      username = (await fetchTelegramBotIdentity(params.token)).username
    }
    telegramService.updateBot({ ...params, username })
    return { success: true }
  })

  defineHandler('telegram:deleteBot', (_ctx, id: string) => {
    telegramService.deleteBot(id)
    return { success: true }
  })

  // ─── Token 验证 ──────────────────────────────

  defineHandler('telegram:validateToken', (_ctx, token: string) => validateTelegramBotToken(token))
}
