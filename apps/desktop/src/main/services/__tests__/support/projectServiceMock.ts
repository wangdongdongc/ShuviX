/**
 * 单测里没有初始化真实 ProjectService（也没有项目行）的会话/笔记用例：
 * 补全 `admitMembership` 为无条件放行，保持这些用例原本「项目 id 只是数据」的语义，
 * 不依赖生产侧跳过目标存在性检查。
 */
export function withOpenProjectAdmission<T extends { projectService: object }>(actual: T): T {
  const service = Object.create(actual.projectService) as typeof actual.projectService & {
    admitMembership: (
      targets: ReadonlyArray<string | null | undefined>,
      options?: unknown
    ) => () => void
  }
  service.admitMembership = () => () => {}
  return { ...actual, projectService: service }
}
