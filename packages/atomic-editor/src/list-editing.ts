import {
  EditorSelection,
  Prec,
  type ChangeSpec,
  type Extension,
  type Text,
} from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { completionStatus } from '@codemirror/autocomplete';

/**
 * Parsed structure of a single Markdown list line (bullet, ordered, or GFM task).
 */
export interface ParsedListLine {
  /** Raw leading whitespace (` ` and/or `\t`). */
  indent: string;
  /** Visual column width of `indent` (tabs count as 4 columns, per CommonMark). */
  indentWidth: number;
  kind: 'bullet' | 'ordered' | 'task';
  /** Raw marker without trailing space: `-`/`*`/`+` or `1.`/`1)`. */
  marker: string;
  /** Numeric value for ordered lists. */
  orderNum?: number;
  /** Delimiter for ordered lists (`.` or `)`). */
  orderDelim?: '.' | ')';
  /** Whitespace immediately following the marker. */
  afterMarkerSpace: string;
  /** Raw task checkbox (`[ ]`, `[x]`, `[X]`) for task items. */
  taskBox?: string;
  /** Whitespace following the task checkbox. */
  afterTaskSpace?: string;
  /** Character offset from line start where the item's text content begins. */
  contentOffset: number;
  /** Item text after the full list prefix. */
  content: string;
}

const TASK_RE = /^([ \t]*)([-*+])([ \t]+)(\[[ xX]\])([ \t]+|$)(.*)$/;
const BULLET_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
const ORDERED_RE = /^([ \t]*)(\d{1,9})([.)])([ \t]+)(.*)$/;

/** Compute CommonMark-compatible column width for leading whitespace (tab = 4). */
export function indentColumnWidth(indent: string): number {
  let width = 0;
  for (let i = 0; i < indent.length; i++) {
    if (indent[i] === '\t') {
      width += 4 - (width % 4);
    } else {
      width += 1;
    }
  }
  return width;
}

/** Parse a line of Markdown text as a list item, or return `null` if it is not one. */
export function parseListLine(text: string): ParsedListLine | null {
  const taskMatch = text.match(TASK_RE);
  if (taskMatch) {
    const [, indent, marker, afterMarkerSpace, taskBox, afterTaskSpace, content] = taskMatch;
    return {
      indent,
      indentWidth: indentColumnWidth(indent),
      kind: 'task',
      marker,
      afterMarkerSpace,
      taskBox,
      afterTaskSpace,
      contentOffset:
        indent.length +
        marker.length +
        afterMarkerSpace.length +
        taskBox.length +
        afterTaskSpace.length,
      content,
    };
  }

  const bulletMatch = text.match(BULLET_RE);
  if (bulletMatch) {
    const [, indent, marker, afterMarkerSpace, content] = bulletMatch;
    return {
      indent,
      indentWidth: indentColumnWidth(indent),
      kind: 'bullet',
      marker,
      afterMarkerSpace,
      contentOffset: indent.length + marker.length + afterMarkerSpace.length,
      content,
    };
  }

  const orderedMatch = text.match(ORDERED_RE);
  if (orderedMatch) {
    const [, indent, digits, delim, afterMarkerSpace, content] = orderedMatch;
    const orderDelim = delim as '.' | ')';
    return {
      indent,
      indentWidth: indentColumnWidth(indent),
      kind: 'ordered',
      marker: `${digits}${orderDelim}`,
      orderNum: Number(digits),
      orderDelim,
      afterMarkerSpace,
      contentOffset: indent.length + digits.length + 1 + afterMarkerSpace.length,
      content,
    };
  }

  return null;
}

/** Minimum child indent width required by CommonMark to nest under `parent`. */
function childIndentWidthFor(parent: ParsedListLine): number {
  return parent.indentWidth + parent.marker.length + parent.afterMarkerSpace.length;
}

