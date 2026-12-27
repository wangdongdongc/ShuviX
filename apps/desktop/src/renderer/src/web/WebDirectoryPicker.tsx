/**
 * 页面内目录选择器 —— 代替原生的「选择文件夹」框，按宿主能力 `projectDirectoryMode` 分流两种模式：
 *
 * 1. `'arbitrary'`（远程 Web 连接桌面宿主，缺省）：浏览运行 ShuviX 的那台电脑上的任意目录
 *    （`window.api.fs.listDirectories`），支持进入子目录、上一层、主目录、输入路径、显示隐藏目录与新建文件夹；
 * 2. `'fixed-root'`（iOS / 未来 Android 等移动端与沙盒端）：严格限定在宿主固定项目根目录（如 `Projects`）下
 *    单层选择直接子文件夹或新建文件夹 —— 不暴露绝对路径输入框、不允许进入多层子目录或上溯跳出，
 *    也不允许选中根目录本身；新建文件夹后刷新列表并高亮新文件夹，留待用户点击确认选择。
 *
 * 由 `webDirectoryPick` 的仓库驱动（同一时刻只有一个）；取消 / Esc / 点遮罩 → null。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp, Check, Folder, FolderPlus, Home, Loader2 } from 'lucide-react'
import {
  getHostCapabilities,
  type ProjectDirectoryMode
} from '@shuvix/chat-protocol/hostCapabilities'
import { isSafeWorkspaceId } from '@shuvix/chat-protocol/sessionWorkspace'
import type { DirectoryListing } from '../../../shared/serverFs'
import { useSuppressNativeVerticalRail } from '../mobile/nativeRailBridge'
import {
  currentDirectoryPick,
  settleDirectoryPick,
  subscribeDirectoryPick,
  type DirectoryPickRequest
} from './webDirectoryPick'

function resolvePickerMode(request: DirectoryPickRequest): ProjectDirectoryMode {
  return (
    request.mode ??
    getHostCapabilities(window.api?.app?.capabilities).projectDirectoryMode ??
    'arbitrary'
  )
}

function rootDisplayName(home?: string): string {
  const trimmed = typeof home === 'string' ? home.replace(/[/\\]+$/, '') : ''
  if (!trimmed) return 'Projects'
  const seg = trimmed.split(/[/\\]/).pop()
  return seg || 'Projects'
}

export function WebDirectoryPicker(): React.JSX.Element | null {
  const request = useSyncExternalStore(subscribeDirectoryPick, currentDirectoryPick)
  if (request === null) return null
  const mode = resolvePickerMode(request)
  if (mode === 'fixed-root') {
    return <FixedRootPickerDialog key={request.id} request={request} />
  }
  return <ArbitraryPickerDialog key={request.id} request={request} />
}

function FixedRootPickerDialog({ request }: { request: DirectoryPickRequest }): React.JSX.Element {
  const { t } = useTranslation()
  useSuppressNativeVerticalRail(true)

  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [fetchFailed, setFetchFailed] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const canCreateFolder = typeof window.api?.fs?.createDirectory === 'function'
  /** 最近一次请求的序号：慢的旧回包不盖掉新的 */
  const seqRef = useRef(0)
  /** 新建文件夹后需要滚动到视野内的路径 */
  const pendingScrollPathRef = useRef<string | null>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  /** 防止在途 createDirectory 完成时组件已卸载仍发起孤立刷新请求 */
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const fetchListing = useCallback((highlightPath?: string): void => {
    const seq = ++seqRef.current
    void window.api.fs
      .listDirectories({ showHidden: false })
      .then((next) => {
        if (seq !== seqRef.current) return
        setListing(next)
        setFetchFailed(false)
        setLoading(false)
        if (highlightPath && next.entries.some((entry) => entry.path === highlightPath)) {
          setSelectedPath(highlightPath)
          pendingScrollPathRef.current = highlightPath
        } else {
          setSelectedPath((prev) =>
            prev && next.entries.some((entry) => entry.path === prev) ? prev : null
          )
        }
      })
      .catch(() => {
        if (seq !== seqRef.current) return
        setFetchFailed(true)
        setLoading(false)
      })
  }, [])

  const reloadListing = useCallback(
    (highlightPath?: string): void => {
      setLoading(true)
      fetchListing(highlightPath)
    },
    [fetchListing]
  )

  useEffect(() => {
    fetchListing()
  }, [fetchListing])

  useEffect(() => {
    const target = pendingScrollPathRef.current
    if (!target) return
    const el = rowRefs.current.get(target)
    if (el) {
      pendingScrollPathRef.current = null
      el.scrollIntoView?.({ block: 'nearest' })
    }
  }, [listing, selectedPath])

  const cancel = useCallback((): void => settleDirectoryPick(request.id, null), [request.id])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') cancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cancel])

  const hasValidSelection =
    !!selectedPath &&
    !loading &&
    !fetchFailed &&
    !!listing &&
    !listing.error &&
    listing.entries.some((entry) => entry.path === selectedPath)

  const choose = (): void => {
    if (hasValidSelection && selectedPath) {
      settleDirectoryPick(request.id, selectedPath)
    }
  }

  const formatCreateError = (code: string): string => {
    if (code === 'EEXIST') return t('web.pickFolderNewExists')
    if (code === 'EINVAL') return t('web.pickFolderNewInvalid')
    if (code === 'EACCES' || code === 'EPERM') return t('web.pickFolderNewDenied')
    return t('web.pickFolderNewError', { code })
  }

  const handleCreateFolder = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const name = newFolderName.trim()
    if (
      creatingBusy ||
      !name ||
      !listing ||
      listing.error ||
      fetchFailed ||
      !window.api.fs.createDirectory
    ) {
      return
    }
    if (name.startsWith('.') || !isSafeWorkspaceId(name)) {
      setCreateError('EINVAL')
      return
    }
    setCreatingBusy(true)
    setCreateError(null)
    try {
      const parentPath = listing.home || listing.path
      const res = await window.api.fs.createDirectory({ parentPath, name })
      if (!aliveRef.current) return
      if (!res.ok) {
        setCreateError(res.error)
        return
      }
      setCreating(false)
      setNewFolderName('')
      setCreateError(null)
      reloadListing(res.path)
    } catch {
      if (!aliveRef.current) return
      setCreateError('EIO')
    } finally {
      if (aliveRef.current) setCreatingBusy(false)
    }
  }

  const rootLabel = rootDisplayName(listing?.home ?? listing?.path)

  return (
    <div
      className="fixed inset-0 z-[1001] flex items-end sm:items-center justify-center bg-black/40 sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel()
      }}
    >
      <div
        data-web-directory-picker=""
        data-directory-picker-mode="fixed-root"
        role="dialog"
        aria-modal="true"
        aria-label={t('web.fixedPickTitle')}
        className="flex w-full sm:w-[min(460px,92vw)] max-h-[82dvh] sm:max-h-[80vh] flex-col rounded-t-2xl sm:rounded-2xl border border-border-secondary/25 bg-bg-primary/95 text-text-primary backdrop-blur-2xl backdrop-saturate-150 shadow-[0_12px_36px_-10px_rgba(0,0,0,0.18)] pb-[var(--shuvix-safe-bottom,env(safe-area-inset-bottom,0px))] pl-[var(--shuvix-safe-left,env(safe-area-inset-left,0px))] pr-[var(--shuvix-safe-right,env(safe-area-inset-right,0px))] sm:pb-0 sm:pl-0 sm:pr-0"
      >
        <div className="flex items-start justify-between gap-3 px-4 pt-4 pb-3">
          <div className="min-w-0">
            <div className="text-[15px] sm:text-[14px] font-medium leading-snug">
              {t('web.fixedPickTitle')}
            </div>
            <div
              data-web-dir-location=""
              className="mt-0.5 text-[12px] text-text-tertiary truncate"
            >
              {t('web.fixedPickLocation', { folder: rootLabel })}
            </div>
          </div>
          {canCreateFolder && (
            <button
              type="button"
              data-web-dir-new=""
              disabled={!listing || !!listing.error || loading || fetchFailed}
              onClick={() => {
                setCreating((v) => !v)
                setCreateError(null)
                setNewFolderName('')
              }}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-[13px] sm:text-[12px] rounded-xl bg-bg-tertiary/55 text-text-primary hover:bg-bg-tertiary/90 transition-colors disabled:opacity-40 disabled:pointer-events-none"
            >
              <FolderPlus size={14} />
              <span>{t('web.pickFolderNew')}</span>
            </button>
          )}
        </div>

        {creating && listing && !listing.error && !fetchFailed && (
          <form
            className="mx-4 mb-3 rounded-xl bg-bg-tertiary/35 p-2.5 space-y-2"
            onSubmit={(e) => void handleCreateFolder(e)}
          >
            <div className="flex items-center gap-2">
              <input
                data-web-dir-new-input=""
                value={newFolderName}
                disabled={creatingBusy}
                onChange={(e) => {
                  setNewFolderName(e.target.value)
                  if (createError) setCreateError(null)
                }}
                placeholder={t('web.pickFolderNewPlaceholder')}
                autoFocus
                spellCheck={false}
                className="flex-1 min-w-0 h-9 sm:h-8 px-2.5 text-[16px] sm:text-[13px] rounded-lg bg-bg-primary/90 text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50"
              />
              <button
                type="submit"
                data-web-dir-new-submit=""
                disabled={creatingBusy || !newFolderName.trim()}
                className="shrink-0 h-9 sm:h-8 px-3.5 text-[13px] sm:text-[12px] rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-40 transition-colors"
              >
                {t('web.pickFolderNewCreate')}
              </button>
            </div>
            {createError && (
              <div
                data-web-dir-new-error={createError}
                role="alert"
                className="px-1 text-[12px] text-error"
              >
                {formatCreateError(createError)}
              </div>
            )}
          </form>
        )}

        <div className="flex-1 min-h-[180px] overflow-y-auto px-3 pb-2">
          {fetchFailed && !loading ? (
            <div className="flex flex-col items-start gap-2.5 rounded-xl bg-bg-tertiary/30 px-4 py-5">
              <div data-web-dir-error="request" className="text-[13px] text-error">
                {t('web.pickFolderFailed')}
              </div>
              <button
                type="button"
                data-web-dir-retry=""
                onClick={() => reloadListing()}
                className="px-3 py-1.5 text-[12px] rounded-xl bg-bg-tertiary/55 text-text-primary hover:bg-bg-tertiary/90 transition-colors"
              >
                {t('web.fixedPickRetry')}
              </button>
            </div>
          ) : loading && !listing ? (
            <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-text-tertiary">
              <Loader2 size={14} className="animate-spin" />
              {t('web.pickFolderLoading')}
            </div>
          ) : listing?.error ? (
            <div className="flex flex-col items-start gap-2.5 rounded-xl bg-bg-tertiary/30 px-4 py-5">
              <div data-web-dir-error={listing.error} className="text-[13px] text-error">
                {t('web.pickFolderError', { code: listing.error })}
              </div>
              <button
                type="button"
                data-web-dir-retry=""
                onClick={() => reloadListing()}
                className="px-3 py-1.5 text-[12px] rounded-xl bg-bg-tertiary/55 text-text-primary hover:bg-bg-tertiary/90 transition-colors"
              >
                {t('web.fixedPickRetry')}
              </button>
            </div>
          ) : listing && listing.entries.length === 0 ? (
            <div className="rounded-xl bg-bg-tertiary/25 px-4 py-8 text-center text-[13px] text-text-tertiary">
              {t('web.fixedPickEmpty')}
            </div>
          ) : (
            <div
              role="listbox"
              aria-label={t('web.fixedPickTitle')}
              className={`space-y-1 ${loading ? 'opacity-60' : ''}`}
            >
              {listing?.entries.map((entry) => {
                const isSelected = selectedPath === entry.path
                return (
                  <button
                    key={entry.path}
                    ref={(el) => {
                      if (el) rowRefs.current.set(entry.path, el)
                      else rowRefs.current.delete(entry.path)
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-web-dir-entry={entry.name}
                    data-selected={isSelected ? '' : undefined}
                    onClick={() => setSelectedPath(entry.path)}
                    className={`flex w-full min-h-[44px] sm:min-h-[38px] items-center gap-2.5 rounded-xl px-3.5 py-2 text-left text-[15px] sm:text-[13px] transition-colors ${
                      isSelected
                        ? 'bg-accent/[0.11] text-text-primary font-medium'
                        : 'text-text-primary hover:bg-bg-tertiary/55 active:bg-bg-tertiary/75'
                    }`}
                  >
                    <Folder
                      size={16}
                      className={`shrink-0 ${isSelected ? 'text-accent' : 'text-text-tertiary'}`}
                    />
                    <span className="flex-1 min-w-0 truncate">{entry.name}</span>
                    {isSelected && <Check size={16} className="shrink-0 text-accent" />}
                  </button>
                )
              })}
            </div>
          )}
          {listing?.truncated && (
            <div className="px-3 py-2 text-[11px] text-text-tertiary">
              {t('web.pickFolderTruncated', { count: listing.entries.length })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3">
          <button
            type="button"
            data-web-dir-cancel=""
            onClick={cancel}
            className="px-4 py-2 sm:py-1.5 text-[14px] sm:text-[12px] rounded-xl bg-bg-tertiary/55 text-text-secondary hover:bg-bg-tertiary/90 hover:text-text-primary transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            data-web-dir-choose=""
            disabled={!hasValidSelection}
            onClick={choose}
            className="px-4 py-2 sm:py-1.5 text-[14px] sm:text-[12px] rounded-xl bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-40"
          >
            {t('web.pickFolderChoose')}
          </button>
        </div>
      </div>
    </div>
  )
}

function ArbitraryPickerDialog({ request }: { request: DirectoryPickRequest }): React.JSX.Element {
  const { t } = useTranslation()
  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [showHidden, setShowHidden] = useState(false)
  const [input, setInput] = useState('')
  const [creating, setCreating] = useState(false)
  const [creatingBusy, setCreatingBusy] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const canCreateFolder = typeof window.api?.fs?.createDirectory === 'function'
  /** 最近一次请求自己失败了（断线 …）：列表那里说一声，而不是一片空白 */
  const [fetchFailed, setFetchFailed] = useState(false)
  /** 最近一次请求的序号：慢的旧回包不盖掉新的 */
  const seqRef = useRef(0)

  const fetchListing = useCallback((path: string | undefined, hidden: boolean): void => {
    const seq = ++seqRef.current
    void window.api.fs
      .listDirectories({ ...(path ? { path } : {}), showHidden: hidden })
      .then((next) => {
        if (seq !== seqRef.current) return
        setListing(next)
        setInput(next.path)
        setFetchFailed(false)
        setLoading(false)
      })
      .catch(() => {
        if (seq !== seqRef.current) return
        setFetchFailed(true)
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    fetchListing(request.startPath, false)
  }, [fetchListing, request.startPath])

  const navigate = (path: string | undefined, hidden = showHidden): void => {
    setLoading(true)
    setCreating(false)
    setNewFolderName('')
    setCreateError(null)
    fetchListing(path, hidden)
  }

  const handleCreateFolder = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault()
    const name = newFolderName.trim()
    if (creatingBusy || !name || !listing || listing.error || !window.api.fs.createDirectory) return
    setCreatingBusy(true)
    setCreateError(null)
    try {
      const res = await window.api.fs.createDirectory({ parentPath: listing.path, name })
      if (!res.ok) {
        setCreateError(res.error)
        return
      }
      navigate(res.path)
    } catch {
      setCreateError('EIO')
    } finally {
      setCreatingBusy(false)
    }
  }

  const cancel = useCallback((): void => settleDirectoryPick(request.id, null), [request.id])
  const choose = (): void => {
    if (listing && !listing.error && !fetchFailed) settleDirectoryPick(request.id, listing.path)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') cancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cancel])

  const btn =
    'inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-md text-text-secondary hover:text-text-primary hover:bg-bg-hover transition-colors disabled:opacity-40 disabled:pointer-events-none'

  return (
    <div
      className="fixed inset-0 z-[1001] flex items-center justify-center bg-black/40"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) cancel()
      }}
    >
      <div
        data-web-directory-picker=""
        role="dialog"
        aria-modal="true"
        aria-label={t('web.pickFolderTitle')}
        className="flex w-[min(560px,92vw)] max-h-[80vh] flex-col rounded-xl border border-border-secondary bg-bg-primary text-text-primary shadow-2xl"
      >
        <div className="px-4 pt-4 pb-2 text-[13px] font-medium">{t('web.pickFolderTitle')}</div>
        <form
          className="flex items-center gap-1.5 px-4 pb-2"
          onSubmit={(e) => {
            e.preventDefault()
            navigate(input.trim() || undefined)
          }}
        >
          <button
            type="button"
            data-web-dir-up=""
            className={btn}
            disabled={!listing?.parent}
            onClick={() => listing?.parent && navigate(listing.parent)}
            title={t('web.pickFolderUp')}
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            data-web-dir-home=""
            className={btn}
            onClick={() => navigate(undefined)}
            title={t('web.pickFolderHome')}
          >
            <Home size={12} />
          </button>
          <input
            data-web-dir-path=""
            value={input}
            onChange={(e) => setInput(e.target.value)}
            spellCheck={false}
            className="flex-1 min-w-0 h-7 px-2 text-[12px] font-mono rounded-md border border-border-secondary bg-bg-secondary focus:outline-none focus:border-accent"
          />
          <button type="submit" data-web-dir-go="" className={btn}>
            {t('web.pickFolderGo')}
          </button>
          {canCreateFolder && (
            <button
              type="button"
              data-web-dir-new=""
              className={btn}
              disabled={!listing || !!listing.error || loading}
              onClick={() => {
                setCreating((v) => !v)
                setCreateError(null)
                setNewFolderName('')
              }}
              title={t('web.pickFolderNew')}
            >
              <FolderPlus size={13} />
            </button>
          )}
        </form>
        {creating && listing && !listing.error && (
          <form
            className="flex items-center gap-1.5 px-4 pb-2"
            onSubmit={(e) => void handleCreateFolder(e)}
          >
            <input
              data-web-dir-new-input=""
              value={newFolderName}
              disabled={creatingBusy}
              onChange={(e) => setNewFolderName(e.target.value)}
              placeholder={t('web.pickFolderNewPlaceholder')}
              autoFocus
              spellCheck={false}
              className="flex-1 min-w-0 h-7 px-2 text-[12px] rounded-md border border-border-secondary bg-bg-secondary focus:outline-none focus:border-accent disabled:opacity-50"
            />
            <button
              type="submit"
              data-web-dir-new-submit=""
              disabled={creatingBusy || !newFolderName.trim()}
              className="px-2.5 py-1 text-[11px] rounded-md bg-accent text-white hover:bg-accent-hover disabled:opacity-40 transition-colors"
            >
              {t('web.pickFolderNewCreate')}
            </button>
            {createError && (
              <span data-web-dir-new-error="" className="text-[11px] text-error">
                {createError}
              </span>
            )}
          </form>
        )}
        <div className="flex-1 min-h-[200px] overflow-y-auto border-y border-border-secondary/60">
          {fetchFailed && !loading ? (
            <div data-web-dir-error="request" className="px-4 py-6 text-[12px] text-error">
              {t('web.pickFolderFailed')}
            </div>
          ) : loading && !listing ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[12px] text-text-tertiary">
              <Loader2 size={13} className="animate-spin" />
              {t('web.pickFolderLoading')}
            </div>
          ) : listing?.error ? (
            <div data-web-dir-error={listing.error} className="px-4 py-6 text-[12px] text-error">
              {t('web.pickFolderError', { code: listing.error })}
            </div>
          ) : listing && listing.entries.length === 0 ? (
            <div className="px-4 py-6 text-[12px] text-text-tertiary">
              {t('web.pickFolderEmpty')}
            </div>
          ) : (
            <ul className={loading ? 'opacity-60' : undefined}>
              {listing?.entries.map((entry) => (
                <li key={entry.path}>
                  <button
                    type="button"
                    data-web-dir-entry={entry.name}
                    onClick={() => navigate(entry.path)}
                    className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-[12px] hover:bg-bg-hover"
                  >
                    <Folder size={13} className="shrink-0 text-text-tertiary" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {listing?.truncated && (
            <div className="px-4 py-2 text-[11px] text-text-tertiary">
              {t('web.pickFolderTruncated', { count: listing.entries.length })}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 px-4 py-3">
          <label className="flex items-center gap-1.5 text-[11px] text-text-secondary select-none">
            <input
              type="checkbox"
              data-web-dir-hidden=""
              checked={showHidden}
              onChange={(e) => {
                setShowHidden(e.target.checked)
                navigate(listing?.path, e.target.checked)
              }}
            />
            {t('web.pickFolderShowHidden')}
          </label>
          <div className="flex-1" />
          <button
            type="button"
            data-web-dir-cancel=""
            onClick={cancel}
            className="px-3 py-1.5 text-[12px] rounded-md text-text-secondary hover:bg-bg-hover transition-colors"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            data-web-dir-choose=""
            disabled={!listing || !!listing.error || loading || fetchFailed}
            onClick={choose}
            className="px-3 py-1.5 text-[12px] rounded-md bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-40"
          >
            {t('web.pickFolderChoose')}
          </button>
        </div>
      </div>
    </div>
  )
}
