/**
 * Widget 模块入口 —— 主进程持有的 widget 运行时 + 导出能力。
 *
 * 公共 API：
 * - `widgetService` —— widget 生命周期编排（init/build/rename/archive/delete）
 * - `widgetServer` —— per-process HTTP 服务（/w/<id>/ 路由 + SSE live-reload）
 * - `exportWidget` / `resolveExportZipPath` / `WidgetExportError` —— 导出为独立 Vite 工程 zip
 * - `EXPORTED_VERSIONS` —— 导出时生成的 package.json 依赖版本表
 *
 * 消费方：
 * - src/main/index.ts —— 在应用退出前优雅关闭
 * - src/main/ipc/widgetHandlers.ts —— 向 renderer 暴露 widget:* IPC
 * - src/main/tools/widget.ts —— agent 的 `widget` 工具（用组件、造组件；造的那组照内置技能 builtin:widget 用）
 * - src/main/services/widgetWindowService.ts —— widget 独立窗口的存在性校验 / 反注册
 */

export { widgetService } from './widgetService'
export { widgetServer, setWidgetPreviewJudge } from './widgetServer'
export { setWidgetThemeReader } from './widgetTheme'
export {
  buildWidgetExportArchive,
  exportWidget,
  resolveExecExportZipPath,
  resolveExportZipPath,
  WidgetExportError,
  type WidgetExportArchive
} from './widgetExporter'
export { EXPORTED_VERSIONS } from './exportedVersions'
export type { ExportedPackageName } from './exportedVersions'
export { runWidgetDbQuery, WidgetDbError } from './widgetDb'
export { widgetRuntime } from './api/widgetRuntime'
export { resolveAgentOp, runWidgetOpForAgent } from './agentCall'
export type { OpManifest } from './api/sandboxRuntime'
export {
  agentOpProblem,
  callWidgetOp,
  hasLegacyWidgetData,
  readApiSnapshot,
  widgetStorageOf,
  WidgetApiError,
  type WidgetCallResult
} from './api/widgetApi'
