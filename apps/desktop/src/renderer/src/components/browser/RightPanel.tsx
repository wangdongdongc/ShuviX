/**
 * RightPanel — 右侧面板容器（app 级工具栏：小组件；终端在底部栏 BottomPanel；
 * 会话绑定的 Files / Sub-agent 在聊天区内的会话面板 SessionPanel；智能体监视在设置 → 监视器；
 * 浏览器是独立窗口 BrowserWindowShell；文件预览是独立窗口，见 previewWindowService）
 *
 * 收件箱与日历已迁至左侧栏（SidebarViewSwitch），智能体监视已迁至设置 → 监视器，
 * 文件时间线已并入左侧栏「资料库 → 文件」，这里只剩小组件
 */

import { useEffect } from 'react'
import { Wrench } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useBrowserStore, type PanelTab } from '../../stores/browserStore'
import { PanelTabBar, type PanelTabItem } from '@shuvix/app-shell'
import { WidgetPanel } from './WidgetPanel'
import { useWidgetStore } from '../../stores/widgetStore'

interface TabDef {
  key: PanelTab
  labelKey: string
  Icon: typeof Wrench
}

const tabs: TabDef[] = [{ key: 'widget', labelKey: 'panel.widget', Icon: Wrench }]

export function RightPanel(): React.JSX.Element {
  const { t } = useTranslation()
  const activeTab = useBrowserStore((s) => s.activeTab)
  const setActiveTab = useBrowserStore((s) => s.setActiveTab)
  const width = useBrowserStore((s) => s.width)
  const widgetCount = useWidgetStore((s) => s.widgets.length)
  // activeTab 兜底：共享 store 默认 'files'、持久化里留着已移除的
  // 'library' / 'preview' / 'inbox' / 'calendar' / 'agents' → 落到小组件
  useEffect(() => {
    if (!tabs.some((td) => td.key === activeTab)) setActiveTab('widget')
  }, [activeTab, setActiveTab])

  // tab 模型交共享 PanelTabBar 渲染（统一外观 + 窗口拖拽区 + 专注淡化）；徽标取小组件数
  const tabItems: PanelTabItem[] = tabs.map(({ key, labelKey, Icon }) => ({
    key,
    label: t(labelKey),
    Icon,
    badge: key === 'widget' ? widgetCount : undefined
  }))

  return (
    <div className="flex flex-col h-full overflow-hidden" style={{ width, minWidth: 200 }}>
      {/* 顶部标签栏（共享 PanelTabBar；Electron 窗口拖拽 + bg-bg-primary 背景） */}
      <PanelTabBar
        tabs={tabItems}
        activeKey={activeTab}
        onSelect={(key) => setActiveTab(key as PanelTab)}
        windowDrag
        className="bg-bg-primary"
      />

      {/* 内容区 */}
      <div className="flex-1 min-h-0 relative">
        <div
          data-right-panel-pane="widget"
          className="absolute inset-0"
          style={
            activeTab === 'widget' ? undefined : { visibility: 'hidden', pointerEvents: 'none' }
          }
        >
          <WidgetPanel />
        </div>
      </div>
    </div>
  )
}
