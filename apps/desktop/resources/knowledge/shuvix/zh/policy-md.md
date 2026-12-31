---
shuvix: okf v0.2
type: Guide
title: '安全策略文件（shuvix: policy v1）'
description: 'ShuviX 安全策略的完整规范 —— 规则看到的请求文档（subject / action / tool / object / env / vars）、五个条件键、CEL `match`、效力及其优先序、询问由谁回答（先自动审查、再你）、`lets`、处置（自动脱敏）、什么会让文件非法、内置策略，以及怎样放宽一道门或加一道自己的门。远程访问（`network` 主体）另有 `network-policy` 条目。'
tags: [shuvix, policy, security, format, spec, cel]
status: stable
sources:
  - resource: https://github.com/wangdongdongc/ShuviX/blob/main/packages/agent-runtime/src/security/policyFile.ts
    title: policyFile.ts —— 解析器（事实源）
  - resource: https://github.com/wangdongdongc/ShuviX/blob/main/packages/agent-runtime/src/security/celMatch.ts
    title: celMatch.ts —— CEL 环境、`inDir`、`hasShortFlags`、strict 语义
  - resource: https://github.com/wangdongdongc/ShuviX/blob/main/packages/agent-runtime/src/security/builtinPolicies/md
    title: 内置策略，一种语言一份 md
---

# 安全策略文件

ShuviX 的权限系统是**询问模型，不是沙箱**。每次工具调用都在进程内对照一组规则，得到
**放行 / 询问 / 拒绝**之一，而规则是用户能读、能覆盖、能删除的 markdown 文件。第一原则是
**无策略 = 放行**：命中不了任何规则的操作自由执行；ShuviX 自带的每道防护都是一份看得见的策略。
策略本身不是操作系统级隔离，那是另一样东西——**命令沙箱**：macOS 上开着设置 → LLM 工具 → bash →
沙箱时，每条 `bash` 命令由操作系统圈住运行。它把文件访问收进本会话的**权限表**（见下文的
`vars.aclRead` / `vars.aclWrite`）：受限的命令能读表里的路径、能写表里可写的路径、能读家目录以外，
别的都不行。它也打不开应用、不能给别的进程发信号、连不上 Docker 这类本地服务。git、装依赖、构建，
以及其他要读家目录里配置或缓存的工具，本来就该到沙箱外跑。宿主把这次执行是否真的被圈住作为命令的
`sandboxed` 属性上报，内置策略据此判断：圈住的命令直接运行；没圈住的——沙箱关闭或不可用、智能体申请了
完全访问、每条 `ssh` 命令——要询问，放行后以用户的完整权限运行。

`ask` 并不直接交给用户。除非你停用了内置 hook `auto-review`（缺省开着），一个审查 agent 会先回答它 —— 它在独立
的上下文里看用户写的东西、操作本身，需要时再看操作要运行的文件：放行日常的工作，拒绝明显有害的，其余的摆到用户面前，并把自己的
意见附在卡片上。审查员是过滤器，不是边界 —— 边界是沙箱，以及你自己写的 `deny` 规则。`force-ask` 永远交给用户。审查员
就是内置 hook `auto-review` 与 agent `permission-reviewer`；它看得到什么、怎么改，见 `hook-md` 条目。

- 位置：`~/.shuvix/policies/<name>.md`。
- 标记：`shuvix: policy v1`；读取可选，写出恒带。
- 存在即生效，会话装配规则时重新读取。`name` 与内置同名的用户文件**取代**它；非法的用户文件永远不
  遮蔽内置。

## 示例

```markdown
---
shuvix: policy v1
name: protect-drafts
shuvix-displayName: 草稿永不覆盖
description: agent 对 ~/Documents/drafts 下的文件只能读、不能写。
shuvix-policy-scope:
  subject.kind: [agent]
  object.type: [path]
  env.host: [desktop]
shuvix-policy-lets:
  drafts: "[vars.home + '/Documents/drafts']"
shuvix-policy-rules:
  - effect: deny
    action: [write]
    match: inDir(object.path, drafts)
    prompt: 写入被拒 —— 草稿目录对 agent 只读；要改的话，请用户先把文件移出来。
---

**它做什么**：`~/Documents/drafts` 下的任何写入都被拒绝，即使答过「允许并记住」也一样。
正文只是写给人看的说明 —— 引擎从不读它。
```

## frontmatter 键

