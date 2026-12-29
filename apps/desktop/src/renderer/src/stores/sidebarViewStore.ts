import { create } from 'zustand'
import { toSidebarView, type SidebarView } from '@shuvix/app-shell'

/**
 * 侧栏此刻是哪种视图（会话 / 收件箱 / 日历 / 资料库）—— 桌面侧栏顶上的切换与手机会话页标题旁的切换共用。
 * 记在这台设备上（localStorage）：下次打开还是上次看的那一种；读不出、认不得的值回到会话视图。
 */
const STORAGE_KEY = 'shuvix.sidebarView'
const LIBRARY_TAB_STORAGE_KEY = 'shuvix.libraryTab'

/** 桌面侧栏「资料库」视图内的二级子标签：配置（注册表五组）、环境（运行环境与自定义技能）、文件（文件时间线）或小组件 */
export type SidebarLibraryTab = 'config' | 'environments' | 'files' | 'widgets'

function toLibraryTab(value: unknown): SidebarLibraryTab {
  return value === 'environments' || value === 'files' || value === 'widgets' ? value : 'config'
}

function readStored(): SidebarView {
  try {
    return toSidebarView(window.localStorage.getItem(STORAGE_KEY))
  } catch {
    return 'sessions'
  }
}

function readStoredLibraryTab(): SidebarLibraryTab {
  try {
    return toLibraryTab(window.localStorage.getItem(LIBRARY_TAB_STORAGE_KEY))
  } catch {
    return 'config'
  }
}

interface SidebarViewState {
  view: SidebarView
  setView: (view: SidebarView) => void
  libraryTab: SidebarLibraryTab
  setLibraryTab: (tab: SidebarLibraryTab) => void
}

export const useSidebarViewStore = create<SidebarViewState>((set) => ({
  view: readStored(),
  setView: (view) => {
    set({ view })
    try {
      window.localStorage.setItem(STORAGE_KEY, view)
    } catch {
      // 存不了（隐私窗口之类）：这次照样切，只是下次不记得
    }
  },
  libraryTab: readStoredLibraryTab(),
  setLibraryTab: (libraryTab) => {
    set({ libraryTab })
    try {
      window.localStorage.setItem(LIBRARY_TAB_STORAGE_KEY, libraryTab)
    } catch {
      // 存不了（隐私窗口之类）：这次照样切，只是下次不记得
    }
  }
}))
