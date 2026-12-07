import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { AtomicCodeMirrorEditor } from '../AtomicCodeMirrorEditor';
import { listEditing } from '../list-editing';

const roots: Root[] = [];
const views: EditorView[] = [];
const hosts: HTMLElement[] = [];

function mountEditor(
  src: string,
  anchor?: number,
): { host: HTMLElement; view: EditorView } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(<AtomicCodeMirrorEditor markdownSource={src} />);
  });
  const view = EditorView.findFromDOM(host.querySelector('.cm-editor') as HTMLElement)!;
  act(() => {
    view.focus();
    if (anchor !== undefined) {
      view.dispatch({ selection: { anchor } });
    }
  });
  return { host, view };
}

function createMinimalListEditingView(doc: string, anchor: number): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(anchor),
    extensions: [markdown({ extensions: [GFM] }), listEditing()],
  });
  const view = new EditorView({ state, parent: host });
  ensureSyntaxTree(view.state, view.state.doc.length, 500);
  views.push(view);
  return view;
}

function pressKey(
  view: EditorView,
  key: string,
  opts: { shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    shiftKey: opts.shiftKey ?? false,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    view.contentDOM.dispatchEvent(event);
  });
  return event;
}

function getLineStyle(host: HTMLElement, index = 0): CSSStyleDeclaration {
  const lines = host.querySelectorAll('.cm-line');
  return (lines[index] as HTMLElement).style;
}

function getLineText(host: HTMLElement, index = 0): string {
  const lines = host.querySelectorAll('.cm-line');
  return (lines[index] as HTMLElement).textContent ?? '';
}

afterEach(() => {
  for (const r of roots.splice(0)) {
    act(() => r.unmount());
  }
  for (const v of views.splice(0)) v.destroy();
  for (const h of hosts.splice(0)) h.remove();
  vi.restoreAllMocks();
});

// ============================================================================
// E. Smart Home & ordered marker trailing space preservation (H-01 ~ H-05)
// ============================================================================

describe('E. Smart Home & ordered list space preservation', () => {
  it('H-01: first Home lands at content start without revealing source marker; second Home lands at line start and reveals marker', () => {
    // Bullet list
    {
      const doc = '- hello world';
      const { host, view } = mountEditor(doc, doc.length);
      expect(getLineText(host, 0)).toBe('•hello world');

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(2); // after `- `
      expect(getLineText(host, 0)).toBe('•hello world'); // still rendered, no source reveal

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(0);
      expect(getLineText(host, 0)).toBe('- hello world'); // raw source revealed
    }

    // Ordered list
    {
      const doc = '1. hello world';
      const { host, view } = mountEditor(doc, doc.length);
      expect(getLineStyle(host, 0).textIndent).toBe('-1.35em');

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(3); // after `1. `
      expect(getLineStyle(host, 0).textIndent).toBe('-1.35em'); // not revealed

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(0);
      expect(getLineStyle(host, 0).textIndent).toBe(''); // revealed
    }

    // Task list
    {
      const doc = '- [ ] todo item';
      const { host, view } = mountEditor(doc, doc.length);
      expect(getLineText(host, 0)).toBe(' todo item');

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(6); // after `- [ ] `
      expect(getLineText(host, 0)).toBe(' todo item'); // checkbox still rendered

      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe(0);
      expect(getLineText(host, 0)).toBe('- [ ] todo item'); // raw source revealed
    }
  });

  it('H-02: Shift-Home extends selection to content start first, then to physical line start with anchor unchanged', () => {
    const doc = '- [ ] hello world';
    const startAnchor = doc.indexOf('world'); // 12
    const view = createMinimalListEditingView(doc, startAnchor);

    pressKey(view, 'Home', { shiftKey: true });
    expect(view.state.selection.main.anchor).toBe(startAnchor);
    expect(view.state.selection.main.head).toBe(6);

    pressKey(view, 'Home', { shiftKey: true });
    expect(view.state.selection.main.anchor).toBe(startAnchor);
    expect(view.state.selection.main.head).toBe(0);
  });

  it('H-03: Home inside marker jumps to line start; at line start, plain paragraph, or code block does not intercept', () => {
    // Inside marker -> jumps straight to line.from (0)
    {
      const view = createMinimalListEditingView('- [ ] todo', 3);
      const ev = pressKey(view, 'Home');
      expect(ev.defaultPrevented).toBe(true);
      expect(view.state.selection.main.head).toBe(0);
    }

    // Already at line start (0) -> returns false (does not intercept)
    {
      const view = createMinimalListEditingView('- item', 0);
      const ev = pressKey(view, 'Home');
      expect(ev.defaultPrevented).toBe(false);
      expect(view.state.selection.main.head).toBe(0);
    }

    // Plain paragraph -> returns false
    {
      const view = createMinimalListEditingView('plain paragraph', 8);
      const ev = pressKey(view, 'Home');
      expect(ev.defaultPrevented).toBe(false);
    }

    // Inside fenced code block -> returns false
    {
      const doc = '```\n- in code\n```';
      const view = createMinimalListEditingView(doc, doc.indexOf('code') + 2);
      const ev = pressKey(view, 'Home');
      expect(ev.defaultPrevented).toBe(false);
    }
  });

  it('H-04: wrapped second visual line does not intercept Home when moveToLineBoundary returns > line.from', () => {
    const doc = '- a very long wrapped list item text';
    const view = createMinimalListEditingView(doc, doc.length);
    vi.spyOn(view, 'moveToLineBoundary').mockReturnValueOnce(EditorSelection.cursor(15));

    const ev = pressKey(view, 'Home');
    expect(ev.defaultPrevented).toBe(false);
    expect(view.state.selection.main.head).toBe(doc.length);
  });

  it('H-05: ordered list keeps trailing space as a real character and applies .cm-atomic-ordered-marker only to the marker', () => {
    for (const [doc, expectedMarker] of [
      ['1. foo', '1.'],
      ['10. bar', '10.'],
    ] as const) {
      const { host } = mountEditor(doc, doc.length);
      expect(getLineText(host, 0)).toBe(doc);
      const markers = host.querySelectorAll('.cm-atomic-ordered-marker');
      expect(markers.length).toBe(1);
      expect(markers[0].textContent).toBe(expectedMarker);
    }
  });
});

