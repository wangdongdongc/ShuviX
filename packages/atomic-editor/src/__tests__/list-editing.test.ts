import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { history, undo, undoDepth } from '@codemirror/commands';
import { autocompletion, completionStatus, startCompletion } from '@codemirror/autocomplete';
import {
  handleListBackspace,
  handleListEnter,
  handleListShiftTab,
  handleListTab,
  indentColumnWidth,
  listEditing,
  parseListLine,
  renumberListBlock,
} from '../list-editing';

const views: EditorView[] = [];
const hosts: HTMLElement[] = [];

function createView(
  doc: string,
  selection?: number | { anchor: number; head: number },
  extraExtensions: readonly Extension[] = [],
): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  hosts.push(host);

  const sel =
    selection === undefined
      ? undefined
      : typeof selection === 'number'
        ? EditorSelection.cursor(selection)
        : EditorSelection.range(selection.anchor, selection.head);

  const state = EditorState.create({
    doc,
    selection: sel,
    extensions: [
      markdown({ extensions: [GFM] }),
      history(),
      listEditing(),
      ...extraExtensions,
    ],
  });
  const view = new EditorView({ state, parent: host });
  ensureSyntaxTree(view.state, view.state.doc.length, 500);
  views.push(view);
  return view;
}

function hasNestedListInTree(view: EditorView, childListName: 'BulletList' | 'OrderedList'): boolean {
  const tree = ensureSyntaxTree(view.state, view.state.doc.length, 500) ?? syntaxTree(view.state);
  let found = false;
  tree.iterate({
    enter(node) {
      if (node.name === childListName && node.node.parent?.name === 'ListItem') {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function setComposing(view: EditorView, value: boolean): void {
  Object.defineProperty(view, 'composing', { value, configurable: true });
}

async function createActiveCompletionView(doc: string, pos: number): Promise<EditorView> {
  const view = createView(doc, pos, [
    autocompletion({
      activateOnTypingDelay: 0,
      interactionDelay: 0,
      override: [
        (ctx) => ({
          from: ctx.pos,
          options: [{ label: 'alpha' }, { label: 'beta' }],
        }),
      ],
    }),
  ]);
  view.focus();
  startCompletion(view);
  for (let i = 0; i < 20 && completionStatus(view.state) !== 'active'; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(completionStatus(view.state)).toBe('active');
  return view;
}

afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  for (const h of hosts.splice(0)) h.remove();
});

// ============================================================================
// A. Parsing & pure helper functions (L-01 ~ L-05)
// ============================================================================

describe('A. parsing & pure helpers', () => {
  it('L-01: indentColumnWidth computes CommonMark column width for spaces, tabs, and mixed indents', () => {
    expect(indentColumnWidth('')).toBe(0);
    expect(indentColumnWidth('  ')).toBe(2);
    expect(indentColumnWidth('    ')).toBe(4);
    expect(indentColumnWidth('\t')).toBe(4);
    expect(indentColumnWidth('\t\t')).toBe(8);
    expect(indentColumnWidth(' \t')).toBe(4);
    expect(indentColumnWidth('  \t')).toBe(4);
    expect(indentColumnWidth('   \t')).toBe(4);
    expect(indentColumnWidth('    \t')).toBe(8);
    expect(indentColumnWidth('\t  ')).toBe(6);
    expect(indentColumnWidth(' \t ')).toBe(5);
  });

  it('L-02: parseListLine parses bullet, ordered, and task items accurately', () => {
    expect(parseListLine('- alpha')).toMatchObject({
      kind: 'bullet',
      indent: '',
      indentWidth: 0,
      marker: '-',
      contentOffset: 2,
      content: 'alpha',
    });
    expect(parseListLine('  * beta')).toMatchObject({
      kind: 'bullet',
      indent: '  ',
      indentWidth: 2,
      marker: '*',
      contentOffset: 4,
      content: 'beta',
    });
    expect(parseListLine('\t+ gamma')).toMatchObject({
      kind: 'bullet',
      indent: '\t',
      indentWidth: 4,
      marker: '+',
      contentOffset: 3,
      content: 'gamma',
    });

    expect(parseListLine('1. first')).toMatchObject({
      kind: 'ordered',
      indentWidth: 0,
      marker: '1.',
      orderNum: 1,
      orderDelim: '.',
      contentOffset: 3,
      content: 'first',
    });
    expect(parseListLine('   42) answer')).toMatchObject({
      kind: 'ordered',
      indentWidth: 3,
      marker: '42)',
      orderNum: 42,
      orderDelim: ')',
      contentOffset: 7,
      content: 'answer',
    });

    expect(parseListLine('- [ ] todo')).toMatchObject({
      kind: 'task',
      indentWidth: 0,
      marker: '-',
      taskBox: '[ ]',
      contentOffset: 6,
      content: 'todo',
    });
    expect(parseListLine('* [x] done')).toMatchObject({
      kind: 'task',
      indentWidth: 0,
      marker: '*',
      taskBox: '[x]',
      contentOffset: 6,
      content: 'done',
    });
    expect(parseListLine('  + [X] upper')).toMatchObject({
      kind: 'task',
      indentWidth: 2,
      marker: '+',
      taskBox: '[X]',
      contentOffset: 8,
      content: 'upper',
    });
    // Empty task without trailing space
    expect(parseListLine('- [ ]')).toMatchObject({
      kind: 'task',
      indentWidth: 0,
      marker: '-',
      taskBox: '[ ]',
      afterTaskSpace: '',
      contentOffset: 5,
      content: '',
    });
  });

  it('L-03: parseListLine rejects non-list lines', () => {
    expect(parseListLine('plain paragraph')).toBeNull();
    expect(parseListLine('-foo')).toBeNull();
    expect(parseListLine('*bar')).toBeNull();
    expect(parseListLine('1.foo')).toBeNull();
    expect(parseListLine('1)foo')).toBeNull();
    expect(parseListLine('1234567890. too many digits')).toBeNull();
    expect(parseListLine('')).toBeNull();
    expect(parseListLine('   ')).toBeNull();
  });

  it('L-04: renumberListBlock renumbers flat, nested, mixed, and continuation-paragraph lists', () => {
    // Flat ordered list
    expect(renumberListBlock(['1. a', '5. b', '9. c'], 0, 2)).toEqual(['1. a', '2. b', '3. c']);

    // Multi-level nested ordered list (parent resumes after child list ends)
    expect(
      renumberListBlock(['1. a', '   1. b1', '   5. b2', '      1. c1', '      9. c2', '8. d'], 0, 5),
    ).toEqual(['1. a', '   1. b1', '   2. b2', '      1. c1', '      2. c2', '2. d']);

    // Mixed bullet/task sublists and indented continuation paragraphs
    expect(
      renumberListBlock(
        ['1. a', '   continuation line', '   - sub bullet', '   - [ ] sub task', '7. b', '9. c'],
        0,
        5,
      ),
    ).toEqual([
      '1. a',
      '   continuation line',
      '   - sub bullet',
      '   - [ ] sub task',
      '2. b',
      '3. c',
    ]);
  });

  it('L-05: renumberListBlock handles delimiter switch, bullet interruption, non-1 start, and resetLines', () => {
    // Switching delimiter at same indent starts an independent sequence
    expect(renumberListBlock(['1. a', '2. b', '5) c', '9) d'], 0, 3)).toEqual([
      '1. a',
      '2. b',
      '5) c',
      '6) d',
    ]);

    // Bullet at same indent breaks ordered sequence
    expect(renumberListBlock(['1. a', '- sep', '4. b', '8. c'], 0, 3)).toEqual([
      '1. a',
      '- sep',
      '4. b',
      '5. c',
    ]);

    // Preserves non-1 starting number
    expect(renumberListBlock(['5. a', '9. b', '12. c'], 0, 2)).toEqual(['5. a', '6. b', '7. c']);

    // resetLines forces specified line to restart at 1
    expect(
      renumberListBlock(['5. a', '6. b'], 0, 1, { resetLines: new Set([0]) }),
    ).toEqual(['1. a', '2. b']);
    expect(
      renumberListBlock(['1. a', '2. b', '3. c'], 0, 2, { resetLines: new Set([1]) }),
    ).toEqual(['1. a', '1. b', '2. c']);
  });
});

// ============================================================================
// B. Tab / Shift-Tab whole-line indent & outdent (T-01 ~ T-08)
// ============================================================================

describe('B. Tab / Shift-Tab indent & outdent', () => {
  it('T-01: Tab indents whole bullet/ordered/task line from any cursor position and keeps content-relative offset', () => {
    const cases: Array<{ doc: string; expected: string; contentOffset: number; positions: number[] }> = [
      { doc: '- hello', expected: '  - hello', contentOffset: 2, positions: [0, 1, 2, 4, 7] },
      { doc: '1. hello', expected: '  1. hello', contentOffset: 3, positions: [0, 1, 3, 5, 8] },
      { doc: '- [ ] hello', expected: '  - [ ] hello', contentOffset: 6, positions: [0, 3, 6, 8, 11] },
    ];

    for (const c of cases) {
      for (const pos of c.positions) {
        const view = createView(c.doc, pos);
        expect(handleListTab(view)).toBe(true);
        expect(view.state.doc.toString()).toBe(c.expected);
        const newSel = view.state.selection.main;
        expect(newSel.empty).toBe(true);
        if (pos >= c.contentOffset) {
          // Cursor stays pinned to the exact same character in content (offset + 2)
          expect(newSel.head).toBe(pos + 2);
        } else {
          // Inside indent/marker: shifts by indent delta (2)
          expect(newSel.head).toBe(pos + 2);
        }
      }
    }
  });

  it('T-02: Tab uses CommonMark-valid indent widths and produces nested lists in Lezer syntaxTree', () => {
    // Bullet under bullet -> 2 spaces
    {
      const view = createView('- a\n- b', 6);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n  - b');
      expect(hasNestedListInTree(view, 'BulletList')).toBe(true);
    }
    // Single-digit ordered -> 3 spaces + reset to 1.
    {
      const view = createView('1. a\n2. b', 8);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n   1. b');
      expect(hasNestedListInTree(view, 'OrderedList')).toBe(true);
    }
    // Two-digit ordered -> 4 spaces + reset to 1.
    {
      const view = createView('10. a\n11. b', 10);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('10. a\n    1. b');
      expect(hasNestedListInTree(view, 'OrderedList')).toBe(true);
    }
    // Three-digit ordered -> 5 spaces + reset to 1.
    {
      const view = createView('100. a\n101. b', 12);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('100. a\n     1. b');
      expect(hasNestedListInTree(view, 'OrderedList')).toBe(true);
    }
  });

  it('T-03: Tab handles mixed list nesting (bullet under ordered >=3 cols, ordered under bullet 2 cols)', () => {
    {
      const view = createView('1. a\n- b', 7);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n   - b');
      expect(hasNestedListInTree(view, 'BulletList')).toBe(true);
    }
    {
      const view = createView('- a\n1. b', 7);
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n  1. b');
      expect(hasNestedListInTree(view, 'OrderedList')).toBe(true);
    }
  });

  it('T-04: multi-line selection (siblings, nested subtree, tab-indented child D-05, backward selection) preserves relative hierarchy and selection', () => {
    // Subtree Tab & Shift-Tab with forward selection
    {
      const doc = '- root\n- a\n  - b';
      const anchor = doc.indexOf('a'); // inside `- a`
      const head = doc.indexOf('b') + 1; // end of `  - b`
      const view = createView(doc, { anchor, head });

      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- root\n  - a\n    - b');
      expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
        'a\n    - b',
      );

      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.anchor).toBe(anchor);
      expect(view.state.selection.main.head).toBe(head);
    }

    // Backward selection (anchor > head) across sibling items
    {
      const doc = '- p\n- one\n- two';
      const anchor = doc.indexOf('two') + 2; // 'tw|o'
      const head = doc.indexOf('one') + 1; // 'o|ne'
      const view = createView(doc, { anchor, head });

      expect(handleListTab(view)).toBe(true);
      const next = view.state.doc.toString();
      expect(next).toBe('- p\n  - one\n  - two');
      expect(view.state.selection.main.anchor).toBe(next.indexOf('two') + 2);
      expect(view.state.selection.main.head).toBe(next.indexOf('one') + 1);
      expect(view.state.selection.main.anchor).toBeGreaterThan(view.state.selection.main.head);
    }

    // Regression D-05: tab-indented child outdented by 3 columns keeps relative column diff (4 - 3 = 1 space)
    {
      const doc = '1. parent\n   - child\n\t- grand';
      const anchor = doc.indexOf('child');
      const head = doc.indexOf('grand') + 5;
      const view = createView(doc, { anchor, head });

      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. parent\n- child\n - grand');
    }
  });

  it('T-05: Shift-Tab aligns precisely to parent indent column and resets ordered item without preceding ordered sibling (D-02)', () => {
    // 2-space, 3-space, 4-space, and tab indents aligning to parent (0 col)
    for (const [doc, expected] of [
      ['- a\n  - b', '- a\n- b'],
      ['1. a\n   - b', '1. a\n- b'],
      ['10. a\n    - b', '10. a\n- b'],
      ['- a\n\t- b', '- a\n- b'],
    ] as const) {
      const view = createView(doc, doc.length);
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
    }

    // Multi-level step-by-step outdent back to top level
    {
      const view = createView('- a\n  - b\n    - c', 15);
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n  - b\n  - c');
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n  - b\n- c');
    }

    // Regression D-02: outdenting ordered item to level without preceding ordered sibling resets to 1.
    {
      const doc = '- a\n  2. b';
      const view = createView(doc, doc.length);
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n1. b');
    }
  });

  it('T-06: Shift-Tab on top-level (0-indent) list item keeps doc unchanged and returns true', () => {
    {
      const doc = '- top';
      const view = createView(doc, 3);
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
    // Multi-line selection where first line is 0-indent and second line is indented
    {
      const doc = '- top\n  - child';
      const view = createView(doc, { anchor: 2, head: doc.length });
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
  });

  it('T-07: Tab / Shift-Tab does not intercept in code blocks (D-04), active completion, composing, or plain paragraphs', async () => {
    // Inside fenced code block
    {
      const doc = '```md\n- item\n```';
      const view = createView(doc, doc.indexOf('item'));
      expect(handleListTab(view)).toBe(false);
      expect(handleListShiftTab(view)).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    }

    // Regression D-04: multi-line selection spanning paragraph, list item, and code block
    {
      const doc = 'intro\n- outer\n```md\n- inside\n```';
      const view = createView(doc, { anchor: 0, head: doc.length });
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('intro\n  - outer\n```md\n- inside\n```');
    }

    // Autocomplete active
    {
      const view = await createActiveCompletionView('- item', 6);
      expect(handleListTab(view)).toBe(false);
      expect(handleListShiftTab(view)).toBe(false);
    }

    // IME composing
    {
      const view = createView('- item', 6);
      setComposing(view, true);
      expect(handleListTab(view)).toBe(false);
      expect(handleListShiftTab(view)).toBe(false);
    }

    // Plain non-list paragraph
    {
      const view = createView('just text', 4);
      expect(handleListTab(view)).toBe(false);
      expect(handleListShiftTab(view)).toBe(false);
    }
  });

  it('T-08: Tab / Shift-Tab renumbering (first item indented away + new sublist reset) merges into one undo step', () => {
    // Indenting #1 resets remaining sibling to 1. and #1 itself stays 1. at deeper level
    {
      const doc = '1. a\n2. b\n3. c';
      const view = createView(doc, 3); // on `1. a`
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('  1. a\n1. b\n2. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }

    // Indenting #2 under #1 creates sublist starting at 1. and renumbers #3 -> #2, all in 1 undo step
    {
      const doc = '1. a\n2. b\n3. c';
      const view = createView(doc, 8); // on `2. b`
      expect(handleListTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n   1. b\n2. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }

    // Shift-Tab outdent + renumber merges into 1 undo step
    {
      const doc = '1. a\n   1. b\n2. c';
      const view = createView(doc, 11); // on `   1. b`
      expect(handleListShiftTab(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n2. b\n3. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
  });
});

// ============================================================================
// C. Enter continuation, empty-item exit, and ordered renumbering (E-01 ~ E-09)
// ============================================================================

describe('C. Enter continuation & empty-item exit', () => {
  it('E-01: Enter at end of non-empty bullet, ordered, and task items inserts tight continuation', () => {
    const cases: Array<[string, string]> = [
      ['- alpha', '- alpha\n- '],
      ['  * beta', '  * beta\n  * '],
      ['+ gamma', '+ gamma\n+ '],
      ['1. first', '1. first\n2. '],
      ['  1) paren', '  1) paren\n  2) '],
      ['- [ ] todo', '- [ ] todo\n- [ ] '],
      ['- [x] done', '- [x] done\n- [ ] '],
      ['  * [X] upper', '  * [X] upper\n  * [ ] '],
    ];

    for (const [doc, expected] of cases) {
      const view = createView(doc, doc.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.main.head).toBe(expected.length);
    }
  });

  it('E-02: Enter mid-content splits item and renumbers ordered list', () => {
    {
      const view = createView('- hello world', 8); // `- hello |world`
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- hello \n- world');
      expect(view.state.selection.main.head).toBe('- hello \n- '.length);
    }
    {
      const view = createView('1. foo bar\n2. baz', 7); // `1. foo |bar`
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. foo \n2. bar\n3. baz');
      expect(view.state.selection.main.head).toBe('1. foo \n2. '.length);
    }
  });

  it('E-03: Enter in middle of ordered list shifts subsequent siblings without affecting separate list', () => {
    const doc = '1. a\n2. b\n3. c\n\n1. other\n2. list';
    const view = createView(doc, 4); // end of `1. a`
    expect(handleListEnter(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('1. a\n2. \n3. b\n4. c\n\n1. other\n2. list');
    expect(view.state.selection.main.head).toBe('1. a\n2. '.length);
  });

  it('E-04: Enter on non-1-start ordered list preserves starting number', () => {
    {
      const doc = '5. a\n6. b';
      const view = createView(doc, doc.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('5. a\n6. b\n7. ');
    }
    {
      const doc = '5. a\n6. b';
      const view = createView(doc, 4); // end of `5. a`
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('5. a\n6. \n7. b');
    }
  });

  it('E-05: Enter on nested empty item outdents one level and resets ordered siblings/target (D-02)', () => {
    // Nested empty bullet / ordered / task / trailing spaces
    for (const [doc, expected] of [
      ['- a\n  - ', '- a\n- '],
      ['1. a\n   1. ', '1. a\n2. '],
      ['- [ ] a\n  - [ ] ', '- [ ] a\n- [ ] '],
      ['- a\n  -   ', '- a\n- '],
    ] as const) {
      const view = createView(doc, doc.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.main.head).toBe(expected.length);
    }

    // First nested ordered item outdented -> remaining nested sibling resets to 1.
    {
      const doc = '1. a\n   1. \n   2. sub';
      const view = createView(doc, '1. a\n   1. '.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n2. \n   1. sub');
    }

    // Regression D-02: nested empty ordered item outdented to level with no preceding ordered sibling -> resets to 1.
    {
      const doc = '- a\n  2. ';
      const view = createView(doc, doc.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n1. ');
    }
  });

  it('E-06: Enter on top-level empty item clears line to exit list and resets following ordered siblings', () => {
    for (const doc of ['- ', '1. ', '- [ ] ', '- [x] ']) {
      const view = createView(doc, doc.length);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('');
      expect(view.state.selection.main.head).toBe(0);
    }

    // First ordered item (including non-1 start) cleared -> following siblings reset from 1.
    {
      const doc = '5. \n6. b\n7. c';
      const view = createView(doc, 3);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('\n1. b\n2. c');
      expect(view.state.selection.main.head).toBe(0);
    }
  });

  it('E-07: Enter at col=0 inserts blank line above without breaking list marker', () => {
    const doc = '- item';
    const view = createView(doc, 0);
    expect(handleListEnter(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('\n- item');
    expect(view.state.selection.main.head).toBe(1);
  });

  it('E-08: Enter does not intercept inside marker, non-empty selection, code block, active completion, composing, or plain paragraph', async () => {
    // Inside marker (0 < col < contentOffset)
    {
      const view = createView('- [ ] todo', 3);
      expect(handleListEnter(view)).toBe(false);
    }
    // Non-empty selection
    {
      const view = createView('- hello', { anchor: 2, head: 5 });
      expect(handleListEnter(view)).toBe(false);
    }
    // Inside code block
    {
      const doc = '```\n- code\n```';
      const view = createView(doc, doc.indexOf('code') + 4);
      expect(handleListEnter(view)).toBe(false);
    }
    // Autocomplete active
    {
      const view = await createActiveCompletionView('- hello', 7);
      expect(handleListEnter(view)).toBe(false);
    }
    // IME composing
    {
      const view = createView('- hello', 7);
      setComposing(view, true);
      expect(handleListEnter(view)).toBe(false);
    }
    // Plain paragraph
    {
      const view = createView('plain text', 5);
      expect(handleListEnter(view)).toBe(false);
    }
  });

  it('E-09: Enter continuation and empty-item exit renumbering each merge into a single undo step', () => {
    // Continuation + renumber
    {
      const doc = '1. a\n2. b';
      const view = createView(doc, 4);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n2. \n3. b');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }

    // Empty-item exit + renumber
    {
      const doc = '1. \n2. b\n3. c';
      const view = createView(doc, 3);
      expect(handleListEnter(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('\n1. b\n2. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
  });
});

// ============================================================================
// D. Backspace at content start (B-01 ~ B-04)
// ============================================================================

describe('D. Backspace at list content start', () => {
  it('B-01: Backspace at contentOffset of indented list item outdents one level and renumbers (incl. D-02)', () => {
    // Bullet
    {
      const doc = '- a\n  - b';
      const view = createView(doc, doc.indexOf('b'));
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n- b');
      expect(view.state.selection.main.head).toBe('- a\n- '.length);
    }
    // Ordered under ordered
    {
      const doc = '1. a\n   1. b\n2. c';
      const view = createView(doc, doc.indexOf('b'));
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n2. b\n3. c');
      expect(view.state.selection.main.head).toBe('1. a\n2. '.length);
    }
    // Task
    {
      const doc = '- [ ] a\n  - [ ] b';
      const view = createView(doc, doc.indexOf('b'));
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- [ ] a\n- [ ] b');
      expect(view.state.selection.main.head).toBe('- [ ] a\n- [ ] '.length);
    }
    // Regression D-02: outdenting ordered item to level with no preceding ordered sibling resets to 1.
    {
      const doc = '- a\n  2. b';
      const view = createView(doc, doc.indexOf('b'));
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('- a\n1. b');
      expect(view.state.selection.main.head).toBe('- a\n1. '.length);
    }
  });

  it('B-02: Backspace at contentOffset of top-level list item strips full marker and renumbers following ordered items', () => {
    const cases: Array<[string, number, string]> = [
      ['- a', 2, 'a'],
      ['1. a', 3, 'a'],
      ['- [ ] a', 6, 'a'],
      ['- [x] a', 6, 'a'],
      ['- ', 2, ''],
    ];

    for (const [doc, pos, expected] of cases) {
      const view = createView(doc, pos);
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.main.head).toBe(0);
    }

    // Stripping first ordered item resets following siblings from 1.
    {
      const doc = '1. a\n2. b\n3. c';
      const view = createView(doc, 3);
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('a\n1. b\n2. c');
      expect(view.state.selection.main.head).toBe(0);
    }
  });

  it('B-03: Backspace outdent/strip and renumbering merge into a single undo step', () => {
    {
      const doc = '1. a\n   1. b\n2. c';
      const view = createView(doc, doc.indexOf('b'));
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('1. a\n2. b\n3. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
    {
      const doc = '1. a\n2. b\n3. c';
      const view = createView(doc, 3);
      expect(handleListBackspace(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('a\n1. b\n2. c');
      expect(undoDepth(view.state)).toBe(1);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc);
    }
  });

  it('B-04: Backspace does not intercept mid-content, line end, inside marker, non-empty selection, code block, plain paragraph, or composing', () => {
    // Mid-content
    expect(handleListBackspace(createView('- hello', 4))).toBe(false);
    // Line end
    expect(handleListBackspace(createView('- hello', 7))).toBe(false);
    // Inside marker (col < contentOffset)
    expect(handleListBackspace(createView('- [ ] hello', 3))).toBe(false);
    // Non-empty selection starting at contentOffset
    expect(handleListBackspace(createView('- hello', { anchor: 2, head: 5 }))).toBe(false);
    // Inside code block
    {
      const doc = '```\n- code\n```';
      expect(handleListBackspace(createView(doc, doc.indexOf('code')))).toBe(false);
    }
    // Plain paragraph
    expect(handleListBackspace(createView('plain', 0))).toBe(false);
    // IME composing
    {
      const view = createView('- hello', 2);
      setComposing(view, true);
      expect(handleListBackspace(view)).toBe(false);
    }
  });
});
