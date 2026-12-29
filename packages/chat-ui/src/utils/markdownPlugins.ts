/**
 * 对话流 markdown 的共用插件表 —— 只此一份。
 *
 * 过去 9 处 ReactMarkdown 各自内联 `[remarkGfm]` / `[rehypeHighlight, rehypeRaw]`，加公式
 * 渲染时要改 9 遍，漏一处就只有那块不认公式。定成模块级常量还有第二个好处：react-markdown
 * 按引用判等，内联字面量每次渲染都是新数组。
 *
 * 一份就够，别再分叉出「不解析裸 HTML 的那一份」：所有渲染 markdown 的地方（助手正文、
 * 过程区的中间文本、压缩通知、指令文件、子智能体转写）吃的都是同样不可信的输入，走同一条
 * 管线才谈得上「这条管线安全」。
 *
 * 为什么不和 markdownComponents.tsx 放在一起：那边 import 了 react / lucide / i18n / KaTeX
 * 的样式表，在 `environment: 'node'` 的单测里根本加载不起来。顺序就是本管线的安全边界
 * （见下），而「被测的就是生产那一份数组」是这条边界唯一可信的钉法。
 */
import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkMath from 'remark-math'
import rehypeHighlight from 'rehype-highlight'
import rehypeRaw from 'rehype-raw'
import rehypeKatex from 'rehype-katex'
import { remarkMathDollarGuard } from './remarkMathDollarGuard'
import { rehypeSanitizeRawHtml } from './rehypeSanitizeRawHtml'
import { rehypeRedactionMarks } from './rehypeRedactionMarks'
import { rehypeSessionLinks } from './rehypeSessionLinks'
import { rehypeLibraryLinks } from './rehypeLibraryLinks'
import { rehypeHoldImages } from './rehypeHoldImages'

/**
 * 代码高亮，**全进程只建一次**。react-markdown 10 每次渲染都新建一个 unified 处理器、重新调用每个插件的
 * attacher，而 rehype-highlight 的 attacher 每次都 `createLowlight(common)` —— 把三十多种语法重新注册一遍
 * （运行中的会话每秒重绘十来次，性能剖析里它独占三分之一）。它返回的变换函数不持有每份文档的状态，
 * 可以共用；attacher 改成每次交回同一个变换函数。
 */
const highlightTransform = rehypeHighlight()
export function rehypeHighlightShared(): typeof highlightTransform {
  return highlightTransform
}

/**
 * 对话流 markdown 的 remark 插件链：
 * - `remarkGfm` — GFM 表格、删除线、任务列表、裸链接
 * - `remarkCjkFriendly` / `remarkCjkFriendlyGfmStrikethrough`（必须排在 `remarkGfm` 之后）—
 *   按 markdown-cjk-friendly 规范放宽 CJK 字符与全角标点相邻时的 `*`/`_`/`~~` 开合判定
 * - `remarkMath` + `remarkMathDollarGuard` — TeX 公式分词，单 `$` 按 Pandoc 规则复核
 */
export const markdownRemarkPlugins = [
  remarkGfm,
  remarkCjkFriendly,
  remarkCjkFriendlyGfmStrikethrough,
  remarkMath,
  remarkMathDollarGuard
]

/**
 * 顺序就是安全边界，四个插件的排法都是被这一条定死的：
 *
 *   1. rehype-raw   —— 把正文里的裸 HTML 变成真实元素。**它是唯一把不可信文本变成标记的
 *                      插件**，所以必须排在闸之前，让闸看得见它的产物。
 *   2. 白名单闸     —— 见 rehypeSanitizeRawHtml 的文件头：这里渲染的是不可信文本，而渲染
 *                      进程握着完整的 window.api。裸 HTML 只允许变成排版，不允许变成能力。
 *   3. rehype-highlight / 4. rehype-katex —— 产出的是**可信**标记（hljs 的 class、KaTeX 的
 *                      MathML、内联 style 与 `<svg><path>` 那套符号），排在闸之后就不必为
 *                      它们放宽白名单；排到闸之前则会被闸当作裸 HTML 剥掉。
 *
 * rehype-katex 仍在 rehype-raw 之后，理由没变：raw 会把整棵树序列化再解析一遍，KaTeX 吐出
 * 的 MathML 没必要陪着走一趟。
 *
 *   5. 自动脱敏的标记 —— 占位符换成 `<redaction-mark>`，同样是可信标记，也必须在闸之后；还要在高亮之后
 *                      （高亮整个换掉代码块的子节点），理由见 rehypeRedactionMarks 的文件头。
 *   6. 会话链接     —— `shuvix://session/…` 换成 `<session-link>`，点了切到那条会话。在闸之后：闸才不会把
 *                      它当裸标签拆掉，手写的同名标签也进不到这里。理由见 rehypeSessionLinks 的文件头。
 *   7. 文件库链接   —— `shuvix://file/…` 的图片换成直接显示的 `<library-image>`（本机文件，不出网），链接换成
 *                      文件 chip。在闸之后（闸只为形状严格匹配的库链接放过 href / src），在扣下图片之前（否则
 *                      图片先被扣成占位）。理由见 rehypeLibraryLinks 的文件头。
 *   8. 扣下图片     —— 每个 `img` 换成不去取图的 `<held-image>`（远端的点一下才加载）：模型写的图片地址
 *                      在显示时就会被请求，是一条出网通道。排在最后，前面任何插件产出的 img 都逃不过；
 *                      在闸之后，闸才不会把 `held-image` 当裸标签拆掉。理由见 rehypeHoldImages 的文件头。
 */
export const markdownRehypePlugins = [
  rehypeRaw,
  rehypeSanitizeRawHtml,
  rehypeHighlightShared,
  rehypeKatex,
  rehypeRedactionMarks,
  rehypeSessionLinks,
  rehypeLibraryLinks,
  rehypeHoldImages
]
