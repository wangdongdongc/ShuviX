/**
 * SkillGroup —— 侧栏的「技能」分组。一个技能是**目录**（`SKILL.md` + `references/` 那些伴随
 * 文件），所以这一组比智能体那组多一层：
 *
 *   - **内置技能（只读）不占文件夹行**，平铺在最上面，行首一把锁 —— 和内置智能体 / 策略 / Hook 的行同一副样子；
 *   - **目录成行、可折叠**：与别的智能体共用的 `~/.claude/skills` / `~/.agents/skills`（宿主固定
 *     列出、移不掉、整组缺省关着），再是用户添加的外部目录；
 *   - **默认目录（`~/.shuvix/skills/`）不占一行**，它的技能直接平铺在最后 —— 它是「你自己的
 *     技能」的那一摞，和智能体那组的用户档案同一副样子，多包一层文件夹只是多一次点击。
 *
 * 顺序由宿主给（内置 → 共用 → 外部目录 → 默认），这里只按 `isBuiltin` / `isDefault` 决定「画不画那行文件夹」。
 * 没有文件夹行的那两组，整组开关收在组头菜单里。
 *
 * 点任一行技能 = 打开 / 复用它 `SKILL.md` 的**笔记本会话**（内置那份只读）—— 与 Bots、智能体
 * 档案、知识库条目同一条路。技能比它们多一样东西：**启用开关**（单个技能 + 整个目录两级）。
 * 开关收在右键 / ⋮ 菜单里，禁用的行划线表示（与被覆盖的智能体行同一副样子）——
 * 侧栏每行常驻一个控件与这里的语汇不符。
 *
 * prop 驱动、不触宿主 API：清单 / 打开 / 开关 / 增删目录 / 删除技能由宿主注入。扫描是懒的：
 * 首次展开才扫，之后展开 + 窗口聚焦 + `skill.changed` 事件重扫，stale-guard 防乱序回包。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { BookOpen, FolderClosed, FolderOpen, Lock } from 'lucide-react'
import { useAppEvent, useChatStore } from '@shuvix/chat-ui'
import {
  SKILL_BUILTIN_PROJECT_ID,
  SKILL_DEFAULT_PROJECT_ID,
  isSkillProjectId,
  skillExternalProjectId,
  skillNotebookPath
} from '@shuvix/chat-protocol/skillNotes'
import { builtinSkillCopy, sameAsIdentifier } from '@shuvix/chat-protocol/builtinExtensionCopy'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import { SessionGroup } from './SessionGroup'
import {
  LibraryPage,
  type LibraryDrill,
  type LibraryPageRow,
  type LibraryPageSection
} from './LibraryPage'
import { RowMenuButton } from './RowMenuButton'
import { AnimatedCollapse } from '../common/AnimatedCollapse'
import { useFocusDim } from './useFocusDim'
import { useContextMenu } from '../contextmenu/ContextMenuProvider'

/** 分组里的一个技能 */
export interface SkillGroupItem {
  /** 技能标识：默认 / 内置目录为原名，外部目录为 `<dirName>:<skillName>` —— 宿主按它认 */
  name: string
  /** 行上显示的名字（外部技能去掉目录前缀） */
  displayName: string
  /**
   * 这个技能在磁盘上的**目录名**（`basePath` 的最后一段）。刻意由宿主给而不在这里从 `name`
   * 切：技能的 name 来自 SKILL.md frontmatter，与目录名并不总是相等，按名字推会指到一个
   * 不存在的文件上。这里只用它认「哪一行是当前开着的那份笔记」。
   */
  dirEntry: string
  /** 触发条件（行的 title 提示） */
  description: string
  isEnabled: boolean
}

