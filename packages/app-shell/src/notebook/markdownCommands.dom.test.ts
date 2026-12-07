// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { markdownKeymap, runMarkdownCommand } from './markdownCommands'

const views: EditorView[] = []
const hosts: HTMLElement[] = []

function createView(
  doc: string,
  selection?: number | { anchor: number; head: number }
): EditorView {
  const host = document.createElement('div')
  document.body.appendChild(host)
  hosts.push(host)

  const sel =
    selection === undefined
      ? EditorSelection.range(0, doc.length)
      : typeof selection === 'number'
        ? EditorSelection.cursor(selection)
        : EditorSelection.range(selection.anchor, selection.head)

  const state = EditorState.create({
    doc,
    selection: sel,
    extensions: [markdownKeymap]
  })
  const view = new EditorView({ state, parent: host })
  views.push(view)
  return view
}

function pressModShiftDigit(view: EditorView, digit: '7' | '8' | '9'): void {
  const isMac = /Mac/.test(navigator.platform)
  const keyCode = digit.charCodeAt(0)
  const event = new KeyboardEvent('keydown', {
    key: digit,
    code: `Digit${digit}`,
    keyCode,
    shiftKey: true,
    metaKey: isMac,
    ctrlKey: !isMac,
    bubbles: true,
    cancelable: true
  })
  view.contentDOM.dispatchEvent(event)
}

afterEach(() => {
  for (const v of views.splice(0)) v.destroy()
  for (const h of hosts.splice(0)) h.remove()
})