/** Check whether `pos` sits inside a fenced or indented code block. */
function isInsideCodeBlock(view: EditorView, pos: number): boolean {
  let node = syntaxTree(view.state).resolveInner(pos, 1);
  for (;;) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return true;
    if (!node.parent) return false;
    node = node.parent;
  }
}

/**
 * Find the contiguous 1-based line range `[start, end]` containing the list
 * block around `[minLine, maxLine]`. Stops at blank lines and unindented
 * non-list lines so separate lists remain independent.
 */
function findListBlockBounds(
  lines: readonly string[],
  minLineIdx: number,
  maxLineIdx: number,
): [number, number] {
  const isPartOfListBlock = (text: string): boolean => {
    if (!text.trim()) return false;
    if (parseListLine(text) !== null) return true;
    // Indented continuation paragraph inside a list item.
    return /^[ \t]+/.test(text);
  };

  let start = minLineIdx;
  while (start > 0 && isPartOfListBlock(lines[start - 1])) {
    start--;
  }
  let end = maxLineIdx;
  while (end < lines.length - 1 && isPartOfListBlock(lines[end + 1])) {
    end++;
  }
  return [start, end];
}

interface RenumberOptions {
  /**
   * Specific 0-based line indices (within `lines`) whose ordered list level
   * should reset to start at 1 (e.g., an item just indented into a new sublist,
   * or the new first item after the previous #1 was removed/indented away).
   */
  resetLines?: ReadonlySet<number>;
}

/**
 * Renumber ordered lists within the contiguous block `[blockStart, blockEnd]`
 * (0-based indices into `lines`). Returns a new array of strings for that slice
 * (same length as `blockEnd - blockStart + 1`).
 */
export function renumberListBlock(
  lines: readonly string[],
  blockStart: number,
  blockEnd: number,
  options: RenumberOptions = {},
): string[] {
  const resetLines = options.resetLines ?? new Set<number>();
  const out = lines.slice(blockStart, blockEnd + 1);

  interface StackFrame {
    indentWidth: number;
    kind: 'bullet' | 'ordered' | 'task';
    delim?: '.' | ')';
    nextNum: number;
  }
  const stack: StackFrame[] = [];

  for (let i = blockStart; i <= blockEnd; i++) {
    const text = out[i - blockStart];
    const parsed = parseListLine(text);
    if (!parsed) continue;

    while (stack.length > 0 && stack[stack.length - 1].indentWidth > parsed.indentWidth) {
      stack.pop();
    }

    const top = stack[stack.length - 1];
    if (top && top.indentWidth === parsed.indentWidth) {
      if (
        top.kind === 'ordered' &&
        parsed.kind === 'ordered' &&
        top.delim === parsed.orderDelim &&
        !resetLines.has(i)
      ) {
        const expected = top.nextNum;
        top.nextNum += 1;
        if (parsed.orderNum !== expected) {
          out[i - blockStart] =
            `${parsed.indent}${expected}${parsed.orderDelim}${parsed.afterMarkerSpace}${parsed.content}`;
        }
      } else {
        // Switched list kind/delimiter at the same indent, or explicitly reset.
        const startNum =
          parsed.kind === 'ordered'
            ? resetLines.has(i)
              ? 1
              : (parsed.orderNum ?? 1)
            : 1;
        if (parsed.kind === 'ordered' && parsed.orderNum !== startNum) {
          out[i - blockStart] =
            `${parsed.indent}${startNum}${parsed.orderDelim}${parsed.afterMarkerSpace}${parsed.content}`;
        }
        stack[stack.length - 1] = {
          indentWidth: parsed.indentWidth,
          kind: parsed.kind,
          delim: parsed.orderDelim,
          nextNum: startNum + 1,
        };
      }
    } else {
      const startNum =
        parsed.kind === 'ordered'
          ? resetLines.has(i)
            ? 1
            : (parsed.orderNum ?? 1)
          : 1;
      if (parsed.kind === 'ordered' && parsed.orderNum !== startNum) {
        out[i - blockStart] =
          `${parsed.indent}${startNum}${parsed.orderDelim}${parsed.afterMarkerSpace}${parsed.content}`;
      }
      stack.push({
        indentWidth: parsed.indentWidth,
        kind: parsed.kind,
        delim: parsed.orderDelim,
        nextNum: startNum + 1,
      });
    }
  }

  return out;
}

