export { AtomicCodeMirrorEditor } from './AtomicCodeMirrorEditor';
export type {
  AtomicCodeMirrorEditorHandle,
  AtomicCodeMirrorEditorProps,
} from './AtomicCodeMirrorEditor';

// Individual extension factories. Exposed so consumers can compose a
// stripped-down editor, bisect regressions, or cherry-pick a single
// feature (tables, inline-preview, image blocks) into a different
// editor setup. The default `AtomicCodeMirrorEditor` is still the
// recommended entry point.
export { inlinePreview } from './inline-preview';
export type { InlinePreviewConfig } from './inline-preview';
export {
  listEditing,
  parseListLine,
  renumberListBlock,
  indentColumnWidth,
  handleListEnter,
  handleListTab,
  handleListShiftTab,
  handleListBackspace,
} from './list-editing';
export type { ParsedListLine } from './list-editing';
export { imageBlocks, refreshImageBlocks } from './image-blocks';
export type { ImageBlocksConfig } from './image-blocks';
export { mermaidBlocks } from './mermaid-blocks';
export { svgBlocks } from './svg-blocks';
export type {
  FigureExportConfig,
  FigureExportHandler,
  FigureExportKind,
  FigureExportRequest,
} from './figure-export';
export { mathBlocks, mathMarkdownSyntax, renderMath, scanMathSpans } from './math-blocks';
export type { MathResult, MathSpan } from './math-blocks';
export { cjkFriendlyMarkdownSyntax } from './cjk-emphasis';
export { commentBlocks } from './comment-blocks';
export { tables, tableContextMenu, tableWikiLinks } from './table-widget';
export type {
  TablesConfig,
  TableMenuItem,
  TableMenuItemId,
  TableMenuRenderer,
  TableWikiLinkConfig,
} from './table-widget';
export { wikiLinks } from './wiki-links';
export type {
  WikiLinkResolvedTarget,
  WikiLinkStatus,
  WikiLinkSuggestion,
  WikiLinksConfig,
} from './wiki-links';
export { atomicEditorTheme, atomicMarkdownSyntax } from './atomic-theme';
export { autoCloseCodeFence, extendEmphasisPair } from './edit-helpers';
