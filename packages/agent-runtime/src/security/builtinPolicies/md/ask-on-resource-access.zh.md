---
shuvix: policy v1
shuvix-id: policy:builtin:ask-on-resource-access
shuvix-builtin: true
name: ask-on-resource-access
shuvix-displayName: 访问未授权的内部资源前询问
description: 智能体可以自由读取属于或已为本会话启用的内部资源，并写入本会话资源权限表里的资源；访问其他内部资源前先问你。
shuvix-policy-scope:
  subject.kind: [agent]
  object.type: [resource]
  env.host: [desktop, ios]
shuvix-policy-rules:
  - effect: ask
    action: [read]
    match: >-
      !(object.owned || object.enabled || inResource(object.uri, vars.aclResourceRead))
    prompt: 这个内部资源不在本会话的授权范围内。
  - effect: ask
    action: [write]
    match: >-
      !inResource(object.uri, vars.aclResourceWrite)
    prompt: 这次写入会修改本会话可写范围之外的 ShuviX 内部资源。允许之前请确认目标和改动。
---

**它做什么**：ShuviX 托管的内部资源（`shuvix://knowledge/…`、`shuvix://artifact/…`、`shuvix://tool-result/…`、`shuvix://bot/…`、`shuvix://daily/…`、`shuvix://tracking/…` 以及系统注册表）统一通过逻辑 `shuvix://` URI 访问，而不是本地物理路径。

智能体可以自由读取归属本会话或已为本会话启用的资源（如本会话的 artifacts、已勾选的知识库、绑定的 bot 档案），并写入本会话资源权限表（`vars.aclResourceWrite`）中允许的资源。访问其他内部资源前**先问你**。

**怎么调整**：创建覆盖副本，按 `object.kind`、`object.target` 或 `inResource(object.uri, …)` 调整放行或询问范围。