/**
 * Find the parent list item above `lineIdx` (the nearest preceding list line
 * with strictly smaller `indentWidth`), or `null` if none exists in the block.
 */
function findParentListLine(
  lines: readonly string[],
  blockStart: number,
  lineIdx: number,
  currentIndentWidth: number,
): ParsedListLine | null {
  for (let i = lineIdx - 1; i >= blockStart; i--) {
    const p = parseListLine(lines[i]);
    if (p && p.indentWidth < currentIndentWidth) return p;
  }
  return null;
}

/**
 * Compute the target indent string when outdenting a list line one level.
 * Aligns cleanly with the nearest parent list item's indent when one exists;
 * otherwise strips one tab or up to 2 leading spaces.
 */
function computeOutdentIndent(
  lines: readonly string[],
  blockStart: number,
  lineIdx: number,
  parsed: ParsedListLine,
): string {
  const parent = findParentListLine(lines, blockStart, lineIdx, parsed.indentWidth);
  if (parent) return parent.indent;
  if (parsed.indent.endsWith('\t')) return parsed.indent.slice(0, -1);
  if (parsed.indent.endsWith('  ')) return parsed.indent.slice(0, -2);
  return '';
}

/**
 * Compute the indent string to add when indenting `lineIdx` one level deeper.
 * Ensures CommonMark nesting under the nearest preceding list item at the same
 * indent level (e.g. `1. ` needs 3 spaces, `10. ` needs 4 spaces, `- ` needs 2).
 */
function computeIndentAddition(
  lines: readonly string[],
  blockStart: number,
  lineIdx: number,
  parsed: ParsedListLine,
): string {
  // Look upward for the nearest list item at the same or smaller indent level.
  for (let i = lineIdx - 1; i >= blockStart; i--) {
    const prev = parseListLine(lines[i]);
    if (!prev) continue;
    if (prev.indentWidth === parsed.indentWidth) {
      const neededWidth = childIndentWidthFor(prev);
      const delta = Math.max(2, neededWidth - parsed.indentWidth);
      return ' '.repeat(delta);
    }
    if (prev.indentWidth < parsed.indentWidth) {
      break;
    }
  }
  return '  ';
}

/**
 * Build minimal CM6 changes to replace lines `[blockStart..blockEnd]` (0-based)
 * in `doc` with `newBlockLines` (which may have more or fewer lines than the
 * original slice), and compute the absolute document offset for a cursor at
 * `(targetLineIdx, targetCol)` in the resulting document.
 */
function dispatchBlockEdit(
  view: EditorView,
  doc: Text,
  blockStart: number,
  blockEnd: number,
  newBlockLines: readonly string[],
  anchorTarget: { lineIdx: number; col: number },
  headTarget?: { lineIdx: number; col: number },
): void {
  const firstLine = doc.line(blockStart + 1);
  const lastLine = doc.line(blockEnd + 1);
  const oldSlice = doc.sliceString(firstLine.from, lastLine.to);
  const newSlice = newBlockLines.join('\n');

  const computeOffset = (target: { lineIdx: number; col: number }): number => {
    let offset = firstLine.from;
    const relLine = Math.max(0, Math.min(target.lineIdx - blockStart, newBlockLines.length - 1));
    for (let i = 0; i < relLine; i++) {
      offset += newBlockLines[i].length + 1;
    }
    const clampedCol = Math.max(0, Math.min(target.col, newBlockLines[relLine].length));
    return offset + clampedCol;
  };

  const anchor = computeOffset(anchorTarget);
  const head = headTarget ? computeOffset(headTarget) : anchor;

  const changes: ChangeSpec =
    oldSlice === newSlice ? [] : { from: firstLine.from, to: lastLine.to, insert: newSlice };

  view.dispatch({
    changes,
    selection: EditorSelection.range(anchor, head),
    scrollIntoView: true,
  });
}

