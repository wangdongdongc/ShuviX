import { describe, expect, it } from 'vitest';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { parser as baseMarkdownParser } from '@lezer/markdown';
import type { Tree } from '@lezer/common';
import { cjkFriendlyMarkdownSyntax } from '../cjk-emphasis';
import { mathMarkdownSyntax } from '../math-blocks';
import { cellTokenText, parseCellInline } from '../table-widget';

interface FoundNode {
  name: string;
  from: number;
  to: number;
  text: string;
}

const editorParser = markdown({
  base: markdownLanguage,
  extensions: [mathMarkdownSyntax, cjkFriendlyMarkdownSyntax],
}).language.parser;

const standaloneParser = baseMarkdownParser.configure(cjkFriendlyMarkdownSyntax);

function parseTree(src: string, parser = editorParser): Tree {
  return parser.parse(src);
}

function findNodes(src: string, name: string, parser = editorParser): FoundNode[] {
  const out: FoundNode[] = [];
  parseTree(src, parser).iterate({
    enter(node) {
      if (node.name === name) {
        out.push({
          name: node.name,
          from: node.from,
          to: node.to,
          text: src.slice(node.from, node.to),
        });
      }
    },
  });
  return out;
}

function findDirectChildren(
  src: string,
  parentName: string,
  childName: string,
  parser = editorParser,
): FoundNode[] {
  const out: FoundNode[] = [];
  parseTree(src, parser).iterate({
    enter(node) {
      if (node.name !== parentName) return;
      for (let c = node.node.firstChild; c; c = c.nextSibling) {
        if (c.name === childName) {
          out.push({
            name: c.name,
            from: c.from,
            to: c.to,
            text: src.slice(c.from, c.to),
          });
        }
      }
    },
  });
  return out;
}

function findDescendants(
  src: string,
  parentName: string,
  descendantName: string,
  parser = editorParser,
): FoundNode[] {
  const out: FoundNode[] = [];
  let depth = 0;
  parseTree(src, parser).iterate({
    enter(node) {
      if (depth > 0 && node.name === descendantName) {
        out.push({
          name: node.name,
          from: node.from,
          to: node.to,
          text: src.slice(node.from, node.to),
        });
      }
      if (node.name === parentName) depth++;
    },
    leave(node) {
      if (node.name === parentName) depth--;
    },
  });
  return out;
}

const TYPICAL_SAMPLE =
  '在**完全禁止 `unshare` 等四个系统调用、无 `NET_ADMIN`、非 root（UID `10235`）**的 Pool 2 容器中';

