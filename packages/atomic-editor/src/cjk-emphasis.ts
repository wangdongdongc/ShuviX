import { tags } from '@lezer/highlight';
import {
  parser as baseMarkdownParser,
  type DelimiterType,
  type InlineContext,
  type MarkdownConfig,
} from '@lezer/markdown';

// CJK-friendly emphasis (`*`/`**`/`_`/`__`) and GFM strikethrough (`~~`) for
// `@lezer/markdown`, implementing the markdown-cjk-friendly specification
// (https://github.com/tats-u/markdown-cjk-friendly/blob/main/specification.md)
// so live preview agrees with the chat renderer (`remark-cjk-friendly`).
//
// Why this is needed: strict CommonMark forbids a closing `**` (or opening
// `**`) when the inner adjacent character is Unicode punctuation (e.g. `）`,
// `」`, `。`) and the outer adjacent character is a non-space, non-punctuation
// character (e.g. a Chinese/Japanese/Korean character like `的`). Because CJK
// prose does not separate words with spaces, patterns like
// `在**完全禁止（UID \`10235\`）**的容器中` fail to render as bold under stock
// `@lezer/markdown`.
//
// Self-contained (zero extra dependencies beyond `@lezer/markdown` and
// `@lezer/highlight`): character classification matches
// `micromark-extension-cjk-friendly-util` across Unicode.

const CAT_WHITESPACE = 1;
const CAT_PUNCT = 2;
const CAT_CJK = 4;
const CAT_IVS = 8;
const CAT_NON_EMOJI_VS = 16;
const CAT_CJK_PUNCT = CAT_CJK | CAT_PUNCT;
const CAT_SPACE_OR_PUNCT = CAT_WHITESPACE | CAT_PUNCT;
const CAT_CJK_OR_IVS = CAT_CJK | CAT_IVS;

const UNICODE_WHITESPACE_RE = /\s/;
const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;

// Sorted inclusive `[start, end]` ranges of CJK code points (East Asian Width
// Fullwidth / Halfwidth / Wide minus Emoji_Presentation, plus Hangul neutral
// code points), matching `micromark-extension-cjk-friendly-util`.
// Note: U+3000 (ideographic space) is excluded because it is whitespace.
const CJK_RANGES: readonly number[] = [
  0x1100, 0x11ff, 0x20a9, 0x20a9, 0x2329, 0x232a, 0x2630, 0x2637, 0x268a,
  0x268f, 0x2e80, 0x2e99, 0x2e9b, 0x2ef3, 0x2f00, 0x2fd5, 0x2ff0, 0x2fff,
  0x3001, 0x303e, 0x3041, 0x3096, 0x3099, 0x30ff, 0x3105, 0x312f, 0x3131,
  0x318e, 0x3190, 0x31e5, 0x31ef, 0x321e, 0x3220, 0x3247, 0x3250, 0xa48c,
  0xa490, 0xa4c6, 0xa960, 0xa97c, 0xac00, 0xd7a3, 0xd7b0, 0xd7c6, 0xd7cb,
  0xd7fb, 0xf900, 0xfaff, 0xfe10, 0xfe19, 0xfe30, 0xfe52, 0xfe54, 0xfe66,
  0xfe68, 0xfe6b, 0xff01, 0xffbe, 0xffc2, 0xffc7, 0xffca, 0xffcf, 0xffd2,
  0xffd7, 0xffda, 0xffdc, 0xffe0, 0xffe6, 0xffe8, 0xffee, 0x16fe0, 0x16fe4,
  0x16ff0, 0x16ff6, 0x17000, 0x18cda, 0x18cff, 0x18d20, 0x18d80, 0x18df2,
  0x18e00, 0x19191, 0x191a0, 0x191d2, 0x1aff0, 0x1aff3, 0x1aff5, 0x1affb,
  0x1affd, 0x1affe, 0x1b000, 0x1b128, 0x1b132, 0x1b132, 0x1b150, 0x1b152,
  0x1b155, 0x1b155, 0x1b164, 0x1b168, 0x1b170, 0x1b2fb, 0x1d300, 0x1d356,
  0x1d360, 0x1d376, 0x1f1ae, 0x1f1ae, 0x1f200, 0x1f200, 0x1f202, 0x1f202,
  0x1f210, 0x1f219, 0x1f21b, 0x1f22e, 0x1f230, 0x1f231, 0x1f237, 0x1f237,
  0x1f23b, 0x1f23b, 0x1f240, 0x1f248, 0x1f260, 0x1f265, 0x1f6d9, 0x1f6d9,
  0x1f7da, 0x1f7da, 0x1fa8b, 0x1fa8d, 0x1facc, 0x1facc, 0x1fadd, 0x1fadd,
  0x1faeb, 0x1faeb, 0x1faf9, 0x1fafa, 0x20000, 0x2fffd, 0x30000, 0x3fffd,
];