/**
 * Find the next sibling list line after `lineIdx` at `indentWidth` (before any
 * shallower line), so when the first item of an ordered list is removed or
 * moved away, the next sibling can reset to `1.`.
 */
function findNextSiblingIndex(
  lines: readonly string[],
  blockEnd: number,
  lineIdx: number,
  indentWidth: number,
): number | null {
  for (let i = lineIdx + 1; i <= blockEnd; i++) {
    const p = parseListLine(lines[i]);
    if (!p) continue;
    if (p.indentWidth < indentWidth) return null;
    if (p.indentWidth === indentWidth) return i;
  }
  return null;
}

/**
 * Check whether `lineIdx` is the first item of its ordered list level in the
 * block (no preceding sibling at the same indentWidth before a shallower line).
 */
function isFirstInOrderedLevel(
  lines: readonly string[],
  blockStart: number,
  lineIdx: number,
  parsed: ParsedListLine,
): boolean {
  if (parsed.kind !== 'ordered') return false;
  for (let i = lineIdx - 1; i >= blockStart; i--) {
    const p = parseListLine(lines[i]);
    if (!p) continue;
    if (p.indentWidth < parsed.indentWidth) return true;
    if (p.indentWidth === parsed.indentWidth) {
      return !(p.kind === 'ordered' && p.orderDelim === parsed.orderDelim);
    }
  }
  return true;
}

// ============================================================================
// Command 1: Enter (tight continuation for bullet/ordered/task + outdent/exit + renumber)
// ============================================================================

