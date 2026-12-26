/**
 * 配置分享服务（桌面薄适配层）—— 导出/导入编排全部复用 `@shuvix/agent-runtime` 共享 `ConfigShareCore`。
 */
import { app } from 'electron'
import { ConfigShareCore } from '@shuvix/agent-runtime'
import type {
  ConfigSharePayload,
  ExportOptions,
  ExportSnapshot,
  ImportPlan,
  ImportResult,
  ImportSelection
} from '@shuvix/chat-protocol/types/configShare'
import { mcpDao } from '../dao/mcpDao'
import { createLogger } from '../logger'
import { mcpService } from './mcpService'
import { providerService } from './providerService'

const log = createLogger('ConfigShare')

const core = new ConfigShareCore({
  appVersion: () => app.getVersion(),
  providers: {
    listAll: () => providerService.listAll(),
    listEnabled: () => providerService.listEnabled(),
    listEnabledModels: (providerId) => providerService.listEnabledModels(providerId),
    importProviderConfigs: (exported, providerNames, modelKeys) =>
      providerService.importProviderConfigs(exported, providerNames, modelKeys)
  },
  mcp: {
    findEnabled: () => mcpDao.findEnabled(),
    findByName: (name) => mcpDao.findByName(name),
    insert: (server) => {
      mcpDao.insert(server)
    },
    update: (id, patch) => {
      mcpDao.update(id, patch)
    },
    disconnect: (id) => mcpService.disconnect(id)
  },
  onError: (msg) => log.error(msg)
})

class ConfigShareService {
  buildExportSnapshot(): ExportSnapshot {
    return core.buildExportSnapshot()
  }

  buildExportPayload(options: ExportOptions): string {
    return core.buildExportPayload(options)
  }

  parseImportPayload(encoded: string): ConfigSharePayload {
    return core.parseImportPayload(encoded)
  }

  planImport(payload: ConfigSharePayload): ImportPlan {
    return core.planImport(payload)
  }

  applyImportPayload(
    payload: ConfigSharePayload,
    selection: ImportSelection
  ): Promise<ImportResult> {
    return core.applyImportPayload(payload, selection)
  }
}

export const configShareService = new ConfigShareService()
