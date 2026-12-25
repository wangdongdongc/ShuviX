import { describe, expect, it } from 'vitest'
import { answer, held } from './support/faux'
import { makeHost, registerHostCleanup } from './support/host'
import { waitFor, withTimeout } from './support/wait'

registerHostCleanup()

describe('SessionHost isEphemeral 与 LRU 豁免', () => {
  it('SH-EPH-01 isEphemeral 会话不被 LRU 淘汰，也不挤占普通空闲会话的保留名额', async () => {
    const t = await makeHost({ ephemeral: ['e1'], maxIdleOpen: 1 })
    const e1 = await t.host.open('e1')
    await e1.createAgent()
    const n1 = await t.host.open('n1')
    await n1.createAgent()
    const n2 = await t.host.open('n2')
    await n2.createAgent()

    await waitFor(() => n1.closed, 3000, 'n1 closed by LRU while e1 survives')
    expect(e1.closed).toBe(false)
    expect(t.events).not.toContain('close:e1')
    expect(t.host.openSessionIds()).toContain('e1')
    expect(t.host.openSessionIds()).not.toContain('n1')
    expect(n2.closed).toBe(false)

    const n3 = await t.host.open('n3')
    await n3.createAgent()
    await waitFor(() => n2.closed, 3000, 'n2 closed by LRU after n3 opens')
    expect(e1.closed).toBe(false)
    expect(t.events).not.toContain('close:e1')
    expect(t.host.openSessionIds()).toContain('e1')
  })

  it('SH-EPH-02 isPinned 与 isEphemeral 独立，ephemeral 忙碌时同样豁免且不靠 pinned', async () => {
    const t = await makeHost({ ephemeral: ['e1'], maxIdleOpen: 0 })
    expect(t.pinned.has('e1')).toBe(false)
    const e1 = await t.host.open('e1')
    await e1.createAgent()

    const step = held(answer('e1 busy done'))
    t.kit.queue(step.step)
    const run = e1.submitUser('work')
    await step.reached

    const n1 = await t.host.open('n1')
    const n2 = await t.host.open('n2')
    await waitFor(
      () =>
        t.events.includes('close:n1') || t.events.includes('close:n2') || (n1.closed && n2.closed),
      3000,
      'normal sessions evicted with maxIdleOpen 0'
    )
    await t.host.open('n3')

    expect(e1.closed).toBe(false)
    expect(t.events).not.toContain('close:e1')
    expect(t.host.openSessionIds()).toContain('e1')

    step.release()
    expect(await withTimeout(run, 3000, 'e1 busy run completes')).toEqual({})
    expect(e1.closed).toBe(false)
  })
})