| 键                    | 类型                   | 必填   | 含义                                                                                                                                                                                                          |
| --------------------- | ---------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shuvix`              | `policy v1`            | 否     | 文件类型标记。                                                                                                                                                                                                |
| `name`                | 字符串                 | 否     | 身份（覆盖按它匹配）。缺省取文件基础名。                                                                                                                                                                      |
| `shuvix-displayName`  | 字符串                 | 否     | 侧栏「安全策略」分组与询问卡片上的标签。缺省 = `name`。                                                                                                                                                       |
| `description`         | 字符串                 | 否     | 列表里的一句话。                                                                                                                                                                                              |
| `shuvix-id`           | 字符串                 | 否     | 对象 id —— 文件移到哪里，ShuviX 都凭它认出这份文件。ShuviX 新建的文件里是 UUID，自带文件里是 `<类型>:builtin:<名字>`；副本与原件共用同一个 id。由 ShuviX 写入，不要动。写错只发一条提示，不会让整份文件非法。 |
| `shuvix-policy-scope` | 映射                   | 否     | 本策略**每条规则**共用的条件（AND 进每一条）。键与规则条件相同。某条规则自己的条件与 scope 矛盾（交集为空）会让文件非法。                                                                                     |
| `shuvix-policy-lets`  | 映射 名字 → CEL 字符串 | 否     | 从 `{vars}` 算一次的具名值，以顶层名字注入每条规则的 `match`。名字必须是标识符，且不能是 `subject`、`action`、`tool`、`object`、`env`、`vars`、`inDir` 或 `inCidr`。惰性求值，用到才算。                      |
| `shuvix-policy-rules` | 规则列表               | **是** | 引擎唯一评估的东西。可以是空列表（用 `[]` 覆盖即关掉一道内置门）。                                                                                                                                            |

裸的 `rules:`、`lets:`、`scope:` 键让文件非法 —— 写错的键名不能静默变成「没有规则」。其他不带前缀的
未知键忽略。

### 一条规则

| 规则键                                                           | 含义                                                                                                                                                                        |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `effect`                                                         | **必填**：`allow`、`force-allow`、`ask`、`force-ask` 或 `deny`。                                                                                                            |
| `subject.kind`、`action`、`object.type`、`env.host`、`tool.name` | 结构化条件：字符串或字符串列表（列表内 OR，键之间 AND）；`'*'` = 任意；空列表或空串非法。**`subject.kind` 必填**，写在规则上或 scope 里 —— 要「任意主体」就有意地写 `'*'`。 |
| `match`                                                          | 可选的 CEL 表达式，对请求文档（见下）求值，与条件 AND。语法错让文件非法。                                                                                                   |
| `disposition`                                                    | 可选，只能写在 `allow` / `force-allow` 上：这条规则判定这次请求时，宿主额外做的事。现在有两个，都属于自动脱敏（`redaction` 条目）：`modelRequest` 上的 `detect`（给这个模型的新内容要脱敏）与 `sensitive` 上的 `redact`（这一处存成占位符）。字符串或列表。写在别的效力上，或写在 `object.type` 接不住它的规则上，整份文件非法。 |
| `prompt`                                                         | 可选的一句话。`ask` 时显示在询问卡片上；`deny` 时作为拒绝原因回给 agent；放行类规则只在策略的属性卡上显示。最长 1000 字符。唯一永远不会让文件非法的键。                     |

规则里出现任何别的键都让文件非法（包括旧的嵌套 `object:` / `subject:` / `when:` 匹配器）。

### 效力与优先序

所有策略里命中的全部规则中，最强的效力胜出：

```
deny  >  force-ask  >  force-allow  >  ask  >  allow  >  （什么都没命中 = allow）
```

- `ask` 先把这次调用交给自动审查，审查答不了才摆到用户面前；`allow` 直接放行；`deny` 拒绝（agent 收到
  `prompt` 作为原因）。
- `force-allow` 是压得过一切 `ask` 的放行 —— 不动发问的那份策略、给某一处免去询问，就用它。
  `force-allow` 不经过审查员。
- `force-ask` 是连 `force-allow` 也跳不过、而且只由用户回答的询问，它的卡片上也没有「允许并记住」——
  「这道门既不接受豁免，也不接受审查员」。
- `deny` 压过一切。
- `disposition` 只算胜出那一档的：不带处置的 `force-allow` 压过带处置的 `allow`，所以写一条这样的
  `force-allow`，它命中的部分就不再有那个处置。做不到某个处置的点位按拒绝结算。
- 远程访问的点位（`subject.kind` 为 `network`）没有人可问：结算为 `ask` 或 `force-ask` 时直接拒绝该请求 ——
  见 `network-policy` 条目。

条件编译成原生谓词，在 CEL **之前**求值，所以条件不命中的规则永远不会跑它的 `match`，也不会触发该策略
的 `lets`。

## 请求文档

每次检查是一份五段式请求；`match` 看到的是：

```
subject  { kind: 'agent' | 'user' | 'network', agentKind: 'root' | 'spawned', profile: <agent 名>, sessionId, depth }
action   'read' | 'write' | 'execute' | …   （每种客体用哪个，见下表）
tool     { name: <工具名>, operation: <工具特定的操作，没有则为 ''>, restored: [<类别>] }
object   { type: <客体类型>, ...属性 }        ← 开放的属性文档
env      { host: 'desktop' | 'extension', platform: 'darwin' | 'win32' | 'linux' }
vars     宿主变量表（见下），含本会话的权限表
```

`tool.restored` 是 ShuviX 这次往工具参数里换回真值的敏感内容类别（自动脱敏：agent 写的是 `{{REDACTED_API_KEY_…}}`，
工具拿到的是真的 key）；没有换回就是空列表。`redaction` 条目里有一条用到它的规则。

工具调用的 `subject.kind` 是 `agent`，界面自己的被动检查是 `user`，远程访问的浏览器发来的请求是 `network` ——
所以每条内置规则都点名了主体（管 agent 的写 `[agent]`，`network-admission` 写 `[network]`）。`network` 主体还带着
发送方的地址、请求头、设备 ID 等，全部列在 `network-policy` 条目里。

桌面端的 `agent` 主体还带一个开放属性 `subject.bot`：这条会话绑定的 bot 的对象 id（bot 文件的 `shuvix-id`，改名不变；文件没有 id 时是 bot 的名字），不是 bot 会话时为空串。给某个 bot 放宽或收紧就用它认人 —— 不要用 `subject.profile`，任何会话都能把子会话钉成同一个档案。别的主体没有这个属性，规则先写 `has(subject.bot)` 再比较，免得在它们身上求值出错。内置形态的 id（如 `bot:builtin:daily`）只对 ShuviX 自己写下的那份 bot 文件成立，别的文件声明它，身份按名字算。

### 客体类型与属性

| `object.type` | 由谁发起                                                                                                                                 | `action`         | 属性                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`        | `read`、`write`、`edit`、`ls`、`grep`、`glob`、`knowledge` 工具、文件预览；远程访问的文件路由与文件通道（`tool.name` 为 `files` / `fs`） | `read` / `write` | `path`（路径真正通向的位置：绝对路径；桌面端展开符号链接，`..` 取真实的父目录 —— 与系统打开它时一样）、`requestedPath`（工具请求时的绝对路径 —— 中间隔着链接或 `..` 时与 `path` 不同）、`displayPath`（模型写的原样，用于提示文案）；远程访问时另有 `scope`（`files`）与 `access`（同 `action`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `command`     | `bash`、`powershell`、`ssh`                                                                                                              | `execute`        | `command`（原文）、`channel`（`bash` / `powershell` / `ssh`）、`sandboxed`（布尔 —— 宿主真的把这次执行圈进了命令沙箱；恒有值，`ssh` 与没有沙箱的地方为 `false`）、`unconfinedReason`（没圈住的原因：圈住了为 `''`，`escalated` = agent 申请了完全访问，`disabled` = 沙箱被关掉，`unsupported` = 这个平台或这种 shell 没有沙箱，`unavailable` = 这一次沙箱套不上，`remote` = `ssh`），以及由 shell 解析器惰性提供的（`powershell` 命令由 ShuviX 自己的 PowerShell 扫描器读：`base` 是规范化的命令名 —— 别名解析成 cmdlet 名、去掉路径与 `.exe` / `.com`、大小写保持原样，比较前先 `lowerAscii()` —— `-Name:value` 拆成两项）：`parsed`（布尔）、`commands`（`{ base, argv, wrappers, complete, depth }` 的列表 —— `base` 是剥掉 `sudo` / `env` / `timeout` 之后真正的程序，动态词是 `''`）、`writes`（重定向目标，绝对路径） |
| `gitTool`     | `git` 工具                                                                                                                               | `execute`        | `gitAction`、`command`、`force`（布尔）、`delete`（布尔）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `database`    | 内置 `database` 服务器的 `query` 工具                                                                                                    | `execute`        | `sql`、`credential`、`dbType`、`readonly`（布尔 —— 连接是否只读）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `url`         | 内置 `browser` / `chrome` 服务器：每次导航；在 `chrome` 里还有每个站点的第一次使用                                                       | `navigate`       | `url`、`scheme`、`host`（小写、去掉结尾的点）、`origin`、`browser`（`app` = ShuviX 里的浏览器面板，`chrome` = 你自己的 Chrome）；`file://` 不是 url 客体 —— 按读那个路径判定                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `session`     | `session` 工具里每个指向一条别的会话（不是调用方自己的子会话）的动作（查看它、等它、给它发消息、插话、代答、停下），以及把别的项目的会话搬进调用方所在的项目（`move-session`）；自己的子会话从不走到这里 —— 要管它们写在 `invocation` 上 | `read` / `write` / `move` | `sessionId`（目标会话）、`title`（它的标题 —— 是 LLM 起的，别拿来判）、`ownTurn`（bool —— 这次只涉及调用方自己在那里发起的那一轮：收它的答复、回答它的提问、插话或停下它）。`read` = 查看它的答复、看现场、等它；`write` = 发消息、插话、代答、停下；`move` = 把它搬进调用方所在的项目（搬一条会话是一次请求，恒不是 `ownTurn`）。`tool.operation` 是动作名（`prompt-session`、`read-session`……）。另有宿主补的两项事实：`lastActiveAt`（ISO 8601 UTC 时刻 —— 目标会话最后一次有用户消息的时间，没有过消息就是建成时间；按新旧放行写 `timestamp(object.lastActiveAt) > timestamp(vars.now) - duration('168h')`）与 `bot`（目标会话绑定的 bot，同 `subject.bot` 的写法，不是 bot 会话为空串） |
| `widget`      | 使用小组件：调它的操作（它的 MCP 服务器 `widget-<id>` 上的工具），以及 `widget` 工具试跑操作、预览、构建、对它的数据跑 SQL、导出。列出小组件从不走到这里 | `read` / `write` | `widgetId`、`name`（小组件名 —— 由 agent 起的，别拿来做判定）、`operation`（调的操作名，或工具动作名如 `build` / `sql` / `preview`）、`selected`（经小组件的服务器调操作、且这条会话的扩展选择里有它时为 true；其余情况没有这个字段，所以要写 `has(object.selected) && object.selected`）。`read` = 调读操作、预览、导出；`write` = 调写操作、构建、跑 SQL。`tool.operation` 是工具动作名（`call`、`build` …） |
| `library`     | `read` 打开文件库链接（`shuvix://file/<id>/…`）—— 笔记和对话用这种链接指向库里的文件 | `read` | `itemId`、`name`（文件的显示名 —— 别拿它做判断）、`linked`（这件属于本会话时为 true：你在本会话发送过它，或把它粘贴、拖入、插入到了本会话的笔记里；笔记里只是写了它的链接不算） |
| `extension`   | `tool_search` 开启一台这条会话没开启的 MCP 服务器。搜索本身从不走到这里 | `enable` | `server`（服务器名，是你添加时起的；小组件的是 `widget-<id>`）、`builtin`（是否随 ShuviX 发布；小组件为 false）。
| `invocation`  | **每一次**工具调用，执行之前                                                                                                             | `execute`        | 无 —— 按 `tool.name` / `tool.operation` 判（如 `session` / `create-sub-session`）。这里的规则必须点名工具；不指定工具的 invocation 询问会拦住每一次调用。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `modelRequest` | ShuviX 替 agent 发给模型的每个请求：会话自己的、派生的与 hook 的 agent，自动审查，起标题，压缩摘要。写入新的工具结果和自动消息时也问它 | `send` | `provider`（设置里显示的服务商名字：内置服务商是它的 slug，如 `anthropic`、`openai`；你自己加的服务商是你起的名字）、`model`（模型 id）。带 `disposition: detect` 的 `allow` 让给这个模型的新内容脱敏，不带的 `allow` 让新内容照原样存，`deny` —— 或 `ask`，这里没有人可问 —— 不向它发请求。它从不改写对话已有的内容 |
| `sensitive`   | 新的工具结果或自动消息里认出的每一处敏感内容（只在 `modelRequest` 那条规则带了 `detect` 时） | `disclose` | `category`（`API_KEY`、`TOKEN`、`PASSWORD`、`SECRET`、`PRIVATE_KEY`、`EMAIL`、`PHONE`……全部类别见 `redaction` 条目）、`rule`（认出它的检测规则）、`provider`、`model`（同 `modelRequest`）、`value`（真值本身，只给 `match` 用；不进日志）。带 `disposition: redact` 的 `allow` 存占位符，不带的 `allow` 存真值，`deny` 存占位符 |
| `socket`      | 远程访问：连接刚建立、HTTP 还没读                                                                                                        | `connect`        | 无 —— 按 `subject.address` 等 `network` 主体的事实判（见 `network-policy` 条目）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `request`     | 远程访问：每个 HTTP 请求，含 WebSocket 升级                                                                                              | `request`        | `method`、`path`（URL 路径）、`query`、`route`（`page`、`asset`、`media`、`preview`、`download`、`library`、`lib`、`widget`、`socket`）、`scope`、`access` —— 见 `network-policy` 条目的「scope 与 access」                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `channel`     | 远程访问：WebSocket 上的每一次调用；智能体：`shuvix` 工具的每一次 `call`（`subject.kind` 为 `agent`，没有 `size` 和 `args`）                                                                                                       | `invoke`         | `channel`、`group`、`scope`（管哪一块，15 个之一）、`kind`、`access`（`read` / `write` / `admin`）、`size`、`args` —— 按 scope 分节的通道清单见 `network-channels` 条目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

