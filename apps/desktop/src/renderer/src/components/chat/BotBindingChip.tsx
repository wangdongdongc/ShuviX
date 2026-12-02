/**
 * bot 会话头部的工作位置胶囊：bot 会话只归属 bot，同一个 bot 的会话散在不同项目里 ——
 * 头部说清楚「这一条在哪干活」：引用的项目名、「项目已删除」或「临时」。
 * 建会话时定下、之后不变，点它在访达里打开那个文件夹。
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FolderOpen } from 'lucide-react'
import { getChatApi, getHostApi, useChatStore } from '@shuvix/chat-ui'
import { boundBotOf, workProjectOf } from '@shuvix/chat-protocol/botSession'
import { useProjects } from '@shuvix/app-shell'

export function BotBindingChip({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  const settings = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.settings)
  const bot = boundBotOf(settings)
  const workProject = workProjectOf(settings)
  const { projects, archivedProjects } = useProjects()
  // 引用的项目已删除时会话在哪个文件夹里干活（路径快照）—— 胶囊上标它的名字
  const [fallbackDir, setFallbackDir] = useState<{ sessionId: string; dir: string } | null>(null)

  // 归档了的项目还在（只是不在侧栏里）：照样标它的名字
  const project = workProject
    ? [...projects, ...archivedProjects].find((p) => p.id === workProject)
    : undefined
  const projectGone = !!bot && !!workProject && !project
  // hook 要在下面那个「不是 bot 会话就不画」之前：同一个挂着的胶囊会在普通会话与 bot 会话之间切换
  useEffect(() => {
    if (!projectGone) return
    let alive = true
    void getChatApi()
      .session.getById(sessionId)
      .then((s) => {
        if (alive && s?.workingDirectory) setFallbackDir({ sessionId, dir: s.workingDirectory })
      })
    return () => {
      alive = false
    }
  }, [projectGone, sessionId])

  if (!bot) return null

  const goneDir = fallbackDir?.sessionId === sessionId ? fallbackDir.dir : undefined
  const location = workProject
    ? project
      ? project.name || t('sidebar.unnamedProject')
      : goneDir
        ? `${t('sidebar.botProjectGone')} · ${goneDir.split(/[\\/]/).filter(Boolean).pop() ?? goneDir}`
        : t('sidebar.botProjectGone')
    : t('sidebar.botTempLocation')
  const openLocation = async (): Promise<void> => {
    const dir = (await getChatApi().session.getById(sessionId))?.workingDirectory
    if (dir) await getHostApi()?.app.openFolder(dir)
  }
  return (
    <div className="flex items-center gap-1.5 min-w-0" data-bot-binding={bot}>
      <button
        type="button"
        onClick={() => void openLocation()}
        className={`flex items-center gap-1 rounded-full border border-border-secondary bg-bg-secondary/60 px-2 py-0.5 text-[11px] text-text-secondary hover:bg-bg-hover ${
          projectGone ? 'opacity-60' : ''
        }`}
        title={goneDir ? `${location}\n${goneDir}` : location}
        data-bot-location={workProject ? (project ? 'project' : 'gone') : 'temp'}
      >
        <FolderOpen size={11} className="shrink-0 text-text-tertiary" />
        <span className="truncate max-w-[140px]">{location}</span>
      </button>
    </div>
  )
}