describe('E-01 核心正例 AST 验证（含典型样例与开/闭侧标点）', () => {
  it('典型触发样例产出准确 StrongEmphasis、EmphasisMark 起止偏移与 3 个 InlineCode', () => {
    const strongs = findNodes(TYPICAL_SAMPLE, 'StrongEmphasis');
    const expectedSpan =
      '**完全禁止 `unshare` 等四个系统调用、无 `NET_ADMIN`、非 root（UID `10235`）**';
    const expectedFrom = TYPICAL_SAMPLE.indexOf(expectedSpan);
    const expectedTo = expectedFrom + expectedSpan.length;

    expect(strongs).toEqual([
      {
        name: 'StrongEmphasis',
        from: expectedFrom,
        to: expectedTo,
        text: expectedSpan,
      },
    ]);

    const marks = findDirectChildren(TYPICAL_SAMPLE, 'StrongEmphasis', 'EmphasisMark');
    expect(marks).toEqual([
      { name: 'EmphasisMark', from: expectedFrom, to: expectedFrom + 2, text: '**' },
      { name: 'EmphasisMark', from: expectedTo - 2, to: expectedTo, text: '**' },
    ]);

    const codes = findDescendants(TYPICAL_SAMPLE, 'StrongEmphasis', 'InlineCode');
    expect(codes.map((c) => c.text)).toEqual(['`unshare`', '`NET_ADMIN`', '`10235`']);
  });

  it.each<[string, string, string, string, string]>([
    ['闭侧全角括号 **', '在**测试（注）**后文', 'StrongEmphasis', 'EmphasisMark', '**测试（注）**'],
    ['开侧直角引号 **', '这是**「测试」**文本', 'StrongEmphasis', 'EmphasisMark', '**「测试」**'],
    ['内侧 ASCII 括号 + 外侧 CJK **', '这是**(括号)**后文', 'StrongEmphasis', 'EmphasisMark', '**(括号)**'],
    ['闭侧书名号 *', '这是*《书名》*说明', 'Emphasis', 'EmphasisMark', '*《书名》*'],
    ['开侧直角引号 *', '这是*「斜体」*文本', 'Emphasis', 'EmphasisMark', '*「斜体」*'],
    ['内侧 ASCII 括号 + 外侧 CJK *', '这是*(注)*后文', 'Emphasis', 'EmphasisMark', '*(注)*'],
    ['闭侧全角括号 ~~', '在~~旧版（已废弃）~~后文', 'Strikethrough', 'StrikethroughMark', '~~旧版（已废弃）~~'],
    ['开侧直角引号 ~~', '这是~~「删除」~~文本', 'Strikethrough', 'StrikethroughMark', '~~「删除」~~'],
    ['内侧 ASCII 括号 + 外侧 CJK ~~', '这是~~(旧)~~后文', 'Strikethrough', 'StrikethroughMark', '~~(旧)~~'],
  ])('%s：%s → %s 与标记偏移准确', (_label, src, nodeName, markName, expectedText) => {
    const nodes = findNodes(src, nodeName);
    const expectedFrom = src.indexOf(expectedText);
    const expectedTo = expectedFrom + expectedText.length;
    const markLen = nodeName === 'Emphasis' ? 1 : 2;

    expect(nodes).toEqual([
      { name: nodeName, from: expectedFrom, to: expectedTo, text: expectedText },
    ]);

    const marks = findDirectChildren(src, nodeName, markName);
    expect(marks).toEqual([
      {
        name: markName,
        from: expectedFrom,
        to: expectedFrom + markLen,
        text: expectedText.slice(0, markLen),
      },
      {
        name: markName,
        from: expectedTo - markLen,
        to: expectedTo,
        text: expectedText.slice(-markLen),
      },
    ]);
  });

  it('*** 在 CJK 标点处产出嵌套 Emphasis + StrongEmphasis', () => {
    const src = '在***重要（注）***后文';
    const ems = findNodes(src, 'Emphasis');
    const strongs = findNodes(src, 'StrongEmphasis');
    expect(ems).toHaveLength(1);
    expect(strongs).toHaveLength(1);
    expect(ems[0].text).toBe('***重要（注）***');
    expect(strongs[0].text).toBe('**重要（注）**');
  });
});

describe('E-02 captureEmphasisDelimiters 与 Rule-of-3 守卫', () => {
  it('** 产出 StrongEmphasis（非 Emphasis），* 产出 Emphasis', () => {
    const bold = '**「测试」**';
    expect(findNodes(bold, 'StrongEmphasis')).toHaveLength(1);
    expect(findNodes(bold, 'Emphasis')).toHaveLength(0);

    const italic = '*「测试」*';
    expect(findNodes(italic, 'Emphasis')).toHaveLength(1);
    expect(findNodes(italic, 'StrongEmphasis')).toHaveLength(0);
  });

  it('***「测试」*** 产出嵌套 Emphasis + StrongEmphasis', () => {
    const src = '***「测试」***';
    const ems = findNodes(src, 'Emphasis');
    const strongs = findNodes(src, 'StrongEmphasis');
    expect(ems).toHaveLength(1);
    expect(strongs).toHaveLength(1);
    expect(ems[0].text).toBe('***「测试」***');
    expect(strongs[0].text).toBe('**「测试」**');
  });

  it('__ 与 _ 在行首尾或标点外侧产出 StrongEmphasis / Emphasis', () => {
    expect(findNodes('__「测试」__', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '__「测试」__',
    ]);
    expect(findNodes('__「测试」__', 'Emphasis')).toHaveLength(0);

    expect(findNodes('中文，__（括号）__。', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '__（括号）__',
    ]);

    expect(findNodes('_「测试」_', 'Emphasis').map((n) => n.text)).toEqual(['_「测试」_']);
    expect(findNodes('_「测试」_', 'StrongEmphasis')).toHaveLength(0);

    expect(findNodes('《_书名_》', 'Emphasis').map((n) => n.text)).toEqual(['_书名_']);
  });

  it('混合嵌套：在**外层*「内层」*外层**后文', () => {
    const src = '在**外层*「内层」*外层**后文';
    const strongs = findNodes(src, 'StrongEmphasis');
    const nestedEms = findDescendants(src, 'StrongEmphasis', 'Emphasis');
    expect(strongs.map((n) => n.text)).toEqual(['**外层*「内层」*外层**']);
    expect(nestedEms.map((n) => n.text)).toEqual(['*「内层」*']);
  });

  it('CommonMark Rule-of-3 守卫：foo***bar**baz* 与 foo*bar**baz* 遵循模 3 规则', () => {
    const src1 = 'foo***bar**baz*';
    expect(findNodes(src1, 'Emphasis').map((n) => n.text)).toEqual(['***bar**baz*']);
    expect(findDescendants(src1, 'Emphasis', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '**bar**',
    ]);

    // Rule-of-3: 长度 1 与长度 2 之和为 3（3 的倍数），且各自均非 3 的倍数，不可跨词内强行配对
    const src2 = 'foo*bar**baz*';
    expect(findNodes(src2, 'Emphasis').map((n) => n.text)).toEqual(['*bar**baz*']);
    expect(findNodes(src2, 'StrongEmphasis')).toHaveLength(0);
  });
});

