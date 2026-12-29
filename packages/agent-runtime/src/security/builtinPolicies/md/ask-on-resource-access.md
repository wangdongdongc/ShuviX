---
shuvix: policy v1
shuvix-id: policy:builtin:ask-on-resource-access
shuvix-builtin: true
name: ask-on-resource-access
shuvix-displayName: Ask before accessing ungranted internal resources
description: Agents can freely read internal resources owned by or enabled for this session, and write those in the session's resource permission table; accessing anything else asks you first.
shuvix-policy-scope:
  subject.kind: [agent]
  object.type: [resource]
  env.host: [desktop, ios]
shuvix-policy-rules:
  - effect: ask
    action: [read]
    match: >-
      !(object.owned || object.enabled || inResource(object.uri, vars.aclResourceRead))
    prompt: This internal resource is outside this session's granted resources.
  - effect: ask
    action: [write]
    match: >-
      !inResource(object.uri, vars.aclResourceWrite)
    prompt: This will modify a ShuviX internal resource outside this session's writable resources. Review the target and changes before allowing.
---

**What it does**: Internal resources (`shuvix://knowledge/…`, `shuvix://artifact/…`, `shuvix://tool-result/…`, `shuvix://bot/…`, `shuvix://daily/…`, `shuvix://tracking/…`, and ShuviX registry entries) are addressed by logical `shuvix://` URIs rather than local filesystem paths.

An agent can read resources that belong to or are enabled for this session (such as this session's artifacts, enabled knowledge bases, or the bound bot profile), and write resources granted in this session's resource permission table (`vars.aclResourceWrite`). Accessing any other internal resource asks you first.

**How to adjust**: Create an override copy to relax or tighten rules by `object.kind`, `object.target`, or `inResource(object.uri, …)`.
