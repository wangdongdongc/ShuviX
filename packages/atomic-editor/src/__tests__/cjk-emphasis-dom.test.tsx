import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';
import { wikiLinks } from '../wiki-links';

const TYPICAL_SAMPLE =
  '在**完全禁止 `unshare` 等四个系统调用、无 `NET_ADMIN`、非 root（UID `10235`）**的 Pool 2 容器中';

type Mounted = { host: HTMLElement; root: Root; view: EditorView };
const mounts: Mounted[] = [];

function mountEditor(
  markdownSource: string,
  options: { readOnly?: boolean; extensions?: readonly Extension[] } = {},
): Mounted {
  const host = document.createElement('div');
  host.style.width = '800px';
  host.style.height = '600px';
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      <AtomicCodeMirrorEditor
        markdownSource={markdownSource}
        readOnly={options.readOnly}
        extensions={options.extensions}
      />,
    );
  });
  const view = EditorView.findFromDOM(host.querySelector('.cm-editor') as HTMLElement)!;
  const mounted = { host, root, view };
  mounts.push(mounted);
  return mounted;
}

function getLines(host: HTMLElement): HTMLElement[] {
  return Array.from(host.querySelectorAll<HTMLElement>('.cm-line'));
}

afterEach(() => {
  for (const m of mounts.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
});

describe('D-01 未聚焦默认预览（隐藏标记 + 样式应用）', () => {
  it('未聚焦时正确渲染 CJK 粗体（含行内代码）、斜体与删除线，且不外露原始定界符', () => {
    const doc = [
      TYPICAL_SAMPLE,
      '这是**「测试」**文本',
      '这是*（斜体）*文本',
      '这是~~（旧版）~~后文',
    ].join('\n');

    const { host } = mountEditor(doc);
    const lines = getLines(host);
    expect(lines).toHaveLength(4);

    // 第 1 行：典型触发样例（含 3 个行内代码，且均处于 .cm-atomic-strong 跨度内）
    const strong0 = lines[0].querySelector('.cm-atomic-strong');
    expect(strong0).not.toBeNull();
    const codes0 = Array.from(
      lines[0].querySelectorAll(
        '.cm-atomic-strong.cm-atomic-inline-code, .cm-atomic-strong .cm-atomic-inline-code',
      ),
    ).map((el) => el.textContent);
    expect(codes0).toEqual(['unshare', 'NET_ADMIN', '10235']);
    expect(lines[0].textContent).toBe(
      '在完全禁止 unshare 等四个系统调用、无 NET_ADMIN、非 root（UID 10235）的 Pool 2 容器中',
    );
    expect(lines[0].textContent).not.toContain('**');

    // 第 2 行：开侧直角引号粗体
    const strong1 = lines[1].querySelector('.cm-atomic-strong');
    expect(strong1).not.toBeNull();
    expect(strong1?.textContent).toBe('「测试」');
    expect(lines[1].textContent).toBe('这是「测试」文本');

    // 第 3 行：斜体
    const em2 = lines[2].querySelector('.cm-atomic-em');
    expect(em2).not.toBeNull();
    expect(em2?.textContent).toBe('（斜体）');
    expect(lines[2].textContent).toBe('这是（斜体）文本');

    // 第 4 行：删除线
    const strike3 = lines[3].querySelector('.cm-atomic-strike');
    expect(strike3).not.toBeNull();
    expect(strike3?.textContent).toBe('（旧版）');
    expect(lines[3].textContent).toBe('这是（旧版）后文');
  });
});

describe('D-02 局部显露与移开重新隐藏（光标触及跨度）', () => {
  it('光标触及哪段 CJK 格式化跨度仅显露该段定界符，移开后全部重新隐藏', () => {
    const doc = '先**（甲）**再**（乙）**后~~（丙）~~完\n空白行';
    const { host, view } = mountEditor(doc);

    // 1. 光标移入第一段 **（甲）** 内部 → 仅第一段显露 **
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: doc.indexOf('甲') } });
    });
    expect(getLines(host)[0].textContent).toBe('先**（甲）**再（乙）后（丙）完');

    // 2. 光标移入删除线 ~~（丙）~~ 内部 → 仅删除线显露 ~~
    act(() => {
      view.dispatch({ selection: { anchor: doc.indexOf('丙') } });
    });
    expect(getLines(host)[0].textContent).toBe('先（甲）再（乙）后~~（丙）~~完');

    // 3. 光标移到第二行空白行 → 第一行所有标记重新隐藏
    act(() => {
      view.dispatch({ selection: { anchor: doc.indexOf('空白行') } });
    });
    expect(getLines(host)[0].textContent).toBe('先（甲）再（乙）后（丙）完');
  });
});

describe('D-03 只读预览模式 readOnly={true}', () => {
  it('只读模式下渲染格式化样式且无原始标记外露', () => {
    const doc = ['在**测试（注）**后文', '在~~旧版（已废弃）~~后文'].join('\n');
    const { host } = mountEditor(doc, { readOnly: true });
    const lines = getLines(host);

    expect(lines[0].querySelector('.cm-atomic-strong')?.textContent).toBe('测试（注）');
    expect(lines[0].textContent).toBe('在测试（注）后文');
    expect(lines[0].textContent).not.toContain('**');

    expect(lines[1].querySelector('.cm-atomic-strike')?.textContent).toBe('旧版（已废弃）');
    expect(lines[1].textContent).toBe('在旧版（已废弃）后文');
    expect(lines[1].textContent).not.toContain('~~');
  });
});

