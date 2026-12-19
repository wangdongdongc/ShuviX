import { describe, expect, expectTypeOf, it } from 'vitest'
import type { ProjectCreateParams, ProjectUpdateParams } from '@shuvix/chat-protocol/chatApi'

describe('SET-02 iOS 公开 Project 契约类型', () => {
  it('iOS 使用的公开 Project 参数不含 settings；ShuviXAPI.project 不暴露内部入口', () => {
    // @ts-expect-error settings is not a public ProjectCreateParams field
    const badCreate: ProjectCreateParams = { path: '/a', settings: {} }
    // @ts-expect-error settings is not a public ProjectUpdateParams field
    const badUpdate: ProjectUpdateParams = { id: 'p1', settings: {} }
    void badCreate
    void badUpdate

    expectTypeOf<ProjectCreateParams>().not.toHaveProperty('settings')
    expectTypeOf<ProjectUpdateParams>().not.toHaveProperty('settings')

    const apiProject = {} as ShuviXAPI['project']
    // @ts-expect-error ensureProject is a trusted internal entry, not public API
    const ensure = apiProject.ensureProject
    // @ts-expect-error removeEnabledTools is a trusted internal entry, not public API
    const remove = apiProject.removeEnabledTools
    void ensure
    void remove
    expect(Object.keys(apiProject)).toEqual([])
  })
})