**strict 语义**：读取客体没有的属性（如对 `command` 取 `object.path`）是错误，而错误**按效力 fail-safe**
—— `deny` / `ask` 规则算命中（外加警告），放行类规则算不命中。永远用类型守住：
`object.type == 'path' && inDir(object.path, …)`，或把 `object.type` 写成条件。
发给模型的请求（`modelRequest`、`sensitive`）只由点名了它们的规则判：`object.type` 列出了这种类型，或 `action`
列出了 `send` / `disclose`。别的规则再宽也碰不到它们 —— 一条为工具写的「什么都问我」不会拦下 bot 发给模型的请求。

### `match` 里可用的函数

- `inDir(path, dirs)` —— `dirs` 是字符串或列表；`path` 落在其中某个目录内（按路径段边界：`/foo`
  不命中 `/foobar`）时为真；空条目与非字符串条目永远不命中。桌面端两边都按**真正通向的位置**比：
  `path` 与每个目录都先解析（符号链接、`..`、盘上的大小写）再比较 —— 工作区里一条指向
  `~/.ssh/id_rsa` 的链接算在 `~/.ssh` 里；`~/.ssh` 本身是链进 dotfiles 仓库的链接时照样命中。
  相对路径的目录按写法比较。
- `hasShortFlags(argv, 'rf')` —— `argv` 里 GNU 风格的短选项簇是否带齐这些字母（`-rf`、`-fr`、`-r -f`
  都算）。