/** 一个技能目录 */
export interface SkillGroupFolder {
  /** 目录名（默认目录固定 `default`，内置固定 `builtin`，外部是用户取的名字） */
  dirName: string
  dirPath: string
  /** 默认目录：**不画文件夹行**，技能平铺在最后 */
  isDefault: boolean
  /** 内置目录：**不画文件夹行**，技能平铺在最前面、行首挂锁；只读（不能移除、里面的技能不能删） */
  isBuiltin: boolean
  /**
   * 与别的智能体共用的目录（`~/.claude/skills` / `~/.agents/skills`）：宿主固定列出，不能移除，
   * 里面的技能照常可编辑（是用户自己的文件）；整组开关缺省关着
   */
  isShared: boolean
  /** 行上显示的名字（共用目录是它的路径写法）；不给就显示 dirName */
  label?: string
  /** 整组开关：关掉之后组内技能全部失效 */
  isEnabled: boolean
  skills: SkillGroupItem[]
}

/** 宿主注入的技能注册表能力（桌面：window.api.skill 的窄投影） */
export interface SkillGroupAdapter {
  /** 拉取清单，**按展示顺序**：内置 → 共用 → 外部目录 → 默认目录（须为稳定引用，避免重复扫描） */
  list: () => Promise<SkillGroupFolder[]>
  /** 打开 / 复用这个技能 SKILL.md 的笔记本会话 */
  open: (skill: SkillGroupItem) => void | Promise<void>
  /** 单个技能的启用开关（回执不看：写完由宿主广播 `skill.changed`，本组照常重扫） */
  setSkillEnabled: (skill: SkillGroupItem, isEnabled: boolean) => void | Promise<unknown>
  /** 整个目录的启用开关（同上） */
  setFolderEnabled: (folder: SkillGroupFolder, isEnabled: boolean) => void | Promise<unknown>
  /** 添加一个外部技能目录（宿主负责选目录 + 取名） */
  addFolder: () => void | Promise<void>
  /** 移除一个外部技能目录（宿主自带确认框） */
  removeFolder: (folder: SkillGroupFolder) => void
  /** 删除默认目录里的一个技能（整个子目录；宿主自带确认框） */
  deleteSkill: (skill: SkillGroupItem) => void
  /** 在系统文件管理器里打开某个技能目录 */
  openFolder: (folder: SkillGroupFolder) => void | Promise<unknown>
}

export interface SkillGroupProps {
  adapter: SkillGroupAdapter
  /** 两层导航（手机布局的资料库，见 LibraryPage）：顶层画一行导航行，轮到自己时只画这一组的那一页 */
  drill?: LibraryDrill
  /** 仅展示控制面内置技能（「内置技能」分组，不显示外部/执行面目录管理菜单） */
  builtinOnly?: boolean
  /** `builtinOnly` 模式下组头菜单的快捷跳转：打开运行环境页管理自定义技能 */
  onManageEnvSkills?: () => void
}