export function handleListEnter(view: EditorView): boolean {
  if (view.composing) return false;
  const { state } = view;
  if (completionStatus(state) === 'active') return false;

  const sel = state.selection.main;
  if (!sel.empty) return false;

  const pos = sel.from;
  if (isInsideCodeBlock(view, pos)) return false;

  const line = state.doc.lineAt(pos);
  const parsed = parseListLine(line.text);
  if (!parsed) return false;

  const col = pos - line.from;

  // Cursor at the very start of the line: insert a blank line above the item
  // without breaking the list marker.
  if (col === 0) {
    view.dispatch({
      changes: { from: pos, to: pos, insert: '\n' },
      selection: EditorSelection.cursor(pos + 1),
      scrollIntoView: true,
    });
    return true;
  }

  // Cursor inside the marker prefix itself (e.g. user moved into `- ` or `1.`):
  // let default newline handling run.
  if (col < parsed.contentOffset) return false;

  const docLines = state.doc.toString().split('\n');
  const lineIdx = line.number - 1;
  const [blockStart, blockEnd] = findListBlockBounds(docLines, lineIdx, lineIdx);
  const resetLines = new Set<number>();

  // Empty list item → outdent one level, or exit the list if already top-level.
  if (!parsed.content.trim()) {
    if (parsed.indentWidth > 0) {
      const nextIndent = computeOutdentIndent(docLines, blockStart, lineIdx, parsed);
      const nextIndentWidth = indentColumnWidth(nextIndent);

      // If we're leaving the first item of a nested ordered list, reset the
      // remaining nested sibling to 1.
      if (isFirstInOrderedLevel(docLines, blockStart, lineIdx, parsed)) {
        const nextNested = findNextSiblingIndex(docLines, blockEnd, lineIdx, parsed.indentWidth);
        if (nextNested !== null) resetLines.add(nextNested);
      }

      const prefix =
        parsed.kind === 'task'
          ? `${nextIndent}${parsed.marker} [ ] `
          : parsed.kind === 'ordered'
            ? `${nextIndent}${parsed.orderNum}${parsed.orderDelim} `
            : `${nextIndent}${parsed.marker} `;

      const updated = docLines.slice();
      updated[lineIdx] = prefix;
      const newParsed = parseListLine(prefix);
      if (newParsed && isFirstInOrderedLevel(updated, blockStart, lineIdx, newParsed)) {
        resetLines.add(lineIdx);
      }

      // Also check if an ordered sublist immediately below now starts without a
      // preceding sibling at its own level.
      const nextAfter = findNextSiblingIndex(updated, blockEnd, lineIdx, nextIndentWidth);
      if (nextAfter !== null && parsed.kind !== 'ordered') {
        const sibling = parseListLine(updated[nextAfter]);
        if (sibling && sibling.kind === 'ordered') {
          resetLines.add(nextAfter);
        }
      }

      const renumbered = renumberListBlock(updated, blockStart, blockEnd, { resetLines });
      const finalLine = renumbered[lineIdx - blockStart];
      const finalParsed = parseListLine(finalLine);
      dispatchBlockEdit(view, state.doc, blockStart, blockEnd, renumbered, {
        lineIdx,
        col: finalParsed ? finalParsed.contentOffset : finalLine.length,
      });
      return true;
    }

    // Already top-level empty item → clear the line to exit the list.
    const updated = docLines.slice();
    updated[lineIdx] = '';

    // If this was the first item of an ordered list, renumber following siblings from 1.
    if (isFirstInOrderedLevel(docLines, blockStart, lineIdx, parsed)) {
      const nextSib = findNextSiblingIndex(docLines, blockEnd, lineIdx, parsed.indentWidth);
      if (nextSib !== null) resetLines.add(nextSib);
    }

    // Renumber any lines after the cleared line as their own contiguous block.
    const out = updated.slice(blockStart, blockEnd + 1);
    if (lineIdx + 1 <= blockEnd) {
      const tail = renumberListBlock(updated, lineIdx + 1, blockEnd, { resetLines });
      for (let i = 0; i < tail.length; i++) {
        out[lineIdx + 1 - blockStart + i] = tail[i];
      }
    }

    dispatchBlockEdit(view, state.doc, blockStart, blockEnd, out, {
      lineIdx,
      col: 0,
    });
    return true;
  }

  // Non-empty list item → split at cursor and insert a tight continuation item.
  const before = line.text.slice(0, col);
  const after = line.text.slice(col);

  const nextPrefix =
    parsed.kind === 'task'
      ? `${parsed.indent}${parsed.marker} [ ] `
      : parsed.kind === 'ordered'
        ? `${parsed.indent}${(parsed.orderNum ?? 1) + 1}${parsed.orderDelim} `
        : `${parsed.indent}${parsed.marker} `;

  const updated = docLines.slice();
  updated.splice(lineIdx, 1, before, `${nextPrefix}${after}`);

  const newBlockEnd = blockEnd + 1;
  const renumbered = renumberListBlock(updated, blockStart, newBlockEnd);
  const newLineText = renumbered[lineIdx + 1 - blockStart];
  const newLineParsed = parseListLine(newLineText);
  const targetCol = newLineParsed ? newLineParsed.contentOffset : nextPrefix.length;

  dispatchBlockEdit(view, state.doc, blockStart, blockEnd, renumbered, {
    lineIdx: lineIdx + 1,
    col: targetCol,
  });
  return true;
}

// ============================================================================
// Command 2: Tab / Shift-Tab (indent / outdent whole list line(s) + renumber)
// ============================================================================

export function handleListTab(view: EditorView): boolean {
  return indentOrOutdentList(view, 'indent');
}

export function handleListShiftTab(view: EditorView): boolean {
  return indentOrOutdentList(view, 'outdent');
}