- `inCidr(ip, cidrs)` —— IP 地址 `ip` 是否落在 `cidrs`（字符串或列表：`a.b.c.d/n`、`x::/n` 或单个地址）之一里；
  IPv4 映射的 IPv6 按 IPv4 比，格式不对的网段永不命中。写远程访问的规则用（`subject.address`）。
- 常规的 CEL 运算符、`in`、`startsWith`、`has(...)`、字符串与列表函数。

### `vars` —— 宿主变量表

| 名字                  | 类型     | 含义                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace`           | string   | 会话的工作目录                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `aclRead`             | string[] | 本会话不用询问就能读的每个路径 —— 它的**权限表**（见下）；写隐含读，所以 `aclWrite` 里的路径也都在这里。每个来源一行：工作目录（除非它是 `/`、覆盖了整个家目录，或是 ShuviX 自己的配置或应用数据）、笔记本会话自己的那份文档、bot 会话自己的那份 bot 文件、它的临时目录、artifacts 和工具结果、它的知识库（本项目的库与给它勾选的库；ShuviX 说明书只读）、技能目录（只读），以及授予的路径 —— 询问卡片上的「允许并记住」（这个文件或它所在的文件夹）、在会话设置的「文件访问」里手动添加的路径（读写的小组件行改为在 `aclResourceRead`/`aclResourceWrite` 里派生 `shuvix://widget/<id>`，不进这里）。由宿主算出 —— 和命令沙箱圈住命令用的是同一张表 |
| `aclWrite`            | string[] | 本会话不用询问就能写的每个路径：表里可写的那些行 —— 工作目录、笔记本的文档和 bot 文件（除非用户把它们改成了只读）、它的临时目录、artifacts 和工具结果、ShuviX 说明书以外的知识库（库的每次改动都提交进库自己的 git），以及写授权                                                                                                                                                                                                                                                                                                                                                                   |
| `aclSessionRead`      | string[] | 这条会话免询问可以**查看**的别的会话的 id —— 它权限表里的会话行（会话询问卡片上「允许并记住」写下的）；对话包含查看，所以每个 `aclSessionWrite` 的 id 也在里面。它自己的子会话不需要行 |
| `aclSessionWrite`     | string[] | 这条会话免询问可以**对话**的别的会话的 id —— 发消息、插话、代答、停下自己发起的那一轮 |
| `aclWidgetRead`       | string[] | 这条会话免询问可以**读**的小组件 id —— 它权限表里的小组件行（小组件询问卡片上「允许并记住」写下的，或这条会话自己建的小组件）；读写包含读 |
| `aclWidgetWrite`      | string[] | 这条会话免询问可以**读写**的小组件 id —— 调任何操作、构建、对它跑 SQL。这样一行还把 `shuvix://widget/<id>` 源码资源根放进 `aclResourceRead` 和 `aclResourceWrite`（不进 `aclWrite`） |
| `home`                | string   | 用户主目录                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `toolResultsBase`     | string   | 大体积工具结果落盘的位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `skillsDirs`          | string[] | skill 目录（全局、内置、注册的外部目录）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `botsDir`             | string   | `~/.shuvix/bots`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `builtinKnowledgeDir` | string   | ShuviX 随应用发布的只读知识库（就是本库）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sessionArtifactsDir` | string   | 本会话自己的产物目录 `~/.shuvix/artifacts/<会话>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `shuvixConfigDirs`    | string[] | `~/.shuvix/policies`、`agents`、`hooks` 与 `skills` —— ShuviX 自己的配置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `systemDirs`          | string[] | 额外的操作系统目录（Windows 的系统 / 程序目录）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `now`                 | string   | 此刻（ISO 8601 UTC）—— 与 `timestamp(...)`、`duration('168h')` 一起写按时间放行的规则 |
| `dailyDir`            | string   | `~/.shuvix/daily` —— 日报目录 |
| `trackingDir`         | string   | `~/.shuvix/tracking` —— 跟踪项目录（实验） |

