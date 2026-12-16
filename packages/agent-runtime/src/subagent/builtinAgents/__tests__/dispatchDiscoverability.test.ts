/**
 * 派发可发现性 + explore 回报设计的守护测试。
 *
 * ## 为什么要钉「派发清单里有没有它」
 *
 * 派发工具的 description 是**静态的**，不枚举可用 agent —— 一个 agent 能不能被用到，
 * 完全取决于调用方的系统提示里有没有点名它。而实测反复证明：agent 系统性地不用
 * 需要额外推理才会想起的东西（5 个真实会话里 `help` 调用 0 次、`evaluate` 对
 * `screenshot` 是 1:8；`Agent` 只派发过 3 次且全部省略了 name，explore 按名字派发 0 次）。
 *
 * 更直接的证据：那个 210 次浏览器调用的会话，`Agent` 派发 0 次 —— 最该外包的会话
 * 完全没外包，因为没人告诉它有这个选项。所以「名字在不在清单里」是这些 agent 是否
 * 存在的实际判据，值得单独钉住。
 *
 * ## 为什么要钉 explore 的回报措辞
 *
 * 同一套仪器测过 explore 的报告形态（Kimi API，N=20，看主 agent 是否回头自己重搜）：
 *
 *   散文摘要（无路径无行号）                100% 重搜
 *   改前的 explore 设计（转述 + 罗列没找到的）  30%
 *   去掉「罗列没找到的」                      15~20%
 *   引用真实代码行                            10%
 *   引用 + 明确完备性声明                      5%
 *   主 agent 自己 grep                         0%
 *
 * 归纳出的原则：**收口搜索空间有效，罗列缺口有害**。两者都是在讲范围，一个把问题
 * 关上，一个把问题打开。改前的 md 恰好写反了（"Say what you looked for and did NOT
 * find"），实测代价约 10~15 个百分点。
 */
import { describe, it, expect } from 'vitest'
import { buildBuiltinProfile } from '../spec'
import { createInlineMdReader } from '../inlineSources'
import { BUILTIN_PROFILE_SPECS, CODING_SPEC, EXPLORE_SPEC } from '../index'
import type { BuiltinProfileSpec } from '../spec'
import type { AgentProfile } from '../../types'

const LANGS = ['en', 'zh', 'ja'] as const
const build = (spec: BuiltinProfileSpec, language: string): AgentProfile =>
  buildBuiltinProfile(spec, {
    language,
    readMd: createInlineMdReader()
  }) as AgentProfile

describe('派发清单点名了哪些 agent', () => {
  it.each(LANGS)('%s：coding 点名 explore', (language) => {
    const s = build(CODING_SPEC, language).systemPrompt
    expect(s, `coding.${language} 缺 **explore**`).toContain('**explore**')
    expect(s, `coding.${language} 不应点名 visualization`).not.toContain('**visualization**')
  })

  it.each(LANGS)(
    '%s：没有档案再点名 browser 子代理 —— 它已被移除，派过去只会撞上「名字不存在」',
    (language) => {
      // 浏览器改成了按会话勾选的内置 MCP 能力（mcp:browser），不再有专门的 browser 子代理。
      // 查**全部**内置档案，而不只是会派发的那几份：explore / widget / notebook 的正文同样会被
      // 模型当成「还有这么个 agent」来读，新加一份档案也自动进这一圈
      expect(BUILTIN_PROFILE_SPECS.length).toBeGreaterThanOrEqual(9)
      for (const spec of BUILTIN_PROFILE_SPECS) {
        expect(
          build(spec, language).systemPrompt,
          `${spec.name}.${language} 仍点名 **browser**`
        ).not.toContain('**browser**')
      }
    }
  )
})

describe('explore 的精简契约', () => {
  it.each(LANGS)('%s：保留深度参数约定，不再要求罗列「查过但没找到的地方」', (language) => {
    const s = build(EXPLORE_SPEC, language).systemPrompt
    expect(s, `explore.${language} 缺 medium`).toContain('"medium"')
    expect(s, `explore.${language} 缺 very thorough`).toContain('"very thorough"')
    const removed = [
      'Say what you looked for and did NOT find',
      '说明你找过但**没有**找到什么、在哪些地方找过',
      '探したが**見つからなかった**もの、そしてどこを探したかを明記する'
    ]
    for (const r of removed) expect(s, `explore.${language} 又出现了 ${r}`).not.toContain(r)
  })
})
