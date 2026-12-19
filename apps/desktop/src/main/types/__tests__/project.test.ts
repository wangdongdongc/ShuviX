// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../../../preload/index.d.ts" />
import { describe, expect, expectTypeOf, it } from 'vitest'
import type { ProjectCreateParams, ProjectUpdateParams } from '../project'

describe('SET-02 桌面公开 Project 契约类型', () => {
  it('desktop ProjectCreateParams / ProjectUpdateParams 不含 settings；ShuviXAPI.project 不暴露内部入口', () => {
    // @ts-expect-error settings is not a public desktop ProjectCreateParams field
    const badCreate: ProjectCreateParams = { path: '/a', settings: {} }
    // @ts-expect-error settings is not a public desktop ProjectUpdateParams field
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