function indentOrOutdentList(view: EditorView, direction: 'indent' | 'outdent'): boolean {
  if (view.composing) return false;
  const { state } = view;
  if (completionStatus(state) === 'active') return false;

  const sel = state.selection.main;
  const fromLine = state.doc.lineAt(sel.from);
  const toLine = state.doc.lineAt(sel.to);
  const startIdx = fromLine.number - 1;
  const endIdx = toLine.number - 1;
  const docLines = state.doc.toString().split('\n');

  // Only handle if at least one selected line (outside code blocks) is a list item.
  const selectedListIndices: number[] = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const lineStartPos = state.doc.line(i + 1).from;
    if (isInsideCodeBlock(view, lineStartPos)) continue;
    if (parseListLine(docLines[i]) !== null) selectedListIndices.push(i);
  }
  if (selectedListIndices.length === 0) return false;

  const [blockStart, blockEnd] = findListBlockBounds(docLines, startIdx, endIdx);
  const updated = docLines.slice();
  const resetLines = new Set<number>();

  // Track cursor anchor/head relative to line start & content start so cursor
  // stays pinned to the exact character after indent + renumbering.
  const anchorLineObj = state.doc.lineAt(sel.anchor);
  const headLineObj = state.doc.lineAt(sel.head);
  const anchorLineIdx = anchorLineObj.number - 1;
  const headLineIdx = headLineObj.number - 1;
  const anchorOldCol = sel.anchor - anchorLineObj.from;
  const headOldCol = sel.head - headLineObj.from;
  const anchorOldParsed = parseListLine(docLines[anchorLineIdx]);
  const headOldParsed = parseListLine(docLines[headLineIdx]);

  if (direction === 'indent') {
    const firstListIdx = selectedListIndices[0];
    const firstParsed = parseListLine(docLines[firstListIdx])!;
    const addition = computeIndentAddition(docLines, blockStart, firstListIdx, firstParsed);

    // If the first selected line was #1 of its ordered level, its remaining
    // sibling after the selection should reset to 1.
    if (isFirstInOrderedLevel(docLines, blockStart, firstListIdx, firstParsed)) {
      const nextSib = findNextSiblingIndex(docLines, blockEnd, endIdx, firstParsed.indentWidth);
      if (nextSib !== null) resetLines.add(nextSib);
    }

    for (const idx of selectedListIndices) {
      const p = parseListLine(updated[idx])!;
      const oldIndentWidth = p.indentWidth;
      updated[idx] = `${addition}${updated[idx]}`;
      const newParsed = parseListLine(updated[idx])!;

      // If this is an ordered item moving into a deeper level that has no
      // preceding sibling at the new indent, start the new sublist at 1.
      if (newParsed.kind === 'ordered') {
        const isNewSublistStart = isFirstInOrderedLevel(updated, blockStart, idx, newParsed);
        if (isNewSublistStart) {
          resetLines.add(idx);
        }
      }
      // If a deeper ordered sibling below was previously under a different parent,
      // renumberListBlock will naturally keep it consistent.
      void oldIndentWidth;
    }
  } else {
    // Outdent: check if the first list line is already at column 0.
    const firstListIdx = selectedListIndices[0];
    const firstParsed = parseListLine(docLines[firstListIdx])!;
    if (firstParsed.indentWidth === 0) {
      // Already top-level: consume Shift-Tab so focus does not escape the editor.
      return true;
    }

    const targetFirstIndent = computeOutdentIndent(docLines, blockStart, firstListIdx, firstParsed);
    const removedWidth = firstParsed.indentWidth - indentColumnWidth(targetFirstIndent);

    if (isFirstInOrderedLevel(docLines, blockStart, firstListIdx, firstParsed)) {
      const nextSib = findNextSiblingIndex(docLines, blockEnd, endIdx, firstParsed.indentWidth);
      if (nextSib !== null) resetLines.add(nextSib);
    }

    for (const idx of selectedListIndices) {
      const p = parseListLine(updated[idx])!;
      if (idx === firstListIdx) {
        updated[idx] = `${targetFirstIndent}${updated[idx].slice(p.indent.length)}`;
      } else {
        // Preserve relative nesting for multi-line selections by removing up to
        // `removedWidth` columns from each selected descendant line.
        const nextIndent = stripIndentColumns(p.indent, removedWidth);
        updated[idx] = `${nextIndent}${updated[idx].slice(p.indent.length)}`;
      }
      const newParsed = parseListLine(updated[idx])!;
      if (newParsed.kind === 'ordered' && isFirstInOrderedLevel(updated, blockStart, idx, newParsed)) {
        resetLines.add(idx);
      }
    }
  }

  const renumbered = renumberListBlock(updated, blockStart, blockEnd, { resetLines });

  const mapCol = (lineIdx: number, oldCol: number, oldParsed: ParsedListLine | null): number => {
    if (!oldParsed) return oldCol;
    const newLine = renumbered[lineIdx - blockStart];
    const newParsed = parseListLine(newLine);
    if (!newParsed) return oldCol;
    const delta = newParsed.contentOffset - oldParsed.contentOffset;
    if (oldCol >= oldParsed.contentOffset) {
      return Math.max(newParsed.contentOffset, oldCol + delta);
    }
    return Math.max(0, Math.min(oldCol + (newParsed.indent.length - oldParsed.indent.length), newLine.length));
  };

  const anchorCol = mapCol(anchorLineIdx, anchorOldCol, anchorOldParsed);
  const headCol = mapCol(headLineIdx, headOldCol, headOldParsed);

  dispatchBlockEdit(
    view,
    state.doc,
    blockStart,
    blockEnd,
    renumbered,
    { lineIdx: anchorLineIdx, col: anchorCol },
    sel.empty ? undefined : { lineIdx: headLineIdx, col: headCol },
  );
  return true;
}

