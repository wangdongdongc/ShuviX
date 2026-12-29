---
shuvix: policy v1
shuvix-id: policy:builtin:ask-on-resource-access
shuvix-builtin: true
name: ask-on-resource-access
shuvix-displayName: 未許可の内部リソースにアクセスする前に確認
description: エージェントはこのセッションに属する、または有効化された内部リソースを自由に読み取り、リソース権限表にあるリソースに書き込めます。それ以外へのアクセスは事前に確認します。
shuvix-policy-scope:
  subject.kind: [agent]
  object.type: [resource]
  env.host: [desktop, ios]
shuvix-policy-rules:
  - effect: ask
    action: [read]
    match: >-
      !(object.owned || object.enabled || inResource(object.uri, vars.aclResourceRead))
    prompt: この内部リソースはこのセッションの許可範囲外です。
  - effect: ask
    action: [write]
    match: >-
      !inResource(object.uri, vars.aclResourceWrite)
    prompt: この書き込みは許可範囲外の ShuviX 内部リソースを変更します。許可する前に対象と変更内容を確認してください。
---

**何をするか**：ShuviX が管理する内部リソース（`shuvix://knowledge/…`、`shuvix://artifact/…`、`shuvix://tool-result/…`、`shuvix://bot/…`、`shuvix://daily/…`、`shuvix://tracking/…`、レジストリ項目）は、ローカルパスではなく論理的な `shuvix://` URI で参照されます。

このセッションに属する、または有効化されたリソースの読み取りと、リソース権限表（`vars.aclResourceWrite`）で許可されたリソースへの書き込みは確認なしで行えます。それ以外へのアクセスは事前に確認します。

**調整方法**：上書きコピーを作成し、`object.kind`・`object.target`・`inResource(object.uri, …)` でルールを調整してください。