describe('E-03 多脚本与非 BMP / 变体选择符白盒分支', () => {
  it.each<[string, string, string]>([
    ['汉字', '在**测试（注）**后文', '**测试（注）**'],
    ['日文平假名', 'これは**「テスト」**です', '**「テスト」**'],
    ['日文片假名', 'カタカナ**(注)**テスト', '**(注)**'],
    ['韩文音节（直角引号）', '이것은**「테스트」**입니다', '**「테스트」**'],
    ['韩文音节（ASCII 括号）', '한글**(주)**텍스트', '**(주)**'],
    ['韩文 Jamo U+1100', '\u1100**(注)**\u1100', '**(注)**'],
    ['半角片假名 ｱ', 'ｱ**(注)**ｲ', '**(注)**'],
    ['CJK Ext B 非 BMP 𠮷（全角括号）', '𠮷**（注）**𠮷', '**（注）**'],
    ['CJK Ext B 非 BMP 𠮷（ASCII 括号）', '𠮷**(注)**𠮷', '**(注)**'],
    ['IVS 变体选择符 U+E0100', '葛\u{E0100}**(注)**后文', '**(注)**'],
  ])('%s：%s → StrongEmphasis', (_label, src, expectedSpan) => {
    const strongs = findNodes(src, 'StrongEmphasis');
    expect(strongs).toHaveLength(1);
    expect(strongs[0].text).toBe(expectedSpan);
  });

  it('段落非零偏移：第 2 段段首/段尾非 BMP 代理对偏移计算正确', () => {
    const src = '第一段普通文本\n\n𠮷**（注）**𠮷';
    const expectedSpan = '**（注）**';
    const expectedFrom = src.indexOf(expectedSpan);
    const expectedTo = expectedFrom + expectedSpan.length;

    const strongs = findNodes(src, 'StrongEmphasis');
    expect(strongs).toEqual([
      { name: 'StrongEmphasis', from: expectedFrom, to: expectedTo, text: expectedSpan },
    ]);
    const marks = findDirectChildren(src, 'StrongEmphasis', 'EmphasisMark');
    expect(marks).toEqual([
      { name: 'EmphasisMark', from: expectedFrom, to: expectedFrom + 2, text: '**' },
      { name: 'EmphasisMark', from: expectedTo - 2, to: expectedTo, text: '**' },
    ]);
  });

  it('全角弯引号 SVS（U+FE01）成粗体，无 VS 对照不成粗体', () => {
    expect(findNodes('**测试”\uFE01**bar', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '**测试”\uFE01**',
    ]);
    expect(findNodes('**测试”**bar', 'StrongEmphasis')).toHaveLength(0);
  });

  it('排除表情变体选择符 U+FE0F：不穿透 U+FE0F（与 U+FE0E 穿透行为对照）', () => {
    // 开侧对照：`U+FE0F` 不属于 CAT_NON_EMOJI_VS (0xFE00..0xFE0E)，不会穿透为前面的 `！`，
    // 因此后接 ASCII `(` 时开定界符不能开启；而 `U+FE0E` 会穿透为 `！`（CJK 标点）并开启粗体。
    expect(findNodes('！\uFE0F**(注)**测试', 'StrongEmphasis')).toHaveLength(0);
    expect(findNodes('！\uFE0E**(注)**测试', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '**(注)**',
    ]);

    // 闭侧对照：`U+FE0F` 不穿透为 ASCII `!`（本身为普通 Mn 字符），故闭 `**` 可闭合；
    // 而 `U+FE0E` 穿透为 ASCII `!`（非 CJK 标点），紧邻拉丁 `bar` 时阻止闭合。
    expect(findNodes('**测试!\uFE0F**bar', 'StrongEmphasis').map((n) => n.text)).toEqual([
      '**测试!\uFE0F**',
    ]);
    expect(findNodes('**测试!\uFE0E**bar', 'StrongEmphasis')).toHaveLength(0);
  });
});