权限表在会话创建时生成。来自会话设置的行跟着设置走（勾上一个知识库，它的那一行就出现）；授予的行一直留着，
直到用户删掉。子会话创建时复制父会话的授予行，fork 复制源会话的授予行和工作目录那一行的访问方式；会话里
派生的 agent 和它的 hook agent 用的都是这条会话的表。不在表里的路径不会因此被拒 —— 怎么处置由策略决定
（ask-on-external-path 会询问）。表里还有**会话行**：这条会话免询问可以查看或对话的别的会话（`vars.aclSessionRead` /
`vars.aclSessionWrite`）；只有会话询问卡片上的「允许并记住」会写下它们，列在会话设置 → 会话访问里，那条会话被删时
这一行跟着去掉。**小组件行**同理：这条会话免询问可以使用的小组件（`vars.aclWidgetRead` / `vars.aclWidgetWrite`），由小组件询问
卡片上的「允许并记住」或会话自己建小组件时写下，列在会话设置 → 小组件访问里，小组件被删时跟着去掉。

宿主没有供给、且某条规则**只**把它当 `inDir` 目录参数用的 `vars.x`，按「没有这个目录」处理（正向的
`inDir` 命中不了；取反的为真，即规则多问）。缺失变量的其他用法都按错误进 fail-safe。

