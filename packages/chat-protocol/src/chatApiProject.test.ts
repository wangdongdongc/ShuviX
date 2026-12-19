import { describe, expect, expectTypeOf, it } from 'vitest'
import type { HostApi, ProjectCreateParams, ProjectUpdateParams } from './chatApi'

describe('SET-02 公开 Project 契约类型', () => {
  it('ProjectCreateParams / ProjectUpdateParams 不含 settings；HostApi.project 不暴露内部入口', () => {
    // @ts-expect-error settings is not a public ProjectCreateParams field
    const badCreate: ProjectCreateParams = { path: '/a', settings: {} }
    // @ts-expect-error settings is not a public ProjectUpdateParams field
    const badUpdate: ProjectUpdateParams = { id: 'p1', settings: {} }
    void badCreate
    void badUpdate

    expectTypeOf<ProjectCreateParams>().not.toHaveProperty('settings')
    expectTypeOf<ProjectUpdateParams>().not.toHaveProperty('settings')
    expectTypeOf<ProjectCreateParams>().toHaveProperty('path')
    expectTypeOf<ProjectUpdateParams>().toHaveProperty('id')

    const apiProject = {} as HostApi['project']
    // @ts-expect-error ensureProject is a trusted internal entry, not public API
    const ensure = apiProject.ensureProject
    // @ts-expect-error removeEnabledTools is a trusted internal entry, not public API
    const remove = apiProject.removeEnabledTools
    // @ts-expect-error updateMany is a trusted internal entry, not public API
    const updateMany = apiProject.updateMany
    void ensure
    void remove
    void updateMany
    expect(Object.keys(apiProject)).toEqual([])
  })
})
