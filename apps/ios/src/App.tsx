import { useEffect, useRef, useState } from 'react'
import { HeadlessLauncher, type BootPhase } from './runtime/headlessLauncher'

const PHASE_PROGRESS: Record<BootPhase, number> = {
  checking: 12,
  'loading-assets': 28,
  'booting-kernel': 48,
  'installing-node': 62,
  'extracting-app': 74,
  'starting-server': 88,
  ready: 100,
  error: 100
}

const PHASE_LABEL: Record<BootPhase, string> = {
  checking: '正在准备运行环境',
  'loading-assets': '正在加载本地镜像',
  'booting-kernel': '正在启动内核',
  'installing-node': '首次运行：正在初始化 Node.js',
  'extracting-app': '正在更新运行时文件',
  'starting-server': '正在启动 ShuviX 服务',
  ready: '已就绪',
  error: '启动遇到问题'
}

export function App() {
  const launcherRef = useRef<HeadlessLauncher | null>(null)
  const [phase, setPhase] = useState<BootPhase>('checking')
  const [detail, setDetail] = useState<string>('')
  const [logs, setLogs] = useState<string[]>([])
  const [appUrl, setAppUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showLogs, setShowLogs] = useState<boolean>(false)

  const startBoot = () => {
    setError(null)
    setAppUrl(null)
    setLogs([])
    setPhase('checking')
    setDetail('')
    const launcher = new HeadlessLauncher()
    launcherRef.current = launcher
    void launcher
      .start({
        onProgress: (p) => {
          setPhase(p.phase)
          setDetail(p.message)
        },
        onLog: (line) => {
          setLogs((prev) => [...prev.slice(-120), line])
        }
      })
      .then(({ url }) => {
        setAppUrl(url)
      })
      .catch((err) => {
        setPhase('error')
        setError(err instanceof Error ? err.message : String(err))
      })
  }

  useEffect(() => {
    startBoot()
    const onEdgeBack = () => {
      window.history.back()
    }
    window.addEventListener('shuvixEdgeBack', onEdgeBack)
    return () => {
      window.removeEventListener('shuvixEdgeBack', onEdgeBack)
      void launcherRef.current?.stop()
    }
  }, [])

  if (appUrl) {
    return (
      <div className="frame-host">
        <iframe
          className="shuvix-frame"
          src={appUrl}
          title="ShuviX"
          allow="clipboard-read; clipboard-write"
        />
      </div>
    )
  }

  const pct = PHASE_PROGRESS[phase]

  return (
    <main className="boot-screen">
      <div className="boot-center">
        <div className={`boot-emblem ${phase === 'error' ? 'is-error' : ''}`}>
          <svg viewBox="0 0 64 64" width="38" height="38" fill="none" aria-hidden="true">
            <rect
              x="6"
              y="6"
              width="52"
              height="52"
              rx="16"
              stroke="currentColor"
              strokeWidth="3.5"
            />
            <path
              d="M22 23L32 32L22 41M34 41H43"
              stroke="currentColor"
              strokeWidth="3.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </div>

        <h1 className="boot-title">ShuviX</h1>

        <div className="boot-progress-track" role="progressbar" aria-valuenow={pct}>
          <div
            className={`boot-progress-fill ${phase === 'error' ? 'is-error' : ''}`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className={`boot-phase ${phase === 'error' ? 'is-error' : ''}`}>
          {error ? `启动失败：${error}` : PHASE_LABEL[phase]}
        </div>
        {!error && detail && <div className="boot-detail">{detail}</div>}

        {phase === 'error' && (
          <button className="boot-retry" onClick={startBoot}>
            重新启动
          </button>
        )}
      </div>

      <footer className="boot-footer">
        <button className="boot-log-toggle" onClick={() => setShowLogs((v) => !v)}>
          {showLogs ? '收起启动日志' : '查看启动详情'}
        </button>
        {(showLogs || phase === 'error') && logs.length > 0 && (
          <pre className="boot-logs">{logs.join('\n')}</pre>
        )}
      </footer>
    </main>
  )
}
