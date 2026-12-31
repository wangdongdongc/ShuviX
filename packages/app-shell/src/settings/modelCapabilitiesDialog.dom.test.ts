// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ModelCapabilitiesDialog } from './ModelCapabilitiesDialog'

vi.mock('@shuvix/chat-ui', () => ({
  useDialogClose: (onClose: () => void) => ({ closing: false, handleClose: onClose })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

function render(capabilities: Record<string, unknown> = {}): {
  input: HTMLInputElement
  output: HTMLInputElement
  save: HTMLButtonElement
  onSave: Mock<(caps: Record<string, unknown>) => Promise<void>>
} {
  const onSave = vi
    .fn<(caps: Record<string, unknown>) => Promise<void>>()
    .mockResolvedValue(undefined)
  act(() =>
    root.render(
      createElement(ModelCapabilitiesDialog, {
        modelId: 'test',
        capabilities,
        onSave,
        onClose: vi.fn()
      })
    )
  )
  const [input, output] = container.querySelectorAll<HTMLInputElement>('input[type=number]')
  const save = Array.from(container.querySelectorAll('button')).find(
    (b) => b.textContent === 'common.save'
  )!
  return { input, output, save, onSave }
}

function edit(field: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('ModelCapabilitiesDialog token limits', () => {
  it('confirms existing equal automatic limits without retyping them', async () => {
    const caps = { maxInputTokens: 500000, maxOutputTokens: 500000 }
    const { save, onSave } = render(caps)
    const confirm = container.querySelector<HTMLButtonElement>('[role=status] button')!
    act(() => confirm.click())
    expect(container.querySelector('[role=status] button')).toBeNull()
    expect(onSave).not.toHaveBeenCalled()
    await act(async () => save.click())
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ ...caps, manualTokenLimits: true })
    )
  })

  it('warns at equality, clears the warning below the window and saves equal limits as manual', async () => {
    const { output, save, onSave } = render({ maxInputTokens: 500000 })
    edit(output, '500000')
    expect(container.querySelector('[role=status]')).not.toBeNull()
    edit(output, '499999')
    expect(container.querySelector('[role=status]')).toBeNull()
    edit(output, '500000')
    await act(async () => save.click())
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        maxInputTokens: 500000,
        maxOutputTokens: 500000,
        manualTokenLimits: true
      })
    )
  })

  it.each(['0', '-1', '1.5'])('blocks %s in either field', (value) => {
    const { input, output, save, onSave } = render()
    for (const field of [input, output]) {
      edit(field, value)
      expect(container.querySelector('[role=alert]')).not.toBeNull()
      expect(save.disabled).toBe(true)
      save.click()
      expect(onSave).not.toHaveBeenCalled()
      edit(field, '')
      expect(save.disabled).toBe(false)
    }
  })

  it('revalidates the output when the window changes', () => {
    const { input, save } = render({ maxInputTokens: 50000, maxOutputTokens: 32000 })
    edit(input, '31999')
    expect(save.disabled).toBe(true)
    expect(container.querySelector('[role=alert]')).not.toBeNull()
    edit(input, '32001')
    expect(save.disabled).toBe(false)
    expect(container.querySelector('[role=alert]')).toBeNull()
  })

  it('keeps automatic limits when only vision changes', async () => {
    const caps = { maxInputTokens: 500000, maxOutputTokens: 500000 }
    const { save, onSave } = render(caps)
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-settings-row] button:not([data-info-hint])'
    )!
    act(() => toggle.click())
    await act(async () => save.click())
    const saved = onSave.mock.calls[0][0]
    expect(saved).toMatchObject({ ...caps, vision: true })
    expect(saved.manualTokenLimits).not.toBe(true)
  })

  it('explicitly clears a stored output limit', async () => {
    const { output, save, onSave } = render({
      maxInputTokens: 500000,
      maxOutputTokens: 32000,
      manualTokenLimits: true
    })
    edit(output, '')
    await act(async () => save.click())
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ maxOutputTokens: null }))
  })

  it('uses the 128000 default window when input is blank', () => {
    const { output, save } = render()
    edit(output, '128001')
    expect(save.disabled).toBe(true)
    edit(output, '128000')
    expect(save.disabled).toBe(false)
    expect(container.querySelector('[role=status]')).not.toBeNull()
  })
})
