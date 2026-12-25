/**
 * KnowledgeGroup —— 侧栏的「知识库」分组：`~/.shuvix/knowledge/` 下每个子目录一个的用户库，加上
 * 置顶的**内置库**（ShuviX 自己的说明书，只读，带书签图标），排在 Bots 之下。**一个库一个 OKF
 * bundle**：树 = 每个库 → 条目。
 *
 * **项目库不在这里**（2026-10-10）：每个项目自己的库挂在侧栏那个项目组里，叫「项目知识库」
 * （ProjectKnowledgeFolder，接替退役的项目记忆的位置）—— 它跟着项目走，不是用户圈定的一个库。
 *
 * prop 驱动、不触宿主 API（同 BotGroup）：清单 / 打开 / 打开目录 / 在文件夹中显示
 * 由宿主注入。树形派生在 knowledgeTree.ts（纯函数，可单测），行与目录的渲染在 KnowledgeTreeView。
 * 扫描是懒的：**首次展开才扫**（清单只读，不建任何目录），之后每次展开 + 窗口聚焦 +
 * `knowledge.changed` 事件（宿主观察到的 agent 写入）重扫，stale-guard 防乱序回包。库默认折叠 ——
 * 用户要看的是条目，不是一列库名。
 *
 * 组头菜单 = 新建知识库 / 打开目录 / 刷新。改名与删除仍然交给文件系统（「打开知识库目录」）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAppEvent, useChatStore } from '@shuvix/chat-ui'
import { KNOWLEDGE_BOTS_DIR, KNOWLEDGE_PROJECTS_DIR } from '@shuvix/chat-protocol/knowledge'
import type { ContextMenuItem } from '@shuvix/chat-protocol/types/contextMenu'
import { SessionGroup } from './SessionGroup'
import { useFocusDim } from './useFocusDim'
import { useContextMenu } from '../contextmenu/ContextMenuProvider'
import { buildKnowledgeTree, type KnowledgeTreeDir } from './knowledgeTree'
import {
  LIBRARY_KNOWLEDGE_BASE_PREFIX,
  LibraryPage,
  type LibraryDrill,
  type LibraryPageRow
} from './LibraryPage'
import {
  EMPTY_KNOWLEDGE_LISTING,
  KnowledgeTreeView,
  renderKnowledgeDraft,
  useActiveKnowledgeNotePath,
  useKnowledgeDraft,
  type KnowledgeGroupAdapter,
  type KnowledgeListing
} from './KnowledgeTreeView'
import { LibrarianSessionRow } from './LibrarianSessionRow'
import { useKnowledgeLibrarians } from './useKnowledgeLibrarians'

export type {
  KnowledgeCreateResult,
  KnowledgeGroupAdapter,
  KnowledgeListing
} from './KnowledgeTreeView'

export interface KnowledgeGroupProps {
  adapter: KnowledgeGroupAdapter
  /**
   * 两层导航（手机布局的资料库，见 LibraryPage）：顶层画一行导航行；`knowledge` 那一页是各个库，
   * `knowledge:<库的路径>` 是那个库里的文件夹与条目（文件夹照旧就地展开）
   */
  drill?: LibraryDrill
}

/**
 * 项目库与 bot 库的条目 / 目录 id —— 这一组不画它们：它们挂在各自的项目组 / bot 组里（「项目知识库」/「Bot 知识库」）
 */
const OWNED_CONTAINERS = [KNOWLEDGE_PROJECTS_DIR, KNOWLEDGE_BOTS_DIR]
const notProjectBundle = (id: string): boolean =>
  !OWNED_CONTAINERS.some((c) => id === c || id.startsWith(`${c}/`))