describe('E-04 负面边界与 Strikethrough 转义/长度白盒分支', () => {
  it.each<[string, string]>([
    ['内侧 ASCII 空白 **', '在** 文字 **中'],
    ['内侧全角空格 U+3000 **', '在**　文字　**中'],
    ['内侧 ASCII 空白 ~~', '~~ 文本 ~~'],
    ['内侧全角空格 U+3000 ~~', '~~　文本　~~'],
    ['非 CJK 词 + ASCII 括号 **', 'foo**(bar)**baz'],
    ['非 CJK 词 + ASCII 括号 ~~', 'foo~~(bar)~~baz'],
    ['词内下划线 ASCII', 'foo_bar_baz'],
    ['词内下划线中文', '中文_测试_中文'],
    ['词内双下划线中文 + 括号', '中文__（括号）__中文'],
    ['三波浪线', '~~~文本~~~'],
    ['四波浪线', '~~~~文本~~~~'],
    ['双反斜杠后三波浪线（~ 未被转义）', '\\\\~~~文本~~'],
    ['转义星号', '这是\\*\\*「测试」\\*\\*文本'],
    ['转义波浪线', '这是\\~\\~「测试」\\~\\~文本'],
    ['行内代码内', '`在**测试（注）**中`'],
    ['围栏代码块内', '```\n在**测试（注）**中\n```'],
  ])('%s 不触发 StrongEmphasis / Emphasis / Strikethrough', (_label, src) => {
    expect(findNodes(src, 'StrongEmphasis')).toHaveLength(0);
    expect(findNodes(src, 'Emphasis')).toHaveLength(0);
    expect(findNodes(src, 'Strikethrough')).toHaveLength(0);
  });

  it('前导被转义的 ~ 后紧跟合法 ~~（\\~~~「文本」~~）触发 Strikethrough', () => {
    const src = '\\~~~「文本」~~';
    const strikes = findNodes(src, 'Strikethrough');
    expect(strikes).toEqual([
      { name: 'Strikethrough', from: 2, to: src.length, text: '~~「文本」~~' },
    ]);
    const marks = findDirectChildren(src, 'Strikethrough', 'StrikethroughMark');
    expect(marks).toEqual([
      { name: 'StrikethroughMark', from: 2, to: 4, text: '~~' },
      { name: 'StrikethroughMark', from: src.length - 2, to: src.length, text: '~~' },
    ]);
  });
});

describe('E-05 与 mathMarkdownSyntax 解析期协作', () => {
  it.each<[string, string[]]>([
    ['$a * b$', ['$a * b$']],
    ['$a_1$ 和 $b_2$', ['$a_1$', '$b_2$']],
    ['$x**（注）**y$', ['$x**（注）**y$']],
  ])('公式内部 %s 仅产出 InlineMath，不产出 Emphasis / StrongEmphasis', (src, expectedMath) => {
    expect(findNodes(src, 'InlineMath').map((n) => n.text)).toEqual(expectedMath);
    expect(findNodes(src, 'Emphasis')).toHaveLength(0);
    expect(findNodes(src, 'StrongEmphasis')).toHaveLength(0);
  });

  it.each<[string, string]>([
    ['在**公式（$x^2$）**后文', '**公式（$x^2$）**'],
    ['在**$x^2$**后文', '**$x^2$**'],
  ])('%s 产出 StrongEmphasis 包裹 InlineMath', (src, expectedStrong) => {
    expect(findNodes(src, 'StrongEmphasis').map((n) => n.text)).toEqual([expectedStrong]);
    expect(findDescendants(src, 'StrongEmphasis', 'InlineMath').map((n) => n.text)).toEqual([
      '$x^2$',
    ]);
  });
});

describe('E-06 独立挂载 baseMarkdownParser 兼容（无 GFM）', () => {
  it('baseMarkdownParser.configure(cjkFriendlyMarkdownSyntax) 可解析 CJK 删除线', () => {
    const src = '这是~~「删除」~~文本';
    const strikes = findNodes(src, 'Strikethrough', standaloneParser);
    expect(strikes).toEqual([
      { name: 'Strikethrough', from: 2, to: 10, text: '~~「删除」~~' },
    ]);
    const marks = findDirectChildren(src, 'Strikethrough', 'StrikethroughMark', standaloneParser);
    expect(marks.map((m) => m.text)).toEqual(['~~', '~~']);
  });
});

