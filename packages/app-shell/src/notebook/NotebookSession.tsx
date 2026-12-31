import { useCallback, useRef } from 'react'
import {
  FollowUpQueue,
  InputArea,
  PendingInputsDrawer,
  TaskListPanel,
  ThreadDrawer,
  useChatActions,
  useChatStore,
  selectPendingInputs
} from '@shuvix/chat-ui'
import {
  KNOWLEDGE_BUILTIN_PROJECT_ID,
  KNOWLEDGE_MARKER_TYPE,
  isKnowledgeProjectId
} from '@shuvix/chat-protocol/knowledge'
import {
  isReadOnlyRegistryNoteProjectId,
  isRegistryNoteProjectId
} from '@shuvix/chat-protocol/registryNotes'
import { isReadOnlySkillProjectId, isSkillProjectId } from '@shuvix/chat-protocol/skillNotes'
import { NotebookView, type NotebookViewProps } from './NotebookView'
import { useFocusDim } from '../sidebar/useFocusDim'

export type NotebookSessionProps = NotebookViewProps

/**
 * 笔记本会话中间区：live preview（NotebookView）为主界面 + 悬浮在底部的输入框卡片。
 *
 * 发送与普通会话同走 `agent.prompt` 主管线（根 Agent = notebook 基座档案）；对话不占满屏 ——
 * 经 InputArea 的 thread 插槽渲染成卡片顶部限高可折叠的对话抽屉（ThreadDrawer），
 * 待处理审批/询问经 accessory 插槽渲染在抽屉与输入区之间，且同样套可折叠外壳
 * （PendingInputsDrawer —— 两块限高区可分别折叠，不吃满屏）。
 * 顶栏复用对话框 ChatHeader（由宿主在本组件之上渲染）。
 */
export function NotebookSession({
  path,
  sessionId,
  caps,
  editorHandleRef,
  extraExtensions,
  onExternalChange
}: NotebookSessionProps): React.JSX.Element {
  // 专注模式：淡化输入区，hover / 聚焦时点亮；有待处理输入时不淡化（同 Conversation ——
  // Agent 正等用户回答，鼠标没悬浮也必须一眼看见）
  const { dim: focusDim } = useFocusDim()
  const hasPendingInputs = useChatStore((s) => selectPendingInputs(s).length > 0)
  const dim = focusDim && !hasPendingInputs
  // 知识库笔记本：没有 `shuvix:` 自述行的条目也按 OKF 渲染属性卡 —— OKF 按位置认条目，
  // 规范里没有标识字段；从别处拷进用户库的 bundle 通常不带我们的自述行
  const projectId = useChatStore((s) => s.sessions.find((x) => x.id === sessionId)?.projectId)
  const inKnowledgeBase = isKnowledgeProjectId(projectId)
  // 随应用发布的两类笔记（内置知识库的说明书、内置 agent 档案的 md）：只读 —— 编辑器只渲染，
  // 也不给输入框（notebook agent 能 edit 文件）。改它没有意义：下次更新整目录被替换
  const readOnly =
    projectId === KNOWLEDGE_BUILTIN_PROJECT_ID ||
    isReadOnlyRegistryNoteProjectId(projectId) ||
    isReadOnlySkillProjectId(projectId)
  // 能不能往笔记里粘贴、拖入文件（进文件库，docs/file-library-design.md §5）：bot、agent、策略、hook 的 md 是
  // 注册表文件，技能的 SKILL.md 会被其他 agent 工具读（库链接对它们无效），都不放
  // （SKILL.md 也按文件名认：项目里、Markdown 窗口里打开的技能文件不在技能载体下）
  const attachable =
    !readOnly &&
    !isRegistryNoteProjectId(projectId) &&
    !isSkillProjectId(projectId) &&
    !/(^|[\\/])SKILL\.md$/i.test(path)
  const { handleInputResponse } = useChatActions(sessionId)
  // 悬浮输入卡片实高 → 根容器 CSS 变量：编辑器滚动区据此给文末让位（.cm-scroller 的
  // padding-bottom，见 atomic-panel.css）。直接写 DOM 变量而非 state —— 高度随抽屉
  // 展开/输入增长高频变化，不触发子树重渲染（与 Conversation 同一优化）
  const rootRef = useRef<HTMLDivElement>(null)
  const handleInputHeightChange = useCallback((h: number) => {
    rootRef.current?.style.setProperty('--chat-input-h', `${h}px`)
  }, [])
  return (
    <div ref={rootRef} className="relative flex-1 min-h-0 flex flex-col">
      <NotebookView
        path={path}
        sessionId={sessionId}
        caps={caps}
        editorHandleRef={editorHandleRef}
        extraExtensions={extraExtensions}
        onExternalChange={onExternalChange}
        // 技能的 SKILL.md 是 Claude Code 的通用格式，没有 `shuvix:` 自述行 —— 不兜底就是裸 YAML
        frontmatterFallbackType={
          inKnowledgeBase
            ? KNOWLEDGE_MARKER_TYPE
            : isSkillProjectId(projectId)
              ? 'skill'
              : undefined
        }
        readOnly={readOnly}
        attachable={attachable}
      />
      {/* 悬浮输入框：绝对贴底、背景透明不挡正文；对话抽屉与审批卡并入同一张卡片。
          relative z-20：输入卡片要盖住编辑器的浮动件（NotebookMinimap 是 z-10；
          零高度定位壳不改变 absolute 贴底的视觉落点）。只读笔记本没有它。 */}
      {!readOnly && (
        <div
          className={`relative z-20 transition-opacity duration-200 ${
            dim ? 'opacity-30 hover:opacity-100 focus-within:opacity-100' : ''
          }`}
        >
          <InputArea
            thread={
              <>
                <ThreadDrawer sessionId={sessionId} />
                {/* 任务列表跟着对话待在卡片里：在对话抽屉之下、询问之上 */}
                <TaskListPanel placement="composer" />
                <FollowUpQueue inComposer />
              </>
            }
            accessory={<PendingInputsDrawer onResponse={handleInputResponse} />}
            onHeightChange={handleInputHeightChange}
          />
        </div>
      )}
    </div>
  )
}