function isCjkCodePoint(code: number): boolean {
  if (code < 0x1100 || code > 0x3fffd) return false;
  // Hot path: CJK Unified Ideographs (U+4E00..U+9FFF) and Fullwidth ASCII
  // punctuation/forms sit inside the largest ranges.
  if (code >= 0x3250 && code <= 0xa48c) return true;
  if (code >= 0xff01 && code <= 0xffbe) return true;

  let lo = 0;
  let hi = (CJK_RANGES.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = CJK_RANGES[mid * 2];
    const end = CJK_RANGES[mid * 2 + 1];
    if (code < start) {
      hi = mid - 1;
    } else if (code > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isIvsCodePoint(code: number): boolean {
  return code >= 0xe0100 && code <= 0xe01ef;
}

function isNonEmojiGeneralUseVS(code: number): boolean {
  return code >= 0xfe00 && code <= 0xfe0e;
}

/** Curly quotes followed by VS2 (U+FE01) are explicit fullwidth CJK quotes. */
function isCjkAmbiguousPunctuation(main: number, vs: number): boolean {
  return (
    vs === 0xfe01 &&
    (main === 0x2018 || main === 0x2019 || main === 0x201c || main === 0x201d)
  );
}

function classifyCodePoint(code: number): number {
  if (code < 0) return CAT_WHITESPACE;
  const ch = String.fromCodePoint(code);
  if (UNICODE_WHITESPACE_RE.test(ch)) return CAT_WHITESPACE;
  if (code >= 0x1100) {
    if (isNonEmojiGeneralUseVS(code)) return CAT_NON_EMOJI_VS;
    if (isIvsCodePoint(code)) return CAT_IVS;
  }
  let value = 0;
  if (isCjkCodePoint(code)) value |= CAT_CJK;
  if (UNICODE_PUNCT_RE.test(ch)) value |= CAT_PUNCT;
  return value;
}

const isUnicodeWhitespace = (cat: number): boolean =>
  (cat & CAT_WHITESPACE) !== 0;
const isNonCjkPunctuation = (cat: number): boolean =>
  (cat & CAT_CJK_PUNCT) === CAT_PUNCT;
const isCjk = (cat: number): boolean => (cat & CAT_CJK) !== 0;
const isIvs = (cat: number): boolean => cat === CAT_IVS;
const isCjkOrIvs = (cat: number): boolean => (cat & CAT_CJK_OR_IVS) !== 0;
const isSpaceOrPunctuation = (cat: number): boolean =>
  (cat & CAT_SPACE_OR_PUNCT) !== 0;

function codePointBefore(
  cx: InlineContext,
  pos: number,
): { code: number; width: number } {
  if (pos <= cx.offset) return { code: -1, width: 0 };
  const low = cx.char(pos - 1);
  if (low >= 0xdc00 && low <= 0xdfff && pos - 2 >= cx.offset) {
    const high = cx.char(pos - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return {
        code: ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000,
        width: 2,
      };
    }
  }
  return { code: low, width: 1 };
}

function codePointAfter(cx: InlineContext, pos: number): number {
  if (pos >= cx.end) return -1;
  const high = cx.char(pos);
  if (high >= 0xd800 && high <= 0xdbff && pos + 1 < cx.end) {
    const low = cx.char(pos + 1);
    if (low >= 0xdc00 && low <= 0xdfff) {
      return ((high - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
    }
  }
  return high;
}

function classifyPreceding(
  cx: InlineContext,
  pos: number,
  prev: { code: number; width: number },
  before: number,
): number {
  if (before !== CAT_NON_EMOJI_VS) return before;
  const twoPrev = codePointBefore(cx, pos - prev.width);
  if (twoPrev.code < 0) return before;
  const twoBefore = classifyCodePoint(twoPrev.code);
  if (isUnicodeWhitespace(twoBefore)) return before;
  if (isCjkAmbiguousPunctuation(twoPrev.code, prev.code)) return CAT_CJK_PUNCT;
  return twoBefore & ~CAT_IVS;
}

/** True when the character at `pos` is preceded by an odd number of backslashes. */
function isEscaped(cx: InlineContext, pos: number): boolean {
  let slashes = 0;
  for (let i = pos - 1; i >= cx.offset && cx.char(i) === 92 /* '\\' */; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

// `@lezer/markdown`'s `resolveMarkers` uses reference identity against its
// internal `EmphasisAsterisk` / `EmphasisUnderscore` delimiter types to apply
// CommonMark's multi-char (`*` / `**` / `***`) and rule-of-3 matching.
// Capture those exact instances once via the public `getDelimiterAt` API so
// our replacement `Emphasis` parser plugs directly into the built-in resolver.
function captureEmphasisDelimiters(): {
  asterisk: DelimiterType;
  underscore: DelimiterType;
} {
  let asterisk: DelimiterType | null = null;
  let underscore: DelimiterType | null = null;
  const probe = baseMarkdownParser.configure({
    parseInline: [
      {
        name: 'CaptureEmphasisDelims',
        before: 'Emphasis',
        parse(cx, next) {
          if (next === 97 /* 'a' */) {
            asterisk = cx.getDelimiterAt(0)?.type ?? null;
          } else if (next === 98 /* 'b' */) {
            underscore = cx.getDelimiterAt(1)?.type ?? null;
          }
          return -1;
        },
      },
    ],
  });
  probe.parseInline('*a_b', 0);
  return {
    asterisk: asterisk ?? { resolve: 'Emphasis', mark: 'EmphasisMark' },
    underscore: underscore ?? { resolve: 'Emphasis', mark: 'EmphasisMark' },
  };
}

const EMPHASIS_DELIMS = captureEmphasisDelimiters();
const STRIKETHROUGH_DELIM: DelimiterType = {
  resolve: 'Strikethrough',
  mark: 'StrikethroughMark',
};

/**
 * `@lezer/markdown` extension that replaces `Emphasis` (`*` / `_`) and GFM
 * `Strikethrough` (`~~`) inline delimiter flanking checks with the
 * `markdown-cjk-friendly` rules.
 */
export const cjkFriendlyMarkdownSyntax: MarkdownConfig = {
  defineNodes: [
    {
      name: 'Strikethrough',
      style: { 'Strikethrough/...': tags.strikethrough },
    },
    {
      name: 'StrikethroughMark',
      style: tags.processingInstruction,
    },
  ],
  parseInline: [
    {
      name: 'Emphasis',
      parse(cx, next, start) {
        if (next !== 42 /* '*' */ && next !== 95 /* '_' */) return -1;
        let pos = start + 1;
        while (cx.char(pos) === next) pos++;

        const prev = codePointBefore(cx, start);
        const before = classifyCodePoint(prev.code);
        const beforePrimary = classifyPreceding(cx, start, prev, before);
        const afterCode = codePointAfter(cx, pos);
        const after = classifyCodePoint(afterCode);

        const beforeNonCjkPunct = isNonCjkPunctuation(beforePrimary);
        const beforeCoreMarker = prev.code === 42 || prev.code === 95;
        const beforeSpaceOrNonCjkPunct =
          beforeNonCjkPunct ||
          isUnicodeWhitespace(beforePrimary) ||
          beforeCoreMarker;

        const afterNonCjkPunct = isNonCjkPunctuation(after);
        const afterCoreMarker = afterCode === 42 || afterCode === 95;
        const afterSpaceOrNonCjkPunct =
          afterNonCjkPunct || isUnicodeWhitespace(after) || afterCoreMarker;

        const beforeCjkOrIvs = isCjkOrIvs(beforePrimary);

        const open =
          !afterSpaceOrNonCjkPunct ||
          (afterNonCjkPunct && (beforeSpaceOrNonCjkPunct || beforeCjkOrIvs)) ||
          afterCode === 126 /* '~' */;
        const close =
          !beforeSpaceOrNonCjkPunct ||
          (beforeNonCjkPunct && (afterSpaceOrNonCjkPunct || isCjk(after))) ||
          prev.code === 126 /* '~' */;

        const canOpen =
          next === 42
            ? open
            : open && (isSpaceOrPunctuation(beforePrimary) || !close);
        const canClose =
          next === 42
            ? close
            : close && (isSpaceOrPunctuation(after) || !open);

        return cx.addDelimiter(
          next === 95 ? EMPHASIS_DELIMS.underscore : EMPHASIS_DELIMS.asterisk,
          start,
          pos,
          canOpen,
          canClose,
        );
      },
    },
    {
      name: 'Strikethrough',
      after: 'Emphasis',
      parse(cx, next, pos) {
        if (
          next !== 126 /* '~' */ ||
          cx.char(pos + 1) !== 126 ||
          cx.char(pos + 2) === 126 ||
          (pos > cx.offset &&
            cx.char(pos - 1) === 126 &&
            !isEscaped(cx, pos - 1))
        ) {
          return -1;
        }

        const prev = codePointBefore(cx, pos);
        const before = classifyCodePoint(prev.code);
        const beforePrimary = classifyPreceding(cx, pos, prev, before);
        const afterCode = codePointAfter(cx, pos + 2);
        const after = classifyCodePoint(afterCode);

        const beforeNonCjkPunct = isNonCjkPunctuation(beforePrimary);
        const beforeSpaceOrNonCjkPunct =
          beforeNonCjkPunct || isUnicodeWhitespace(beforePrimary);
        const afterNonCjkPunct = isNonCjkPunctuation(after);
        const afterSpaceOrNonCjkPunct =
          afterNonCjkPunct || isUnicodeWhitespace(after);
        const beforeCjkOrIvs = isCjk(beforePrimary) || isIvs(before);

        const canOpen =
          !afterSpaceOrNonCjkPunct ||
          (afterNonCjkPunct && (beforeSpaceOrNonCjkPunct || beforeCjkOrIvs));
        const canClose =
          !beforeSpaceOrNonCjkPunct ||
          (beforeNonCjkPunct && (afterSpaceOrNonCjkPunct || isCjk(after)));

        return cx.addDelimiter(
          STRIKETHROUGH_DELIM,
          pos,
          pos + 2,
          canOpen,
          canClose,
        );
      },
    },
  ],
};