export function SkillGroup({
  adapter,
  drill,
  builtinOnly = false,
  onManageEnvSkills
}: SkillGroupProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const { dim } = useFocusDim()
  const showContextMenu = useContextMenu()
  // 活动会话是不是某个技能的 SKILL.md 笔记本（分组头高亮 + 命中行选中态）。合成字符串键，
  // 免得选择器每次返回新对象（useChatStore 按 Object.is 比较）
  const activeNote = useChatStore((s) => {
    const active = s.sessions.find((x) => x.id === s.activeSessionId)
    if (!isSkillProjectId(active?.projectId)) return null
    const path = active?.settings.notebookPath
    return path ? `${active?.projectId}:${path}` : null
  })
  const isNoteActive = activeNote !== null

  const [collapsed, setCollapsed] = useState(true)
  /** 展开着的目录（默认全折叠 —— 一个外部目录动辄几十个技能） */
  const [openDirs, setOpenDirs] = useState<Set<string>>(() => new Set())
  const [scanned, setScanned] = useState<SkillGroupFolder[] | null>(null)
  const scannedOnce = useRef(false)
  const scanSeq = useRef(0)

  const scan = useCallback(async (): Promise<void> => {
    scannedOnce.current = true
    const seq = ++scanSeq.current
    try {
      const r = await adapter.list()
      if (seq === scanSeq.current) setScanned(r)
    } catch {
      if (seq === scanSeq.current) setScanned([])
    }
  }, [adapter])

  useEffect(() => {
    const onFocus = (): void => {
      if (scannedOnce.current) void scan()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [scan])

  // 宿主观察到的变更（开关 / 增删目录 / 删除技能 / 经笔记本落盘的 SKILL.md 编辑）
  useAppEvent('skill.changed', () => {
    if (scannedOnce.current) void scan()
  })

  const toggle = (): void => {
    const next = !collapsed
    setCollapsed(next)
    if (!next) void scan()
  }

  // 两层导航：顶层那一行要写数量，一挂上就扫（桌面的树是展开时才扫）
  const drilling = drill !== undefined
  useEffect(() => {
    if (!drilling) return
    let alive = true
    // 延后一拍：扫描回来才写状态，不在 effect 里同步动它
    void Promise.resolve().then(() => {
      if (alive) void scan()
    })
    return () => {
      alive = false
    }
  }, [drilling, scan])

  const toggleDir = (dirName: string): void =>
    setOpenDirs((prev) => {
      const next = new Set(prev)
      if (next.has(dirName)) next.delete(dirName)
      else next.add(dirName)
      return next
    })

  /** 这个目录的笔记本承载项目 id（与 main 侧 skillNotes 的那张表同源） */
  const carrierIdOf = (folder: SkillGroupFolder): string =>
    folder.isDefault
      ? SKILL_DEFAULT_PROJECT_ID
      : folder.isBuiltin
        ? SKILL_BUILTIN_PROJECT_ID
        : skillExternalProjectId(folder.dirName)

  /** 这一行技能是不是当前活动的那份笔记（承载项目 + 目录内路径逐字对上） */
  const isActiveSkill = (folder: SkillGroupFolder, skill: SkillGroupItem): boolean =>
    activeNote === `${carrierIdOf(folder)}:${skillNotebookPath(skill.dirEntry)}`

  const openGroupMenu = (e: React.MouseEvent): void => {
    const def = scanned?.find((f) => f.isDefault)
    const builtin = scanned?.find((f) => f.isBuiltin)
    const items: ContextMenuItem[] = builtinOnly
      ? [
          ...(builtin
            ? [
                {
                  id: 'toggle-builtin',
                  label: builtin.isEnabled
                    ? t('settings.skillBuiltinDisable')
                    : t('settings.skillBuiltinEnable')
                }
              ]
            : []),
          ...(onManageEnvSkills
            ? [
                ...(builtin ? [{ type: 'separator' as const }] : []),
                { id: 'manage-env-skills', label: t('sidebar.manageEnvSkills') }
              ]
            : []),
          { type: 'separator' as const },
          { id: 'refresh', label: t('panel.filesRefresh') }
        ]
      : [
          { id: 'add-folder', label: t('settings.skillDirAdd') },
          { id: 'open-default', label: t('settings.skillOpenDir') },
          ...(def
            ? [
                {
                  id: 'toggle-default',
                  label: def.isEnabled
                    ? t('settings.skillDefaultDisable')
                    : t('settings.skillDefaultEnable')
                }
              ]
            : []),
          ...(builtin
            ? [
                {
                  id: 'toggle-builtin',
                  label: builtin.isEnabled
                    ? t('settings.skillBuiltinDisable')
                    : t('settings.skillBuiltinEnable')
                }
              ]
            : []),
          { type: 'separator' as const },
          { id: 'refresh', label: t('panel.filesRefresh') }
        ]
    void showContextMenu(e, items, (action) => {
      if (action === 'add-folder') void adapter.addFolder()
      if (action === 'open-default' && def) void adapter.openFolder(def)
      if (action === 'toggle-default' && def) void adapter.setFolderEnabled(def, !def.isEnabled)
      if (action === 'toggle-builtin' && builtin)
        void adapter.setFolderEnabled(builtin, !builtin.isEnabled)
      if (action === 'manage-env-skills') onManageEnvSkills?.()
      if (action === 'refresh') void scan()
    })
  }

  const openFolderMenu = (folder: SkillGroupFolder, e: React.MouseEvent): void => {
    const items: ContextMenuItem[] = [
      { id: 'toggle', label: folder.isEnabled ? t('common.disable') : t('common.enable') },
      { id: 'open', label: t('settings.skillOpenDir') },
      // 共用目录是宿主固定列出的，没有「移除」可言
      ...(folder.isShared
        ? []
        : [{ type: 'separator' as const }, { id: 'remove', label: t('settings.skillDirRemove') }])
    ]
    void showContextMenu(e, items, (action) => {
      if (action === 'toggle') void adapter.setFolderEnabled(folder, !folder.isEnabled)
      if (action === 'open') void adapter.openFolder(folder)
      if (action === 'remove') adapter.removeFolder(folder)
    })
  }

  const openSkillMenu = (
    folder: SkillGroupFolder,
    skill: SkillGroupItem,
    e: React.MouseEvent
  ): void => {
    const items: ContextMenuItem[] = [
      { id: 'toggle', label: skill.isEnabled ? t('common.disable') : t('common.enable') },
      // 删除只对默认目录开放：外部目录是用户自己的文件夹（移除来源即可），内置随包发布
      ...(folder.isDefault
        ? [{ type: 'separator' as const }, { id: 'delete', label: t('common.delete') }]
        : [])
    ]
    void showContextMenu(e, items, (action) => {
      if (action === 'toggle') void adapter.setSkillEnabled(skill, !skill.isEnabled)
      if (action === 'delete') adapter.deleteSkill(skill)
    })
  }

  // 行的通用外壳：与 Bots / 智能体 / 知识库条目行同一副排版
  const rowClass = (active: boolean, indented: boolean): string =>
    `group relative sb-row ${indented ? 'sb-depth-1' : ''} cursor-pointer transition-opacity duration-200 ${
      active
        ? 'bg-bg-active/80 text-text-primary'
        : `text-text-primary hover:bg-bg-hover/60 ${
            dim && isNoteActive ? 'opacity-30 hover:opacity-100' : ''
          }`
    }`

  const skillRow = (folder: SkillGroupFolder, skill: SkillGroupItem): React.JSX.Element => {
    // 整组关掉时组内技能一律失效 —— 行上要看得出来，否则「我明明开着」是个谜
    const off = !skill.isEnabled || !folder.isEnabled
    // 内置技能以本地化名字为主（与内置智能体那组一致）；标识名是斜杠命令与档案里写的那个，并排留着，
    // 悬停时让位给 ⋮ 按钮。说明也换成界面文案 —— frontmatter 那段是写给模型的触发说明
    const copy = folder.isBuiltin ? builtinSkillCopy(skill.name, t) : undefined
    const showIdentifier = !!copy && !sameAsIdentifier(copy.label, skill.displayName)
    const active = isActiveSkill(folder, skill)
    return (
      <div
        key={skill.name}
        data-skill-row={skill.name}
        {...(off ? { 'data-skill-off': '' } : {})}
        onClick={() => void adapter.open(skill)}
        onContextMenu={(e) => openSkillMenu(folder, skill, e)}
        title={copy?.hint ?? skill.description}
        className={rowClass(active, !folder.isDefault && !folder.isBuiltin)}
      >
        {folder.isBuiltin ? (
          // 与内置智能体 / 策略 / Hook 同一副锁（= 这行只能看）
          <span
            title={t('tool.subAgentBuiltin')}
            aria-label={t('tool.subAgentBuiltin')}
            className={`sb-icon text-text-tertiary ${off ? 'opacity-40' : ''}`}
          >
            <Lock size={11} />
          </span>
        ) : (
          // 与分组头同一个 BookOpen；着色同知识库条目行（选中 accent，否则淡）
          <BookOpen
            className={`sb-icon ${active ? 'text-accent' : 'text-text-tertiary'} ${off ? 'opacity-40' : ''}`}
          />
        )}
        <span
          className={`flex-1 min-w-0 truncate ${showIdentifier ? '' : 'group-hover:pr-5'} ${off ? 'line-through opacity-60' : ''}`}
        >
          {copy?.label ?? skill.displayName}
        </span>
        {showIdentifier && (
          <span
            data-skill-identifier
            className="flex-shrink-0 pr-0.5 text-[10px] font-mono text-text-tertiary group-hover:invisible"
          >
            {skill.displayName}
          </span>
        )}
        <RowMenuButton
          className="absolute right-1.5 opacity-0 group-hover:opacity-100"
          onOpen={(e) => openSkillMenu(folder, skill, e)}
        />
      </div>
    )
  }

  const groupLabel = builtinOnly ? t('sidebar.builtinSkillsGroup') : t('sidebar.skillsGroup')

  if (drill) {
    const label = groupLabel
    const folders = builtinOnly ? (scanned ?? []).filter((f) => f.isBuiltin) : (scanned ?? [])
    const total = folders.reduce((n, folder) => n + folder.skills.length, 0)
    if (drill.scope === null) {
      return (
        <SessionGroup
          label={label}
          variant="skills"
          onMenu={openGroupMenu}
          nav={{ key: 'skills', count: total, onOpen: () => drill.onOpen('skills', label) }}
        >
          {null}
        </SessionGroup>
      )
    }
    if (drill.scope !== 'skills') return null
    const rowOf = (folder: SkillGroupFolder, skill: SkillGroupItem): LibraryPageRow => {
      // 整组关掉时组内技能一律失效 —— 行上要看得出来
      const off = !skill.isEnabled || !folder.isEnabled
      // 内置技能以本地化名字为主，标识名并排留着；说明也换成界面文案
      const copy = folder.isBuiltin ? builtinSkillCopy(skill.name, t) : undefined
      const showIdentifier = !!copy && !sameAsIdentifier(copy.label, skill.displayName)
      return {
        key: skill.name,
        attrs: { 'data-skill-row': skill.name, ...(off ? { 'data-skill-off': '' } : {}) },
        title: copy?.label ?? skill.displayName,
        identifier: showIdentifier ? skill.displayName : undefined,
        description: copy?.hint ?? skill.description,
        locked: folder.isBuiltin,
        struck: off,
        dimmed: off,
        badge: off ? t('sidebar.disabledBadge') : undefined,
        onOpen: () => void adapter.open(skill),
        onMenu: (e) => openSkillMenu(folder, skill, e)
      }
    }
    // 自己的在上（默认目录），然后是共用 / 外部目录各一节（空目录也画：移除入口在它的菜单上），内置在最后
    const sections: LibraryPageSection[] = [
      ...folders
        .filter((folder) => folder.isDefault)
        .map(
          (folder): LibraryPageSection => ({
            key: `dir:${folder.dirName}`,
            label: t('mobile.libraryMine'),
            off: !folder.isEnabled,
            rows: folder.skills.map((skill) => rowOf(folder, skill))
          })
        ),
      ...folders
        .filter((folder) => !folder.isDefault && !folder.isBuiltin)
        .map(
          (folder): LibraryPageSection => ({
            key: `dir:${folder.dirName}`,
            label: folder.label ?? folder.dirName,
            attrs: {
              'data-skill-folder': folder.dirName,
              ...(folder.isEnabled ? {} : { 'data-skill-off': '' })
            },
            off: !folder.isEnabled,
            onMenu: (e) => openFolderMenu(folder, e),
            rows: folder.skills.map((skill) => rowOf(folder, skill)),
            emptyHint: t('settings.skillEmpty')
          })
        ),
      ...folders
        .filter((folder) => folder.isBuiltin)
        .map(
          (folder): LibraryPageSection => ({
            key: `dir:${folder.dirName}`,
            label: t('mobile.libraryBuiltin'),
            off: !folder.isEnabled,
            rows: folder.skills.map((skill) => rowOf(folder, skill))
          })
        )
    ]
    const own = folders
      .filter((folder) => !folder.isBuiltin)
      .reduce((n, folder) => n + folder.skills.length, 0)
    return (
      <LibraryPage
        pageKey="skills"
        drill={drill}
        sections={sections}
        emptyHint={t('settings.skillEmpty')}
        countText={[
          t('mobile.libraryCount', { count: total, name: label }),
          own > 0 ? t('mobile.libraryOwn', { count: own }) : ''
        ]
          .filter(Boolean)
          .join(' · ')}
        onMenu={openGroupMenu}
        menuLabel={t('sidebar.moreActions')}
      />
    )
  }

  const displayed = builtinOnly && scanned !== null ? scanned.filter((f) => f.isBuiltin) : scanned

  return (
    <SessionGroup
      label={groupLabel}
      variant="skills"
      collapsed={collapsed}
      onToggle={toggle}
      active={isNoteActive}
      dim={dim && !isNoteActive}
      onMenu={openGroupMenu}
    >
      {displayed !== null &&
        // 空态 = 连一个可画的目录行都没有，且平铺的那两组也没有技能（外部目录哪怕是空的也占一行）
        (displayed.every((f) => (f.isDefault || f.isBuiltin) && f.skills.length === 0) ? (
          <div className="sb-hint">{t('settings.skillEmpty')}</div>
        ) : (
          <>
            {/* 内置技能：不画文件夹行，平铺在最前面 */}
            {displayed
              .filter((f) => f.isBuiltin)
              .flatMap((folder) => folder.skills.map((skill) => skillRow(folder, skill)))}
            {/* 目录（共用 → 外部），顺序由宿主给 */}
            {!builtinOnly &&
              displayed
                // 空目录也画行：移除入口只长在文件夹行的菜单上，把空目录藏起来就等于
                // 「加错了一个目录，从此只能手改 .config.json」。一个技能都没有的目录展开是空的，
                // 那正是它的实情
                .filter((f) => !f.isDefault && !f.isBuiltin)
                .map((folder) => {
                  const open = openDirs.has(folder.dirName)
                  return (
                    <div key={folder.dirName}>
                      <div
                        data-skill-folder={folder.dirName}
                        {...(folder.isEnabled ? {} : { 'data-skill-off': '' })}
                        onClick={() => toggleDir(folder.dirName)}
                        onContextMenu={(e) => openFolderMenu(folder, e)}
                        title={folder.dirPath}
                        className={rowClass(false, false)}
                      >
                        <span
                          className={`sb-icon text-text-tertiary ${folder.isEnabled ? '' : 'opacity-40'}`}
                        >
                          {open ? (
                            <FolderOpen className="sb-icon" />
                          ) : (
                            <FolderClosed className="sb-icon" />
                          )}
                        </span>
                        <span
                          className={`flex-1 min-w-0 truncate group-hover:pr-5 ${folder.isEnabled ? '' : 'line-through opacity-60'}`}
                        >
                          {folder.label ?? folder.dirName}
                        </span>
                        <RowMenuButton
                          className="absolute right-1.5 opacity-0 group-hover:opacity-100"
                          onOpen={(e) => openFolderMenu(folder, e)}
                        />
                      </div>
                      <AnimatedCollapse open={open}>
                        <div>{folder.skills.map((skill) => skillRow(folder, skill))}</div>
                      </AnimatedCollapse>
                    </div>
                  )
                })}
            {/* 默认目录：不画文件夹行，技能平铺在最后（同智能体那组的用户档案） */}
            {!builtinOnly &&
              displayed
                .filter((f) => f.isDefault)
                .flatMap((folder) => folder.skills.map((skill) => skillRow(folder, skill)))}
          </>
        ))}
    </SessionGroup>
  )
}