describe('D-04 表格单元格 DOM 渲染与正文一致', () => {
  it('表头与数据单元格正确生成格式化节点、隐藏标记在 .cm-atomic-mark、反例保持纯文本且 dataset.raw 准确', () => {
    const tableDoc = [
      '| 这是**「测试」**文本 | 这是*（注）*文本 |',
      '| --- | --- |',
      `| ${TYPICAL_SAMPLE} | 这是~~（旧版）~~后文 |`,
      '| foo**(bar)**baz | 普通文本 |',
    ].join('\n');

    const { host } = mountEditor(tableDoc);
    const sources = Array.from(
      host.querySelectorAll<HTMLElement>('.cm-atomic-table-cell-source'),
    );
    expect(sources).toHaveLength(6);

    // 表头 0：这是**「测试」**文本
    expect(sources[0].parentElement?.dataset.raw).toBe('这是**「测试」**文本');
    expect(sources[0].querySelector('.cm-atomic-strong')?.textContent).toBe('「测试」');
    expect(
      Array.from(sources[0].querySelectorAll('.cm-atomic-mark')).map((el) => el.textContent),
    ).toEqual(['**', '**']);

    // 表头 1：这是*（注）*文本
    expect(sources[1].parentElement?.dataset.raw).toBe('这是*（注）*文本');
    expect(sources[1].querySelector('.cm-atomic-em')?.textContent).toBe('（注）');
    expect(
      Array.from(sources[1].querySelectorAll('.cm-atomic-mark')).map((el) => el.textContent),
    ).toEqual(['*', '*']);

    // 数据 0：典型触发样例（含行内代码）
    expect(sources[2].parentElement?.dataset.raw).toBe(TYPICAL_SAMPLE);
    const strongCell = sources[2].querySelector('.cm-atomic-strong');
    expect(strongCell).not.toBeNull();
    expect(
      Array.from(strongCell!.querySelectorAll('.cm-atomic-inline-code')).map(
        (el) => el.textContent,
      ),
    ).toEqual(['unshare', 'NET_ADMIN', '10235']);
    const marks2 = Array.from(sources[2].querySelectorAll('.cm-atomic-mark')).map(
      (el) => el.textContent,
    );
    expect(marks2.filter((m) => m === '**')).toHaveLength(2);
    expect(marks2.filter((m) => m === '`')).toHaveLength(6);

    // 数据 1：这是~~（旧版）~~后文
    expect(sources[3].parentElement?.dataset.raw).toBe('这是~~（旧版）~~后文');
    expect(sources[3].querySelector('.cm-atomic-strike')?.textContent).toBe('（旧版）');
    expect(
      Array.from(sources[3].querySelectorAll('.cm-atomic-mark')).map((el) => el.textContent),
    ).toEqual(['~~', '~~']);

    // 数据 2：反例 foo**(bar)**baz 保持纯文本
    expect(sources[4].parentElement?.dataset.raw).toBe('foo**(bar)**baz');
    expect(sources[4].querySelector('.cm-atomic-strong')).toBeNull();
    expect(sources[4].querySelector('.cm-atomic-em')).toBeNull();
    expect(sources[4].querySelector('.cm-atomic-mark')).toBeNull();
    expect(sources[4].textContent).toBe('foo**(bar)**baz');
  });
});

describe('D-05 与编辑器既有扩展 DOM 共存', () => {
  it('列表、TeX 公式与 wiki-links 扩展与 CJK 强调/删除线共存且互不破坏', () => {
    const doc = [
      '- 在**无序（注）**后文',
      '1. 在~~有序（旧）~~后文',
      '- [x] 在**完成（v1）**后归档',
      '在**公式（$x^2$）**后文',
      '$a * b$',
      '在**[[页面]]（注）**后文',
    ].join('\n');

    const { host } = mountEditor(doc, {
      extensions: [
        wikiLinks({
          resolve: async (target) => ({ target, label: target, status: 'resolved' }),
        }),
      ],
    });

    const lines = getLines(host);
    expect(lines).toHaveLength(6);

    // (1) 无序列表圆点 + CJK 加粗
    expect(lines[0].querySelector('.cm-atomic-bullet')).not.toBeNull();
    expect(lines[0].querySelector('.cm-atomic-strong')?.textContent).toBe('无序（注）');
    expect(lines[0].textContent).not.toContain('**');

    // (1) 有序列表 + CJK 删除线
    expect(lines[1].querySelector('.cm-atomic-strike')?.textContent).toBe('有序（旧）');
    expect(lines[1].textContent).not.toContain('~~');

    // (1) 任务列表复选框 + CJK 加粗
    const checkbox = lines[2].querySelector<HTMLInputElement>('input.cm-atomic-task-checkbox');
    expect(checkbox).not.toBeNull();
    expect(checkbox?.checked).toBe(true);
    expect(lines[2].querySelector('.cm-atomic-strong')?.textContent).toBe('完成（v1）');
    expect(lines[2].textContent).not.toContain('**');

    // (2) CJK 加粗包裹公式 + 独立公式
    expect(lines[3].querySelector('.cm-atomic-strong')).not.toBeNull();
    expect(lines[3].querySelector('.cm-atomic-math-inline')).not.toBeNull();
    expect(lines[3].textContent).not.toContain('**');

    expect(lines[4].querySelector('.cm-atomic-math-inline')).not.toBeNull();
    expect(lines[4].querySelector('.cm-atomic-em')).toBeNull();
    expect(lines[4].querySelector('.cm-atomic-strong')).toBeNull();

    // (3) wiki-link 嵌套在 CJK 加粗中
    expect(lines[5].querySelector('.cm-atomic-strong')).not.toBeNull();
    const wikiLink = lines[5].querySelector<HTMLElement>('.cm-atomic-wiki-link');
    expect(wikiLink).not.toBeNull();
    expect(wikiLink?.dataset.wikiLinkTarget).toBe('页面');
    expect(lines[5].textContent).not.toContain('**');
  });
});