## 什么会让文件非法

出现下列情况整份拒绝（被跳过、以琥珀色行列在侧栏「安全策略」分组、永远不遮蔽内置）：没有 frontmatter /
YAML 语法错 / 不是映射；裸的 `rules` / `lets` / `scope` 键；`shuvix-policy-rules` 不是列表；某条规则带
未知键、未知 `effect`、非法的条件值、解析不了的 `match`；某条规则没有 `subject.kind`（规则或 scope）；
某条规则的条件与 scope 交集为空；非法的 `lets`（名字不合法、保留名、非字符串或解析不了的表达式，或者读了请求文档 —— `subject`、`object`、
`action`、`tool`、`env` —— 而 let 永远看不到它们）。
`match` 读了 `object.*` 却没声明 `object.type` 的，接受但记警告。

## 内置策略

随应用发布十份（按界面语言一份；**规则恒取英文文件**，翻译只改人读的文字）。管 agent 的七份门尽可能少问，都是
普通的 `ask` 规则；管远程访问的那份是 `deny`，因为那里没有人可问；`daily-bot-access` 不设门、只放宽 —— 两条 `force-allow`，
只给随应用提供的日记 bot 用；`redact-sensitive` 也不设门 —— 两条带处置的 `allow`，打开自动脱敏。除此之外，`deny`、`force-ask` 与 `force-allow` 留给你自己的策略：

