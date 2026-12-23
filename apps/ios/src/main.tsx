/**
 * ShuviX iOS 原生入口：
 * 1. 先在进程内装配 `window.api`（`@shuvix/agent-runtime` + 原生 `SqliteStorage` + `ViewServer` + 懒启动 `shuvix-execd`）；
 * 2. 再动态加载完整的 ShuviX 渲染层（`@renderer/i18n`、`@renderer/assets/main.css`、`@renderer/App` —
 *    在 iPhone 上自动进入完整的 `<MobileShell />` 界面，零 iframe、零 Node.js）。
 */
import { createIosWindowApi } from './host/iosApiBridge'
import { resetIosSqliteConnections } from './host/iosSqlite'
import {
  installIosAppearanceBridge,
  installIosLayoutMetricsBridge,
  notifyIosAppReady
} from './host/iosLayoutMetrics'

installIosLayoutMetricsBridge()

window.addEventListener('shuvixEdgeBack', () => {
  window.history.back()
})

async function start(): Promise<void> {
  // A full WebView reload destroys every previous JS owner, but native connections live on.
  // Close those owners and roll back their unfinished transactions before creating a new host.
  await resetIosSqliteConnections()
  const api = await createIosWindowApi()
  ;(window as unknown as { api: unknown }).api = api

  await import('@renderer/i18n')
  await import('@renderer/assets/main.css')
  const { settleFirstPaintBackground } = await import('@renderer/web/firstPaintBackground')
  settleFirstPaintBackground()
  installIosAppearanceBridge(api.events.subscribe)

  const [
    { StrictMode },
    { createRoot },
    { default: App },
    { WebDirectoryPicker },
    { ServerPathCard }
  ] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('@renderer/App'),
    import('@renderer/web/WebDirectoryPicker'),
    import('@renderer/web/WebStatusLayer')
  ])

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
      <ServerPathCard />
      <WebDirectoryPicker />
    </StrictMode>
  )
}

void start().catch((err) => {
  notifyIosAppReady()
  const root = document.getElementById('root')
  if (root) {
    const msg = err instanceof Error ? err.message : String(err)
    const wrap = document.createElement('div')
    wrap.style.cssText = 'padding:24px;font-family:-apple-system,sans-serif;color:#ef4444'
    const h3 = document.createElement('h3')
    h3.textContent = 'ShuviX 启动失败'
    const pre = document.createElement('pre')
    pre.style.whiteSpace = 'pre-wrap'
    pre.textContent = msg
    wrap.append(h3, pre)
    root.replaceChildren(wrap)
  }
})