describe('G. markdownCommands 列表切换与快捷键', () => {
  it('M-01: para.ul / para.ol / para.task 将单行及多行普通文本转为对应列表', () => {
    // 单行
    {
      const v1 = createView('hello', 0)
      runMarkdownCommand(v1, 'para.ul')
      expect(v1.state.doc.toString()).toBe('- hello')

      const v2 = createView('hello', 0)
      runMarkdownCommand(v2, 'para.ol')
      expect(v2.state.doc.toString()).toBe('1. hello')

      const v3 = createView('hello', 0)
      runMarkdownCommand(v3, 'para.task')
      expect(v3.state.doc.toString()).toBe('- [ ] hello')
    }

    // 多行
    {
      const v1 = createView('one\ntwo')
      runMarkdownCommand(v1, 'para.ul')
      expect(v1.state.doc.toString()).toBe('- one\n- two')

      const v2 = createView('one\ntwo')
      runMarkdownCommand(v2, 'para.ol')
      expect(v2.state.doc.toString()).toBe('1. one\n2. two')

      const v3 = createView('one\ntwo')
      runMarkdownCommand(v3, 'para.task')
      expect(v3.state.doc.toString()).toBe('- [ ] one\n- [ ] two')
    }
  })

  it('M-02: 选区非空行均已是目标类型时再次触发 toggle 取消（含 - [x] / 1) / * / 无尾随空格空任务 D-03）', () => {
    {
      const v = createView('- [ ] a\n- [x] b\n- [ ]')
      runMarkdownCommand(v, 'para.task')
      expect(v.state.doc.toString()).toBe('a\nb\n')
    }
    // 单行无尾随空格空任务（D-03）
    {
      const v = createView('- [ ]', 0)
      runMarkdownCommand(v, 'para.task')
      expect(v.state.doc.toString()).toBe('')
    }
    {
      const v = createView('1) first\n2. second')
      runMarkdownCommand(v, 'para.ol')
      expect(v.state.doc.toString()).toBe('first\nsecond')
    }
    {
      const v = createView('* alpha\n+ beta\n- gamma')
      runMarkdownCommand(v, 'para.ul')
      expect(v.state.doc.toString()).toBe('alpha\nbeta\ngamma')
    }
  })

  it('M-03: 混合选区统一转为目标类型而不误触发取消', () => {
    // 普通行 + 已是目标类型行
    {
      const v = createView('- alpha\nbeta')
      runMarkdownCommand(v, 'para.ul')
      expect(v.state.doc.toString()).toBe('- alpha\n- beta')
    }
    // ul + ol + task 混排 -> 统一转为 task
    {
      const v = createView('- one\n1. two\n- [x] three')
      runMarkdownCommand(v, 'para.task')
      expect(v.state.doc.toString()).toBe('- [ ] one\n- [ ] two\n- [ ] three')
    }
    // ul + ol + task 混排 -> 统一转为 ol
    {
      const v = createView('- one\n1) two\n- [ ] three')
      runMarkdownCommand(v, 'para.ol')
      expect(v.state.doc.toString()).toBe('1. one\n2. two\n3. three')
    }
  })

  it('M-04: 切换列表类型与 toggle 取消保留行首缩进（空格与 tab），para.body / para.h1 正确剥离 1) 前缀 (D-06)', () => {
    // 空格与 tab 嵌套缩进：ul -> ol -> task -> toggle 取消
    {
      const v = createView('- a\n  - b\n\t- c')
      runMarkdownCommand(v, 'para.ol')
      expect(v.state.doc.toString()).toBe('1. a\n  1. b\n\t1. c')

      runMarkdownCommand(v, 'para.task')
      expect(v.state.doc.toString()).toBe('- [ ] a\n  - [ ] b\n\t- [ ] c')

      runMarkdownCommand(v, 'para.task')
      expect(v.state.doc.toString()).toBe('a\n  b\n\tc')
    }

    // Regression D-06: para.body 和 para.h1 剥离 `1) ` 格式有序列表前缀
    {
      const v1 = createView('1) item one\n2) item two')
      runMarkdownCommand(v1, 'para.body')
      expect(v1.state.doc.toString()).toBe('item one\nitem two')

      const v2 = createView('1) heading text', 0)
      runMarkdownCommand(v2, 'para.h1')
      expect(v2.state.doc.toString()).toBe('# heading text')
    }
  })

  it('M-05: 转有序列表按缩进层级分别从 1 编号，跨父项与跨空行均重置为 1 (D-01)', () => {
    // 跨父项重置子级编号
    {
      const v = createView('a\n  b\n  c\nd\n  e')
      runMarkdownCommand(v, 'para.ol')
      expect(v.state.doc.toString()).toBe('1. a\n  1. b\n  2. c\n2. d\n  1. e')
    }
    // 跨空行重置编号
    {
      const v = createView('a\nb\n\nc\nd')
      runMarkdownCommand(v, 'para.ol')
      expect(v.state.doc.toString()).toBe('1. a\n2. b\n\n1. c\n2. d')
    }
  })

  it('M-06: 多行选区跳过纯空行；单行纯空行插入对应空列表前缀', () => {
    // 多行含纯空行
    {
      const v = createView('first\n\nsecond')
      runMarkdownCommand(v, 'para.ul')
      expect(v.state.doc.toString()).toBe('- first\n\n- second')
    }
    // 单行纯空行
    {
      const v1 = createView('', 0)
      runMarkdownCommand(v1, 'para.ul')
      expect(v1.state.doc.toString()).toBe('- ')

      const v2 = createView('', 0)
      runMarkdownCommand(v2, 'para.ol')
      expect(v2.state.doc.toString()).toBe('1. ')

      const v3 = createView('', 0)
      runMarkdownCommand(v3, 'para.task')
      expect(v3.state.doc.toString()).toBe('- [ ] ')
    }
  })

  it('M-07: markdownKeymap 绑定 Mod-Shift-7/8/9 分别触发 para.ol / para.ul / para.task', () => {
    {
      const v = createView('item', 0)
      pressModShiftDigit(v, '7')
      expect(v.state.doc.toString()).toBe('1. item')
    }
    {
      const v = createView('item', 0)
      pressModShiftDigit(v, '8')
      expect(v.state.doc.toString()).toBe('- item')
    }
    {
      const v = createView('item', 0)
      pressModShiftDigit(v, '9')
      expect(v.state.doc.toString()).toBe('- [ ] item')
    }
  })
})