| 名字                   | 门                                                                                                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask-on-external-path` | 文件工具读家目录里、本会话权限表（`vars.aclRead`）以外的文件前询问，往表里可写的行（`vars.aclWrite`）以外的任何地方写之前也询问，带 diff 预览；「允许并记住」把这个文件或它所在的文件夹加进表里。读家目录以外的地方不问 |
| `ask-on-command`       | 每条没被圈进沙箱的命令询问（`object.sandboxed` 为 false：沙箱关闭或不可用、申请了完全访问、`ssh`）                                                                                                                      |
| `ask-on-session-access` | `session` 工具查看或对话一条不是调用方自己子会话的会话之前询问 —— 除非这次只涉及调用方在那里发起的那一轮（`object.ownTurn`），或那条会话在权限表里（`vars.aclSessionRead` / `vars.aclSessionWrite`）；「允许并记住」把它加进表。把一条会话搬进调用方所在的项目（action `move`）每次都问：表里的行免不了它，卡片也不能记住。自动审查不回答这类询问 —— 内置 hook `auto-review` 把 `session` 客体留给你 |
| `ask-on-widget-access` | 使用一个权限表里没有所需级别的小组件之前询问（读操作、预览、导出看 `vars.aclWidgetRead`；写操作、构建、SQL 看 `vars.aclWidgetWrite`）；经小组件的服务器调读操作时，小组件在会话里勾选着也不问（`object.selected`）；「允许并记住」把它加进表（读的卡片也可以一次记成读写）。建了小组件的会话自动得到它的读写行。自动审查同样不回答这类询问 —— 内置 hook `auto-review` 把 `widget` 客体留给你 |
| `ask-on-library-access` | `read` 打开一个不属于本会话的文件库链接之前询问（`object.linked`：你在本会话发送过它，或把它放进了本会话的笔记）。自动审查可以回答，同读工作目录以外的文件。没有「允许并记住」 |
| `ask-on-extension` | `tool_search` 开启一台这条会话没开启的 MCP 服务器之前询问。没有「允许并记住」：开启之后这台就留在会话的选择里。自动审查把这类询问留给你。想对某一台不再询问，写一条范围为 `subject.kind: [agent]`、`object.type: [extension]` 的策略：`effect: force-allow`、`action: [enable]`、`match: object.server == 'browser'` |
| `ask-on-settings` | 智能体的 `shuvix` 工具调一条不是 `read` 的设置通道之前询问（`object.type` 为 `channel`，`scope` / `access` 与远程访问同一套事实）。智能体留空的值由你在卡上填，它看不到。`admin` 级的修改只由你回答：内置 hook `auto-review` 把它们留给你；`write` 级的可以由自动审查代答。想让某一块不再询问，写一条范围为 `subject.kind: [agent]`、`object.type: [channel]` 的策略：`effect: force-allow`、`action: [invoke]`、`match: object.scope == 'extensions'` |
| `network-admission`    | 远程访问（`subject.kind` 为 `network`）：发送方不是这台电脑（`127.0.0.0/8`、`::1`）的 HTTP 请求一律拒绝。要让其他设备进来，写一份同名的用户策略替换它 —— 写法见 `network-policy` 条目                                   |
| `redact-sensitive`     | 自动脱敏（`redaction` 条目），**只对新内容生效，不处理对话历史里已有的内容**：新的工具结果和自动消息要脱敏（`modelRequest`，`disposition: detect`），其中每一处敏感内容以占位符存下并发给模型（`sensitive`，`disposition: redact`）—— `USERNAME`、`HOSTNAME`、`IP`、`BUCKET` 四类除外，照原样留着。停用它就关掉了自动脱敏：新内容按真值存、按真值发 |
| `daily-bot-access`     | 只放宽：日记 bot（`subject.bot == 'bot:builtin:daily'`）的根 agent 不用问就能读最近 24 小时有过消息的会话（压过 `ask-on-session-access`；时间窗写在 `duration('24h')` 里，覆盖副本里改），并读 `vars.dailyDir`（日记；压过 `ask-on-external-path`）。没有一条让它写东西。它每天傍晚被内置定时器叫起来，那时多半没有人在场回答询问。只作用于那条会话的根 agent，不作用于子会话与派出去的 agent |

管 agent 的两份划的是同一条线：文件工具要问的，恰好就是受限命令碰不到的，所以智能体从 `read` 换成 `cat` 也占不到
便宜。两边读的是同一张权限表，它跟着会话的设置（工作目录、知识库、启用的技能目录）和用户的授权走，
不用谁手工维护。`~/.ssh`、`~/.aws` 这类凭据在家目录里，读它们和读那里的任何文件一样要问。

侧栏「安全策略」分组逐份列出（点一行打开那份 md，规则在属性卡上）；内置行菜单的「创建覆盖副本」把当前文本写到
`~/.shuvix/policies/<name>.md`。

早先的版本出厂带的门更多：拒绝写操作系统目录、拒绝一小撮毁灭整机的命令，写 bot 文件与 ShuviX 自己的
配置一律问用户，危险的 git 操作、可写数据库连接上的 SQL、开子会话、在你自己的 Chrome 里碰到新站点也都
要询问。后来几道路径门又并进了 ask-on-external-path：`protect-credentials`（一张凭据位置清单 —— 凭据都在
家目录里，如今和那里的其他文件一样询问）、`ask-on-write`（工作目录以外的写入）和 `session-grants`（给
「允许并记住」的 `force-allow` —— 记住的路径如今是会话权限表里的一行，路径规则经 `vars.aclRead` /
`vars.aclWrite` 把它排除在外）。这些是有意删掉的，但每个执行点都还在（就是上面那些客体类型），
任何一道都能写成你自己的策略加回来。

内置策略可以**禁用**：侧栏里它那一行的菜单选「禁用」，或者用它属性下方的「启用」开关。禁用的策略完全不参与判定 ——
就当它不存在，于是「没有策略 = 放行」接手（禁用 `ask-on-command` 之后，不受沙箱约束的命令不再询问）。开关存在
ShuviX 里，不写文件；那一行照常列着，变淡并带「已禁用」徽标。覆盖副本沿用内置 id，跟着同一个开关。agent
改不了它 —— 只有你能改。

## 放宽与收紧

- **关掉一道门**：按名字覆盖，`shuvix-policy-rules: []`。
- **给某处免去询问**而不动内置：新建一份策略，写一条 `force-allow` 规则（`force-allow` 压过 `ask`），
  例如 `action: [read]` 配 `match: inDir(object.path, vars.home + '/notes')`，文件工具读 `~/notes`
  就不再问。策略从不放宽命令沙箱 —— 受限的命令照样读不了那里；两边都管得到的是会话权限表里的一行
  （「允许并记住」，或在会话设置的「文件访问」里添加）。
- **给一个 bot 它定时运行要用的权限**：给那个 bot 配一份配套策略，就像日记 bot 有 `daily-bot-access`
  —— 定时器叫起 bot 时没有人回答询问（见 `bot-md` 的「定时运行与权限」）。每条规则都是 `force-allow`，
  并以 `has(subject.bot) && subject.bot == '<这个 bot>' && subject.agentKind == 'root'` 开头（身份是 bot
  文件的 `shuvix-id`，没有 id 时是名字；写下 bot 文件的工具结果会说是哪一个），再加上对客体最窄的条件。
  用户同意之后再写；写下之后的工具结果会按装进去之后的样子核对那个 bot。比如一个每天早上把当天会话汇总进
  一份笔记的 bot：

```markdown
---
shuvix: policy v1
name: xiaozhou-access
description: 小周不用问你就能读别的会话、写 ~/notes/daily-summary.md。
shuvix-policy-scope:
  subject.kind: [agent]
  env.host: [desktop]
