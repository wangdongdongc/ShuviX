/**
 * 添加外部技能目录弹窗 —— 支持两种模式：
 * - 传入固定 `path`（桌面本机 OS 文件夹选择器已选好目录）：只填目录名；
 * - 未传 `path`（外部 `shuvix-execd` / Unkernel / Web 客户端）：同时填写执行环境内的目录路径与目录名，
 *   目录名在未手动修改时自动跟随路径末段。
 *
 * 失败原因（目录不存在 / 与默认目录同路径 / 名字已被占用）由主进程校验后原样显示在输入框下方。
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { useDialogClose } from '@shuvix/chat-ui'

export interface SkillDirDialogProps {
  /** 已选好的目录绝对路径；省略时允许用户直接输入执行环境中的路径 */
  path?: string
  /** 提交：成功返回 null，失败返回人读原因（显示并停留） */
  onSubmit: (name: string, path: string) => Promise<string | null>
  onClose: () => void
}

function baseNameOf(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? ''
}

export function SkillDirDialog({
  path: initialPath,
  onSubmit,
  onClose
}: SkillDirDialogProps): React.JSX.Element {
  const { t } = useTranslation()
  const { closing, handleClose } = useDialogClose(onClose)
  const pathEditable = !initialPath
  const [dirPath, setDirPath] = useState(() => initialPath ?? '')
  const [name, setName] = useState(() => (initialPath ? baseNameOf(initialPath) : ''))
  const [nameTouched, setNameTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const pathInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (pathEditable) {
      pathInputRef.current?.focus()
    } else {
      nameInputRef.current?.select()
    }
  }, [pathEditable])

  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') handleClose()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [handleClose])

  const handlePathChange = (nextPath: string): void => {
    setDirPath(nextPath)
    if (!nameTouched) {
      setName(baseNameOf(nextPath.trim()))
    }
  }

  const submit = async (): Promise<void> => {
    const trimmedName = name.trim()
    const trimmedPath = dirPath.trim()
    if (!trimmedName || !trimmedPath || busy) return
    setBusy(true)
    setError(null)
    try {
      const reason = await onSubmit(trimmedName, trimmedPath)
      if (reason === null) onClose()
      else setError(reason)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center bg-black/40 dialog-overlay${closing ? ' dialog-closing' : ''}`}
      onClick={handleClose}
    >
      <div
        className="w-[420px] max-w-[90vw] bg-bg-primary border border-border-secondary rounded-xl shadow-xl dialog-panel"
        onClick={(e) => e.stopPropagation()}
        data-skill-dir-dialog
      >
        <div className="flex items-start justify-between px-4 pt-3 pb-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-text-primary">{t('settings.skillDirAdd')}</h3>
            {!pathEditable && (
              <p
                className="font-mono text-[10px] text-text-tertiary mt-0.5 truncate"
                title={dirPath}
              >
                {dirPath}
              </p>
            )}
          </div>
          <button
            onClick={handleClose}
            className="p-1 rounded-lg hover:bg-bg-hover text-text-tertiary hover:text-text-primary transition-colors"
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-4 pb-3 border-t border-border-secondary/50 pt-3 space-y-2.5">
          {pathEditable && (
            <div>
              <label className="block text-[11px] text-text-secondary mb-1">
                {t('runtimeEnv.skillDirPathLabel')}
              </label>
              <input
                ref={pathInputRef}
                value={dirPath}
                onChange={(e) => handlePathChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void submit()
                }}
                placeholder={t('runtimeEnv.skillDirPathPlaceholder')}
                className="w-full px-2 py-1.5 rounded-lg bg-bg-secondary border border-border-secondary font-mono text-[12px] text-text-primary outline-none focus:border-accent/50"
              />
            </div>
          )}
          <div>
            <label className="block text-[11px] text-text-secondary mb-1">
              {t('settings.skillDirName')}
            </label>
            <input
              ref={nameInputRef}
              value={name}
              autoFocus={!pathEditable}
              onChange={(e) => {
                setNameTouched(true)
                setName(e.target.value)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit()
              }}
              placeholder={t('settings.skillDirNamePlaceholder')}
              className="w-full px-2 py-1.5 rounded-lg bg-bg-secondary border border-border-secondary text-[13px] text-text-primary outline-none focus:border-accent/50"
            />
          </div>
          {error && (
            <p className="mt-1 text-[11px] text-red-500 whitespace-pre-wrap break-words">{error}</p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button
              onClick={handleClose}
              className="px-3 py-1.5 rounded-lg text-xs text-text-secondary hover:bg-bg-hover transition-colors"
            >
              {t('common.cancel')}
            </button>
            <button
              onClick={() => void submit()}
              disabled={!name.trim() || !dirPath.trim() || busy}
              className="px-3 py-1.5 rounded-lg text-xs bg-accent/15 text-accent hover:bg-accent/25 transition-colors disabled:opacity-50"
            >
              {t('settings.skillDirAdd')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