describe('E-07 表格单元格 parseCellInline 同步验证', () => {
  it('典型触发样例（含行内代码）产出准确 CellToken[] 且还原原文', () => {
    const tokens = parseCellInline(TYPICAL_SAMPLE);
    expect(tokens).toEqual([
      { type: 'text', text: '在' },
      {
        type: 'strong',
        delim: '**',
        children: [
          { type: 'text', text: '完全禁止 ' },
          { type: 'code', fence: '`', text: 'unshare' },
          { type: 'text', text: ' 等四个系统调用、无 ' },
          { type: 'code', fence: '`', text: 'NET_ADMIN' },
          { type: 'text', text: '、非 root（UID ' },
          { type: 'code', fence: '`', text: '10235' },
          { type: 'text', text: '）' },
        ],
      },
      { type: 'text', text: '的 Pool 2 容器中' },
    ]);
    expect(cellTokenText(tokens)).toBe(TYPICAL_SAMPLE);
  });

  it('开/闭侧 CJK 标点加粗、斜体、删除线与嵌套强调', () => {
    const cases: Array<[string, ReturnType<typeof parseCellInline>]> = [
      [
        '这是**「测试」**文本',
        [
          { type: 'text', text: '这是' },
          { type: 'strong', delim: '**', children: [{ type: 'text', text: '「测试」' }] },
          { type: 'text', text: '文本' },
        ],
      ],
      [
        '在**测试（注）**后文',
        [
          { type: 'text', text: '在' },
          { type: 'strong', delim: '**', children: [{ type: 'text', text: '测试（注）' }] },
          { type: 'text', text: '后文' },
        ],
      ],
      [
        '这是*《书名》*说明',
        [
          { type: 'text', text: '这是' },
          { type: 'em', delim: '*', children: [{ type: 'text', text: '《书名》' }] },
          { type: 'text', text: '说明' },
        ],
      ],
      [
        '在~~旧版（已废弃）~~后文',
        [
          { type: 'text', text: '在' },
          { type: 'strike', children: [{ type: 'text', text: '旧版（已废弃）' }] },
          { type: 'text', text: '后文' },
        ],
      ],
      [
        '在**外层（含*「斜体」*）**后文',
        [
          { type: 'text', text: '在' },
          {
            type: 'strong',
            delim: '**',
            children: [
              { type: 'text', text: '外层（含' },
              { type: 'em', delim: '*', children: [{ type: 'text', text: '「斜体」' }] },
              { type: 'text', text: '）' },
            ],
          },
          { type: 'text', text: '后文' },
        ],
      ],
      [
        '在**~~（旧）~~**后文',
        [
          { type: 'text', text: '在' },
          {
            type: 'strong',
            delim: '**',
            children: [{ type: 'strike', children: [{ type: 'text', text: '（旧）' }] }],
          },
          { type: 'text', text: '后文' },
        ],
      ],
    ];

    for (const [raw, expected] of cases) {
      const tokens = parseCellInline(raw);
      expect(tokens).toEqual(expected);
      expect(cellTokenText(tokens)).toBe(raw);
    }
  });

  it('负面样例保持纯文本且还原原文', () => {
    for (const raw of ['foo**(bar)**baz', '** 空白 **', '~~~非删除~~~']) {
      const tokens = parseCellInline(raw);
      expect(tokens).toEqual([{ type: 'text', text: raw }]);
      expect(cellTokenText(tokens)).toBe(raw);
    }
  });

  it('含 wiki-link 的 CJK 加粗正确产出 wikiLink + strong 且还原原文', () => {
    const wrapped = '在**[[页面]]（注）**后文';
    const wrappedTokens = parseCellInline(wrapped);
    expect(wrappedTokens).toEqual([
      { type: 'text', text: '在' },
      {
        type: 'strong',
        delim: '**',
        children: [
          { type: 'wikiLink', target: '页面', label: null },
          { type: 'text', text: '（注）' },
        ],
      },
      { type: 'text', text: '后文' },
    ]);
    expect(cellTokenText(wrappedTokens)).toBe(wrapped);

    const adjacent = '[[页面]]**（注）**后文';
    const adjacentTokens = parseCellInline(adjacent);
    expect(adjacentTokens).toEqual([
      { type: 'wikiLink', target: '页面', label: null },
      { type: 'strong', delim: '**', children: [{ type: 'text', text: '（注）' }] },
      { type: 'text', text: '后文' },
    ]);
    expect(cellTokenText(adjacentTokens)).toBe(adjacent);
  });
});