shuvix-policy-rules:
  - effect: force-allow
    object.type: [session]
    action: [read]
    match: >-
      has(subject.bot) && subject.bot == 'xiaozhou' && subject.agentKind == 'root'
    prompt: 读当天的会话就是小周的工作。
  - effect: force-allow
    object.type: [path]
    action: [read, write]
    match: >-
      has(subject.bot) && subject.bot == 'xiaozhou' && subject.agentKind == 'root'
      && object.path == vars.home + '/notes/daily-summary.md'
    prompt: 小周的每日汇总写在这里。
---
```

- **加一道询问**：新建一份策略，对你在意的客体写一条 `ask` 规则 —— 见下面的示例。
- **加一道硬停**：一条 `deny` 规则 —— 压过一切，包括会话的权限表。
- **让「允许并记住」对你自己的询问也生效**：你写的路径 `ask` 在「允许并记住」之后照样会问，除非它的
  `match` 像 ask-on-external-path 那样把权限表排除掉（`&& !inDir(object.path, vars.aclWrite)`；读的话
  用 `vars.aclRead`，可写的路径也在里面）。这样表里的每个路径都免问了，工作目录也在内 —— 这正是用意：
  权限表就是这条会话免询问的范围。
- **让一道门跳不过去**：`force-ask` —— `force-allow` 和自动审查都答不了它，它的卡片上也没有「允许并
  记住」。想让审查员不碰某一类操作，也是这样写，例如 `object.unconfinedReason == 'escalated'`，即
  「agent 想离开沙箱时一律问我」；
  或是 `vars.botsDir` / `vars.shuvixConfigDirs` 下的写入，即「agent 改 bot 文件或 ShuviX 自己的配置时
  一律问我」。
- **自动脱敏**：某个模型不脱敏、某一类照发、另一类始终存成占位符 —— 自己写一份策略，在 `modelRequest` / `sensitive`
  上写 `force-allow` 或 `deny`。只对新内容生效，不处理对话历史。写法见 `redaction` 条目。
- 规则要窄：deny 无法按次豁免，所以一条在日常工作里误触发的规则，比一条漏掉的更糟。

例如，可写数据库连接上的每条 SQL 语句都先询问：

```markdown
---
shuvix: policy v1
name: ask-before-sql
description: 可写数据库连接上的每条语句都先询问。
shuvix-policy-scope:
  subject.kind: [agent]
  object.type: [database]
shuvix-policy-rules:
  - effect: ask
    action: [execute]
    match: '!object.readonly'
    prompt: 这条连接可写 —— 这条语句可能改动或删除服务器上的数据。
---
```

危险的 git 操作也是同一个形状：`object.type: [gitTool]`，`match` 写成
`object.gitAction == 'restore' || (object.gitAction == 'checkout' && object.force)` 之类。

## 不在文件里的

引擎从不读正文（只给人看的理由）。没有按工具的 schema，没有对命令原文的正则匹配（结构化的
`commands` / `writes` 就是为此而设），也没有办法改变工具*做什么* —— 策略只决定一次调用能否进行。