// ============================================================================
// F. Hanging indent & full editor smoke test (I-01 ~ I-05)
// ============================================================================

describe('F. Hanging indent & full AtomicCodeMirrorEditor integration', () => {
  it('I-01: non-reveal state applies padding-left = (markerCol + hangEm)em and negative text-indent', () => {
    const cases: Array<{ doc: string; paddingLeft: string; textIndent: string }> = [
      { doc: '- bullet', paddingLeft: '1.8em', textIndent: '-1em' },
      { doc: '- [ ] task', paddingLeft: '2.2em', textIndent: '-1.4em' },
      { doc: '1. single', paddingLeft: '2.15em', textIndent: '-1.35em' },
      { doc: '10. double', paddingLeft: '2.75em', textIndent: '-1.95em' },
    ];

    for (const c of cases) {
      const { host } = mountEditor(c.doc, c.doc.length);
      const style = getLineStyle(host, 0);
      expect(style.paddingLeft).toBe(c.paddingLeft);
      expect(style.textIndent).toBe(c.textIndent);
    }
  });

  it('I-02: multi-level nesting increments markerCol by fixed 1.2em step regardless of 2/3/4-space or tab indent', () => {
    // Bullets: depth 0/1/2 with 2-space, 4-space, and tab indents
    for (const doc of [
      '- a\n  - b\n    - c',
      '- a\n    - b\n        - c',
      '- a\n\t- b\n\t\t- c',
    ]) {
      const { host } = mountEditor(doc, doc.length);
      expect([0, 1, 2].map((i) => getLineStyle(host, i).paddingLeft)).toEqual([
        '1.8em',
        '3em',
        '4.2em',
      ]);
      expect([0, 1, 2].map((i) => getLineStyle(host, i).textIndent)).toEqual([
        '-1em',
        '-1em',
        '-1em',
      ]);
    }

    // Ordered lists: depth 0/1/2 with 3-space, 4-space, and tab indents
    for (const doc of [
      '1. a\n   1. b\n      1. c',
      '1. a\n    1. b\n        1. c',
      '1. a\n\t1. b\n\t\t1. c',
    ]) {
      const { host } = mountEditor(doc, doc.length);
      expect([0, 1, 2].map((i) => getLineStyle(host, i).paddingLeft)).toEqual([
        '2.15em',
        '3.35em',
        '4.55em',
      ]);
      expect([0, 1, 2].map((i) => getLineStyle(host, i).textIndent)).toEqual([
        '-1.35em',
        '-1.35em',
        '-1.35em',
      ]);
    }
  });

  it('I-03: source reveal state removes negative text-indent and keeps only padding-left = markerCol', () => {
    // Depth 0
    {
      const { host } = mountEditor('- bullet', 0);
      const style = getLineStyle(host, 0);
      expect(style.textIndent).toBe('');
      expect(style.paddingLeft).toBe('0.8em');
    }
    // Depth 1
    {
      const doc = '- parent\n  - child';
      const childLineStart = doc.indexOf('\n') + 1;
      const { host } = mountEditor(doc, childLineStart);
      const style = getLineStyle(host, 1);
      expect(style.textIndent).toBe('');
      expect(style.paddingLeft).toBe('2em');
    }
  });

  it('I-04: bare `-` or `1.` without trailing space does not apply list indent or render bullet dot', () => {
    for (const doc of ['-', '1.']) {
      const { host } = mountEditor(doc, doc.length);
      const style = getLineStyle(host, 0);
      expect(style.paddingLeft).toBe('');
      expect(style.textIndent).toBe('');
      expect(getLineText(host, 0)).toBe(doc);
      expect(host.querySelector('.cm-atomic-list-dot')).toBeNull();
    }
  });

  it('I-05: AtomicCodeMirrorEditor full assembly coordinates listEditing (Enter/Tab/Shift-Tab/Backspace/Home) with inlinePreview', () => {
    // Ordered list end-to-end flow: Enter -> Tab -> Shift-Tab -> Home -> Backspace
    {
      const { host, view } = mountEditor('1. alpha', 8);
      // Enter creates `2. `
      pressKey(view, 'Enter');
      expect(view.state.doc.toString()).toBe('1. alpha\n2. ');
      // Type text into second item
      act(() => {
        view.dispatch({
          changes: { from: view.state.selection.main.head, insert: 'beta' },
          selection: { anchor: view.state.selection.main.head + 4 },
        });
      });
      expect(view.state.doc.toString()).toBe('1. alpha\n2. beta');

      // Tab indents `2. beta` -> `   1. beta` (depth 1 hanging indent: 3.35em)
      pressKey(view, 'Tab');
      expect(view.state.doc.toString()).toBe('1. alpha\n   1. beta');
      expect(getLineStyle(host, 1).paddingLeft).toBe('3.35em');
      expect(getLineStyle(host, 1).textIndent).toBe('-1.35em');

      // Home stops at content start (`   1. |beta`) without revealing marker
      pressKey(view, 'Home');
      expect(view.state.selection.main.head).toBe('1. alpha\n   1. '.length);
      expect(getLineStyle(host, 1).textIndent).toBe('-1.35em');

      // Backspace at content start outdents back to `2. beta`
      pressKey(view, 'Backspace');
      expect(view.state.doc.toString()).toBe('1. alpha\n2. beta');
      expect(getLineStyle(host, 1).paddingLeft).toBe('2.15em');
    }

    // Bullet + Task list quick smoke: Enter + Tab + Shift-Tab
    {
      const { host, view } = mountEditor('- [x] done', 10);
      pressKey(view, 'Enter');
      expect(view.state.doc.toString()).toBe('- [x] done\n- [ ] ');
      pressKey(view, 'Tab');
      expect(view.state.doc.toString()).toBe('- [x] done\n  - [ ] ');
      expect(getLineStyle(host, 1).paddingLeft).toBe('3.4em');
      pressKey(view, 'Tab', { shiftKey: true });
      expect(view.state.doc.toString()).toBe('- [x] done\n- [ ] ');
      expect(getLineStyle(host, 1).paddingLeft).toBe('2.2em');
    }
  });
});
