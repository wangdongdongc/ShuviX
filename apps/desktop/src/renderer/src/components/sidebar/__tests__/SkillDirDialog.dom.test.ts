// @vitest-environment jsdom
/**
 * SD-01 ~ SD-06 —— SkillDirDialog DOM 单元测试。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@shuvix/chat-protocol/i18n/locales/en.json'

vi.mock('@shuvix/chat-ui', () => ({
  useDialogClose: (onClose: () => void) => ({
    closing: false,
    handleClose: onClose
  })
}))

import { SkillDirDialog, type SkillDirDialogProps } from '../SkillDirDialog'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    nativeSetter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function mount(props: SkillDirDialogProps): Promise<void> {
  await act(async () => {
    root.render(createElement(SkillDirDialog, props))
  })
  await flush()
}

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    resources: { en: { translation: en } },
    showSupportNotice: false
  })
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('SkillDirDialog（SD-01..06）', () => {
  it('SD-01 本机只读路径模式：不渲染路径输入框，自动预填末段（含 Windows 与 POSIX 尾斜杠路径）', async () => {
    const onSubmit = vi.fn(async () => null)
    const onClose = vi.fn()

    await mount({ path: '/opt/work/team-skills/', onSubmit, onClose })
    const inputs = container.querySelectorAll('input')
    expect(inputs).toHaveLength(1)
    expect(inputs[0].value).toBe('team-skills')
    expect(container.textContent).toContain('/opt/work/team-skills/')

    // Windows 路径同样提取末段
    act(() => root.unmount())
    root = createRoot(container)
    await mount({ path: 'C:\\Users\\dev\\win-skills\\', onSubmit, onClose })
    const winInputs = container.querySelectorAll('input')
    expect(winInputs).toHaveLength(1)
    expect(winInputs[0].value).toBe('win-skills')
  })

  it('SD-02 手动路径模式：输入路径自动填充末段，手动改名后 nameTouched 防止后续路径修改覆盖名字', async () => {
    const onSubmit = vi.fn(async () => null)
    const onClose = vi.fn()

    await mount({ onSubmit, onClose })
    const inputs = [...container.querySelectorAll('input')]
    expect(inputs).toHaveLength(2)
    const [pathInput, nameInput] = inputs

    setInputValue(pathInput, '/opt/shared/alpha')
    expect(nameInput.value).toBe('alpha')

    setInputValue(pathInput, '/opt/shared/beta/')
    expect(nameInput.value).toBe('beta')

    // 用户手动改名后，再改路径不再覆盖
    setInputValue(nameInput, 'custom-name')
    setInputValue(pathInput, '/opt/shared/gamma')
    expect(nameInput.value).toBe('custom-name')
  })

  it('SD-03 空值或空白禁用提交按钮，提交时自动 trim 并在成功返回 null 后关闭', async () => {
    const onSubmit = vi.fn(async () => null)
    const onClose = vi.fn()

    await mount({ onSubmit, onClose })
    const [pathInput, nameInput] = [...container.querySelectorAll('input')]
    const buttons = [...container.querySelectorAll('button')]
    const submitBtn = buttons.find((b) => b.textContent === en.settings.skillDirAdd)!

    expect(submitBtn.disabled).toBe(true)

    setInputValue(pathInput, '   ')
    setInputValue(nameInput, '   ')
    expect(submitBtn.disabled).toBe(true)

    setInputValue(pathInput, '  /opt/team  ')
    setInputValue(nameInput, '  team-dir  ')
    expect(submitBtn.disabled).toBe(false)

    await act(async () => {
      submitBtn.click()
    })
    await flush()

    expect(onSubmit).toHaveBeenCalledWith('team-dir', '/opt/team')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('SD-04 服务端返回失败原因或抛出异常时显示错误并保持弹窗打开', async () => {
    const onSubmit = vi
      .fn<(name: string, path: string) => Promise<string | null>>()
      .mockResolvedValueOnce('Directory does not exist: /bad')
      .mockRejectedValueOnce(new Error('IPC timeout'))
    const onClose = vi.fn()

    await mount({ path: '/bad', onSubmit, onClose })
    const submitBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === en.settings.skillDirAdd
    )!

    await act(async () => {
      submitBtn.click()
    })
    await flush()
    expect(container.textContent).toContain('Directory does not exist: /bad')
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      submitBtn.click()
    })
    await flush()
    expect(container.textContent).toContain('IPC timeout')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('SD-05 busy 防重入：提交进行中禁用提交按钮且 Enter / 再次点击不重复触发 onSubmit', async () => {
    let resolveSubmit!: (v: string | null) => void
    const onSubmit = vi.fn(
      () =>
        new Promise<string | null>((r) => {
          resolveSubmit = r
        })
    )
    const onClose = vi.fn()

    await mount({ path: '/opt/skills', onSubmit, onClose })
    const nameInput = container.querySelector('input')!
    const submitBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === en.settings.skillDirAdd
    )!

    act(() => {
      submitBtn.click()
    })
    await flush()

    expect(submitBtn.disabled).toBe(true)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // 再次点击和按 Enter 均不重入
    act(() => {
      submitBtn.click()
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await flush()
    expect(onSubmit).toHaveBeenCalledTimes(1)

    resolveSubmit(null)
    await flush()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('SD-06 Escape 键与遮罩点击触发关闭，点击弹窗内容区不关闭', async () => {
    const onSubmit = vi.fn(async () => null)
    const onClose = vi.fn()

    await mount({ path: '/opt/skills', onSubmit, onClose })
    const panel = container.querySelector('[data-skill-dir-dialog]') as HTMLElement
    const overlay = panel.parentElement as HTMLElement

    // 点内部不关
    act(() => {
      panel.click()
    })
    expect(onClose).not.toHaveBeenCalled()

    // 点遮罩关闭
    act(() => {
      overlay.click()
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    // 按 Escape 关闭
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