export function KnowledgeGroup({ adapter, drill }: KnowledgeGroupProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const { dim } = useFocusDim()
  const showContextMenu = useContextMenu()

  // 活动会话是否为本组某个库里的笔记本（分组头高亮 + 命中行选中态）；项目库的笔记本归项目组
  const activeEntry = useActiveKnowledgeNotePath()
  const activeNotePath = activeEntry !== null && notProjectBundle(activeEntry) ? activeEntry : null
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const librarianSummaries = useKnowledgeLibrarians(adapter, true)
  const activeLibrarian = librarianSummaries.find(
    (l) => l.sessionId === activeSessionId && notProjectBundle(l.bundle)
  )
  const isActive = activeNotePath !== null || activeLibrarian !== undefined

  const [collapsed, setCollapsed] = useState(true)
  const [scanned, setScanned] = useState<KnowledgeListing | null>(null)
  // 翻转集而非展开集：顶层目录默认展开、更深层默认折叠，翻转一次即取反；重扫新增的
  // 目录天然落在各自的默认态，无需与扫描结果对账
  const [toggled, setToggled] = useState<Set<string>>(() => new Set())
  // 是否扫过（聚焦 / 事件重扫只在首次展开后生效）
  const scannedOnce = useRef(false)
  // 递增序号丢弃过期回包（聚焦 / 事件 / 手动刷新并发时只认最后一次）
  const scanSeq = useRef(0)

  const scan = useCallback(async (): Promise<void> => {
    scannedOnce.current = true
    const seq = ++scanSeq.current
    try {
      const r = await adapter.list()
      if (seq === scanSeq.current) setScanned(r)
    } catch {
      if (seq === scanSeq.current) setScanned(EMPTY_KNOWLEDGE_LISTING)
    }
  }, [adapter])

  const drafts = useKnowledgeDraft(adapter, scan)

  useEffect(() => {
    const onFocus = (): void => {
      if (scannedOnce.current) void scan()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [scan])

  // 宿主观察到的写入（knowledge 工具 / 文件工具落在根目录下）—— 列表跟着走，不必等切窗口；
  // 没展开过就不扫，下次展开自然会扫。外部编辑（Obsidian）不广播，靠聚焦重扫兜底
  useAppEvent('knowledge.changed', () => {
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

  const toggleDir = (path: string): void =>
    setToggled((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  // 默认态：库（`knowledge/<库名>`、`builtin/<库名>`，两段）折叠，翻转一次即取反
  const isDirOpen = (path: string): boolean => toggled.has(path)

  const tree = useMemo(
    () =>
      buildKnowledgeTree(
        (scanned?.entries ?? []).filter((e) => notProjectBundle(e.path)),
        scanned?.bundleNames,
        (scanned?.dirs ?? []).filter(notProjectBundle)
      ),
    [scanned]
  )

  /** 建库的输入行长在根上：组先展开 —— 输入框长在收着的地方没人看得见 */
  const startBaseDraft = (): void => {
    if (drill) {
      // 两层导航：输入行长在「知识库」那一页的最上面 —— 还在资料库顶层就先进那一页
      if (drill.scope !== 'knowledge') drill.onOpen('knowledge', t('sidebar.knowledgeGroup'))
      drafts.start('base', '')
      return
    }
    if (collapsed) {
      setCollapsed(false)
      void scan()
    }
    drafts.start('base', '')
  }

  const openGroupMenu = (e: React.MouseEvent): void => {
    const items: ContextMenuItem[] = [
      ...(adapter.createBase
        ? [{ id: 'new-base', label: t('knowledge.newBase') }, { type: 'separator' as const }]
        : []),
      { id: 'open-folder', label: t('knowledge.openFolder') },
      { type: 'separator' },
      { id: 'refresh', label: t('panel.filesRefresh') }
    ]
    void showContextMenu(e, items, (action) => {
      if (action === 'new-base') startBaseDraft()
      if (action === 'open-folder') void adapter.openFolder()
      if (action === 'refresh') void scan()
    })
  }

  if (drill) {
    const label = t('sidebar.knowledgeGroup')
    /** 一个目录里（连同更深的各层）有几个条目 */
    const entryCount = (dir: KnowledgeTreeDir): number =>
      dir.files.length + dir.dirs.reduce((n, child) => n + entryCount(child), 0)
    const nameOf = (dir: KnowledgeTreeDir): string => dir.title ?? dir.name
    if (drill.scope === null) {
      return (
        <SessionGroup
          label={label}
          variant="knowledge"
          onMenu={openGroupMenu}
          nav={{
            key: 'knowledge',
            count: tree.dirs.length,
            onOpen: () => drill.onOpen('knowledge', label)
          }}
        >
          {null}
        </SessionGroup>
      )
    }
    if (drill.scope === 'knowledge') {
      const rowOf = (dir: KnowledgeTreeDir): LibraryPageRow => ({
        key: dir.path,
        attrs: { 'data-knowledge-dir': dir.path },
        title: nameOf(dir),
        description: t('mobile.libraryEntries', { count: entryCount(dir) }),
        locked: dir.readonly,
        onOpen: () => drill.onOpen(`${LIBRARY_KNOWLEDGE_BASE_PREFIX}${dir.path}`, nameOf(dir))
      })
      const own = tree.dirs.filter((dir) => !dir.readonly)
      return (
        <LibraryPage
          pageKey="knowledge"
          drill={drill}
          header={drafts.draft?.kind === 'base' ? renderKnowledgeDraft(drafts, 0) : undefined}
          sections={[
            { key: 'mine', label: t('mobile.libraryMine'), rows: own.map(rowOf) },
            {
              key: 'builtin',
              label: t('mobile.libraryBuiltin'),
              rows: tree.dirs.filter((dir) => dir.readonly).map(rowOf)
            }
          ]}
          emptyHint={t('sidebar.knowledgeEmpty')}
          countText={[
            t('mobile.libraryCount', { count: tree.dirs.length, name: label }),
            own.length > 0 ? t('mobile.libraryOwn', { count: own.length }) : ''
          ]
            .filter(Boolean)
            .join(' · ')}
          onNew={adapter.createBase ? () => drafts.start('base', '') : undefined}
          newLabel={t('knowledge.newBase')}
          onMenu={openGroupMenu}
          menuLabel={t('sidebar.moreActions')}
        />
      )
    }
    if (!drill.scope.startsWith(LIBRARY_KNOWLEDGE_BASE_PREFIX)) return null
    // 某个库的那一页：它里面的文件夹与条目（文件夹照旧就地展开）；库不在了（外面删掉了）就是一句空态
    const basePath = drill.scope.slice(LIBRARY_KNOWLEDGE_BASE_PREFIX.length)
    const base = tree.dirs.find((dir) => dir.path === basePath)
    const writable = !!base && !base.readonly
    const openBaseMenu = (e: React.MouseEvent): void => {
      const canLibrarian = !!base && !base.readonly && !!adapter.openOrCreateLibrarian
      const createItems: ContextMenuItem[] = [
        ...(writable && adapter.createEntry
          ? [{ id: 'new-entry', label: t('knowledge.newEntry') }]
          : []),
        ...(writable && adapter.createFolder
          ? [{ id: 'new-folder', label: t('knowledge.newFolder') }]
          : [])
      ]
      const librarianItems: ContextMenuItem[] = canLibrarian
        ? [{ id: 'open-librarian', label: t('knowledge.librarianTitle') }]
        : []
      const items: ContextMenuItem[] = [
        ...librarianItems,
        ...(librarianItems.length > 0 && createItems.length > 0
          ? [{ type: 'separator' as const }]
          : []),
        ...createItems,
        ...(canLibrarian || createItems.length > 0 ? [{ type: 'separator' as const }] : []),
        { id: 'refresh', label: t('panel.filesRefresh') }
      ]
      void showContextMenu(e, items, (action) => {
        if (action === 'open-librarian') {
          void Promise.resolve(adapter.openOrCreateLibrarian?.(basePath)).catch((err) => {
            console.error('[knowledge] open librarian session failed:', err)
          })
          return
        }
        if (action === 'new-entry') drafts.start('entry', basePath)
        if (action === 'new-folder') drafts.start('folder', basePath)
        if (action === 'refresh') void scan()
      })
    }
    return (
      <LibraryPage
        pageKey={drill.scope}
        drill={drill}
        sections={[]}
        countText={t('mobile.libraryEntriesCount', { count: base ? entryCount(base) : 0 })}
        onNew={writable && adapter.createEntry ? () => drafts.start('entry', basePath) : undefined}
        newLabel={t('knowledge.newEntry')}
        onMenu={openBaseMenu}
        menuLabel={t('sidebar.moreActions')}
      >
        {scanned !== null && (
          <div
            data-library-knowledge-base={basePath}
            // 有内容时整棵树收进一张分组卡片（与别的分组页同一副样子）
            className={base && base.files.length + base.dirs.length > 0 ? 'sb-card' : undefined}
          >
            {base ? (
              <>
                {/* 往库的根上新建：输入行长在最上面（更深一层的由那一层的目录行自己画） */}
                {drafts.draft && drafts.draft.kind !== 'base' && drafts.draft.parent === basePath
                  ? renderKnowledgeDraft(drafts, 0)
                  : null}
                {(() => {
                  const pageLibrarian = librarianSummaries.find((l) => l.bundle === basePath)
                  return pageLibrarian && adapter.openLibrarian ? (
                    <LibrarianSessionRow
                      summary={pageLibrarian}
                      depth={0}
                      active={activeSessionId === pageLibrarian.sessionId}
                      onOpen={adapter.openLibrarian}
                    />
                  ) : null
                })()}
                <KnowledgeTreeView
                  adapter={adapter}
                  listing={scanned}
                  files={base.files}
                  dirs={base.dirs}
                  depth={0}
                  drafts={drafts}
                  isDirOpen={isDirOpen}
                  toggleDir={toggleDir}
                  activeNotePath={null}
                  dimInactive={false}
                />
                {base.files.length === 0 && base.dirs.length === 0 && !drafts.draft && (
                  <div data-library-empty="" className="sb-hint">
                    {t('sidebar.knowledgeEmpty')}
                  </div>
                )}
              </>
            ) : (
              <div data-library-empty="" className="sb-hint">
                {t('mobile.scopeGone')}
              </div>
            )}
          </div>
        )}
      </LibraryPage>
    )
  }

  return (
    <SessionGroup
      label={t('sidebar.knowledgeGroup')}
      variant="knowledge"
      collapsed={collapsed}
      onToggle={toggle}
      active={isActive}
      dim={dim && !isActive}
      onMenu={openGroupMenu}
    >
      {scanned !== null && (
        <>
          <KnowledgeTreeView
            adapter={adapter}
            listing={scanned}
            files={tree.files}
            dirs={tree.dirs}
            depth={0}
            drafts={drafts}
            isDirOpen={isDirOpen}
            toggleDir={toggleDir}
            activeNotePath={activeNotePath}
            dimInactive={dim && isActive}
            librarians={librarianSummaries}
          />
          {drafts.draft?.kind === 'base' && renderKnowledgeDraft(drafts, 0)}
          {tree.files.length === 0 && tree.dirs.length === 0 && !drafts.draft && (
            <div className="sb-hint">{t('sidebar.knowledgeEmpty')}</div>
          )}
        </>
      )}
    </SessionGroup>
  )
}