/** Remove up to `cols` visual columns of leading whitespace from `indent`. */
function stripIndentColumns(indent: string, cols: number): string {
  let remaining = cols;
  let col = 0;
  let i = 0;
  while (i < indent.length && remaining > 0) {
    if (indent[i] === '\t') {
      const tabWidth = 4 - (col % 4);
      if (tabWidth > remaining) {
        // Expand partial tab into remaining spaces so relative column offset is preserved.
        return ' '.repeat(tabWidth - remaining) + indent.slice(i + 1);
      }
      remaining -= tabWidth;
      col += tabWidth;
      i++;
    } else {
      remaining -= 1;
      col += 1;
      i++;
    }
  }
  return indent.slice(i);
}

// ============================================================================
// Command 3: Backspace at list content start (outdent or remove list prefix)
// ============================================================================

export function handleListBackspace(view: EditorView): boolean {
  if (view.composing) return false;
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty) return false;

  const pos = sel.from;
  if (isInsideCodeBlock(view, pos)) return false;

  const line = state.doc.lineAt(pos);
  const parsed = parseListLine(line.text);
  if (!parsed) return false;

  const col = pos - line.from;
  // Only intercept when cursor is right at the start of the item's content.
  if (col !== parsed.contentOffset) return false;

  const docLines = state.doc.toString().split('\n');
  const lineIdx = line.number - 1;
  const [blockStart, blockEnd] = findListBlockBounds(docLines, lineIdx, lineIdx);
  const resetLines = new Set<number>();

  if (parsed.indentWidth > 0) {
    // Indented list item → outdent one level, keeping cursor at content start.
    const nextIndent = computeOutdentIndent(docLines, blockStart, lineIdx, parsed);
    if (isFirstInOrderedLevel(docLines, blockStart, lineIdx, parsed)) {
      const nextSib = findNextSiblingIndex(docLines, blockEnd, lineIdx, parsed.indentWidth);
      if (nextSib !== null) resetLines.add(nextSib);
    }

    const updated = docLines.slice();
    updated[lineIdx] = `${nextIndent}${line.text.slice(parsed.indent.length)}`;
    const newParsed = parseListLine(updated[lineIdx]);
    if (newParsed && isFirstInOrderedLevel(updated, blockStart, lineIdx, newParsed)) {
      resetLines.add(lineIdx);
    }
    const renumbered = renumberListBlock(updated, blockStart, blockEnd, { resetLines });
    const finalParsed = parseListLine(renumbered[lineIdx - blockStart]);

    dispatchBlockEdit(view, state.doc, blockStart, blockEnd, renumbered, {
      lineIdx,
      col: finalParsed ? finalParsed.contentOffset : 0,
    });
    return true;
  }

  // Top-level list item → strip the entire list marker in one keystroke.
  const updated = docLines.slice();
  updated[lineIdx] = parsed.content;

  if (isFirstInOrderedLevel(docLines, blockStart, lineIdx, parsed)) {
    const nextSib = findNextSiblingIndex(docLines, blockEnd, lineIdx, parsed.indentWidth);
    if (nextSib !== null) resetLines.add(nextSib);
  }

  const out = updated.slice(blockStart, blockEnd + 1);
  if (lineIdx + 1 <= blockEnd) {
    const tail = renumberListBlock(updated, lineIdx + 1, blockEnd, { resetLines });
    for (let i = 0; i < tail.length; i++) {
      out[lineIdx + 1 - blockStart + i] = tail[i];
    }
  }

  dispatchBlockEdit(view, state.doc, blockStart, blockEnd, out, {
    lineIdx,
    col: 0,
  });
  return true;
}

// ============================================================================
// Command 4: Smart Home / Cmd+Left (stop at content start before physical line start)
// ============================================================================

function makeSmartHomeHandler(extend: boolean): (view: EditorView) => boolean {
  return (view) => {
    if (view.composing) return false;
    const { state } = view;
    const sel = state.selection.main;
    if (isInsideCodeBlock(view, sel.head)) return false;

    const line = state.doc.lineAt(sel.head);
    const parsed = parseListLine(line.text);
    if (!parsed) return false;

    const contentStart = line.from + parsed.contentOffset;

    // On wrapped lines, only intercept when the default line-boundary jump
    // would land at the physical line start (meaning the caret is on the first
    // visual line of the list item). On subsequent wrapped visual lines, let
    // CM6 jump to the visual line start as usual.
    const defaultTarget = view.moveToLineBoundary(sel, false);
    if (defaultTarget.head > line.from) return false;

    let targetPos: number;
    if (sel.head > contentStart) {
      targetPos = contentStart;
    } else if (sel.head > line.from) {
      targetPos = line.from;
    } else {
      return false;
    }

    view.dispatch({
      selection: extend
        ? EditorSelection.range(sel.anchor, targetPos)
        : EditorSelection.cursor(targetPos),
      scrollIntoView: true,
    });
    return true;
  };
}

/**
 * CodeMirror 6 extension providing ergonomic Markdown list editing:
 * - Tight `Enter` continuation for bullet, ordered, and task lists, with
 *   empty-item outdent/exit and automatic ordered list renumbering.
 * - `Tab` / `Shift-Tab` whole-line indent & outdent from anywhere in a list
 *   item, using CommonMark-valid indent widths (e.g. 3 spaces under `1. `)
 *   and renumbering affected ordered lists in one atomic undo step.
 * - `Backspace` at item content start outdents one level or strips the marker.
 * - Smart `Home` / `Cmd+Left` lands on item content start before physical line
 *   start so local-reveal does not jolt the line when jumping to line start.
 */
export function listEditing(): Extension {
  return Prec.highest(
    keymap.of([
      { key: 'Enter', run: handleListEnter },
      { key: 'Tab', run: handleListTab, shift: handleListShiftTab },
      { key: 'Backspace', run: handleListBackspace },
      {
        key: 'Home',
        run: makeSmartHomeHandler(false),
        shift: makeSmartHomeHandler(true),
      },
      {
        mac: 'Cmd-ArrowLeft',
        run: makeSmartHomeHandler(false),
        shift: makeSmartHomeHandler(true),
      },
      {
        mac: 'Ctrl-a',
        run: makeSmartHomeHandler(false),
      },
    ]),
  );
}
