---
shuvix: okf v0.2
type: Guide
title: 'リモートアクセスのチャネル —— scope ごとのすべての呼び出しとそのアクセス区分'
description: 'リモートのブラウザーが呼べるすべてのチャネルを `object.scope`（ShuviX のどの部分か）ごとの節にまとめ、それぞれに `object.access`（read / write / admin）を付けたもの。各節にはそのグループ、HTTP ルート、キーで決まる設定項目も載せています —— リモートアクセスのポリシーを書くとき、ある呼び出しがどの scope のどの段階に入るかを調べるときに参照します。'
tags: [shuvix, policy, security, network, remote-access, reference]
status: stable
sources:
  - resource: https://github.com/wangdongdongc/ShuviX/blob/main/apps/desktop/src/shared/channelAccess.ts
    title: channelAccess.ts —— 各チャネルの scope とアクセス区分
  - resource: https://github.com/wangdongdongc/ShuviX/blob/main/apps/desktop/src/shared/apiTable.ts
    title: apiTable.ts —— チャネル表
---

# リモートアクセスのチャネル

ShuviX をリモートで使うブラウザーは、すべてを**チャネル** —— WebSocket 上の名前付きの呼び出し —— で行います。
各呼び出しは `channel` オブジェクトとして判定されます（`network-policy` エントリー参照）：`channel` が名前、`scope` が
下の小見出し、`access` が行頭の区分、`group` はチャネル名が属する技術的なグループです。

各節には順に次のものが並びます：

- `group` —— この部分に含まれる技術的なグループ（`object.group`）。グループの一部のチャネルは別の scope に属すことが
  あります（たとえば `session` グループのうち権限表の四つは `security`）。
- `route` —— この部分に入る HTTP ルート（`request` 判定点の `object.route`）。
- `read` / `write` / `admin` —— この部分の段階ごとのチャネル。
- `settings:set` + 段階 —— これらの設定項目を変える `settings:set` は、この部分・この段階として判定されます（`x.*` は
  `x.` で始まるすべてのキー）。どの節にもないキーは `system` + `admin` です。
- `agent:respondToInput` + `remember` —— 「許可して記憶」を選んだ回答は、この部分・この段階として判定されます。

三つの段階：`read` —— 見るだけで、秘密を返さない。`write` —— ユーザーのデータを変える、または何かを起こす。`admin` ——
ShuviX 自身を変える、または秘密を返す。各 scope が何を扱い、画面のどこにあるかは `network-policy` エントリーの
「scope と access」を見てください。

ルールはできるだけ `scope` と `access` に書いてください：後のバージョンで増えたチャネルもどこかの部分・どこかの段階に入って
対象になりますが、名前の一覧ではそれを取りこぼします。チャネル名を挙げるのは例外を作るときだけにします。一覧はこの
バージョンのチャネル表から生成しています。

<!-- channels:begin -->

### `app`

- group: `app`, `contextMenu`, `mdMeta`, `notification`, `pinChat`, `project`, `settings`, `shuvixMd`, `tools`
- route: `page`, `asset`, `lib`, `socket`
- read: `app:version`, `app:window-ready`, `mdMeta:get`, `notification:consumePendingOpenSession`, `notification:reportActiveSession`, `pinChat:getAlwaysOnTop`, `pinChat:getState`, `project:agentOptions`, `project:getKnownFields`, `settings:get`, `settings:getAll`, `settings:getKnownKeys`, `settings:sandboxStatus`, `shuvixMd:validate`, `tools:presentations`
- write: `app:adjust-window-width`, `app:open-external`, `app:open-folder`, `app:open-session-draft`, `app:open-settings`, `app:reveal-path`, `app:set-browser-offset`, `app:take-session-draft`, `contextMenu:popup`, `dialog:openDirectory`, `pinChat:focus`, `pinChat:pin`, `pinChat:setAlwaysOnTop`, `pinChat:unpin`

### `sessions`

- group: `agent`, `bgTask`, `calendar`, `command`, `mentions`, `message`, `redaction`, `runtime`, `session`, `suggestion`, `sync`, `tracking`
- route: `shown`
- read: `agent:askCounts`, `agent:contextStatus`, `agent:init`, `agent:newSessionDefaults`, `agent:pendingInputs`, `agent:previewChange`, `agent:systemPromptDiff`, `agent:systemPromptStatus`, `agent:unattended`, `agentMonitor:detail`, `agentMonitor:list`, `bgTask:list`, `bgTask:listAll`, `bgTask:readInvocation`, `bgTask:readLog`, `calendar:daysInMonth`, `calendar:firstEntryOnDay`, `calendar:reportDaysInMonth`, `calendar:reportOnDay`, `calendar:sessionsOnDay`, `command:list`, `message:list`, `message:listCompacted`, `message:listCompactedUserIndex`, `runtime:statuses`, `session:getById`, `session:list`, `session:mentionEntries`, `session:unread`, `sync:frame`, `tracking:list`
- write: `agent:abort`, `agent:attend`, `agent:compact`, `agent:continue`, `agent:destroy`, `agent:followUp`, `agent:getInfo`, `agent:goalStart`, `agent:prompt`, `agent:rebuildSystemPrompt`, `agent:respondToInput`, `agent:setModel`, `agent:setThinkingLevel`, `agent:steer`, `agent:subAgentPrompt`, `agent:withdrawQueued`, `bgTask:clearDone`, `bgTask:dismiss`, `bgTask:stop`, `calendar:deleteReport`, `calendar:openReport`, `message:clear`, `message:rollback`, `redaction:inspect`, `runtime:destroy`, `session:create`, `session:delete`, `session:fork`, `session:markAllRead`, `session:markRead`, `session:markUnread`, `session:updateEnabledTools`, `session:updateKnowledgeBases`, `session:updateProject`, `session:updateRuntimeEnv`, `session:updateTitle`, `subSession:destroy`, `subSession:interrupt`, `suggestion:accept`, `tracking:deleteItem`, `tracking:openFolder`, `tracking:openNote`, `tracking:setStatus`
- admin: `redaction:resolve`
- `settings:set` admin: `session.*`

### `projects`

- group: `project`
- write: `project:create`, `project:delete`, `project:update`
- admin: `project:getById`, `project:list`, `project:listArchived`

### `files`

- group: `artifact`, `download`, `files`, `fs`, `library`, `liveDoc`
- route: `media`, `preview`, `download`, `library`
- read: `artifact:list`, `artifact:read`, `files:read`, `files:scan`, `files:scanDir`, `files:unwatch`, `files:watch`, `fs:listDirectories`, `fs:locateFolder`, `library:locate`, `library:timeline`
- write: `download:cancel`, `files:copyImage`, `files:open`, `files:saveImage`, `files:write`, `library:add`, `library:pickFiles`, `liveDoc:attach`, `liveDoc:detach`, `liveDoc:respond`

### `terminal`

- group: `terminal`
- write: `terminal:create`, `terminal:destroy`, `terminal:resize`, `terminal:write`

### `browser`

- group: `browserData`, `browserHistory`, `browserView`
- read: `browser-data:cert-exceptions`, `browser-data:list-sites`, `browser-data:site-details`, `browser-data:site-info`, `browser-view:host-info`, `browser-view:is-window-open`
- write: `browser-data:clear-all`, `browser-data:clear-origin`, `browser-data:clear-site`, `browser-data:clear-site-category`, `browser-data:clear-site-data`, `browser-data:remove-cookie`, `browser-history:clear`, `browser-history:remove`, `browser-history:remove-url`, `browser-history:search-suggest`, `browser-view:activate-tab`, `browser-view:agent-devtools-clear`, `browser-view:close-tab`, `browser-view:create-tab`, `browser-view:devtools-close`, `browser-view:devtools-open`, `browser-view:go-back`, `browser-view:go-forward`, `browser-view:navigate`, `browser-view:open-internal`, `browser-view:open-session`, `browser-view:open-settings`, `browser-view:open-window`, `browser-view:reload`, `browser-view:reopen-closed-tab`, `browser-view:set-devtools-layout`, `browser-view:set-layout`, `browser-view:set-popover`, `browser-view:set-visible`, `browser-view:stop`, `browser-view:zoom`
- admin: `browser-history:list`, `browser-history:suggest`, `browser-view:agent-devtools`, `browser-view:capture`, `browser-view:get-url`, `browser-view:list-tabs`, `browser-view:proceed-unsafe`
- `settings:set` write: `browser.*`
- `settings:set` admin: `tool.browser.*`

### `widgets`

- group: `widget`, `widgetWindow`
- route: `widget`
- read: `widget:getServerStatus`, `widget:list`, `widget:listArchived`, `widgetWindow:getAlwaysOnTop`, `widgetWindow:status`
- write: `widget:delete`, `widget:exportAsVite`, `widget:exportForDownload`, `widget:open`, `widget:pickExportTarget`, `widget:rename`, `widget:revealExport`, `widget:setArchived`, `widget:startWidget`, `widget:stopServer`, `widget:stopWidget`, `widgetWindow:close`, `widgetWindow:open`, `widgetWindow:setAlwaysOnTop`, `widgetWindow:setPreferWindow`

### `knowledge`

- group: `knowledge`, `mentions`
- read: `knowledge:baseOptions`, `knowledge:list`, `knowledge:listLibrarians`, `knowledge:mentionEntries`
- write: `knowledge:createBase`, `knowledge:createEntry`, `knowledge:createFolder`, `knowledge:openFolder`, `knowledge:openNote`, `knowledge:revealFile`

### `agents`

- group: `bot`, `mdMeta`, `subAgent`, `trigger`
- read: `bot:list`, `bot:listArchived`, `subAgent:getSource`, `subAgent:list`, `subAgent:listInvalid`, `trigger:logs`, `trigger:status`
- write: `bot:openFolder`, `subAgent:openBuiltinNote`, `subAgent:openFolder`, `trigger:clearLogs`
- admin: `bot:archive`, `bot:createNew`, `bot:deleteArchived`, `bot:deleteByFile`, `bot:deleteSessions`, `bot:openNote`, `bot:restore`, `mdMeta:setFill`, `mdMeta:unsetFill`, `subAgent:create`, `subAgent:createSource`, `subAgent:delete`, `subAgent:deleteByFile`, `subAgent:openNote`, `subAgent:save`
- `settings:set` admin: `bots.*`, `general.defaultChatAgent`, `general.defaultProjectAgent`, `triggers.*`

### `extensions`

- group: `chromeExtension`, `dbCredential`, `mcp`, `skill`, `tools`, `webSearch`
- read: `chromeExtension:status`, `mcp:getTools`, `skill:getDefaultDir`, `skill:list`, `skill:listExternalDirs`, `skill:listGrouped`, `skill:parseMarkdown`, `tools:definitions`, `tools:list`
- write: `skill:pickExternalDir`
- admin: `chromeExtension:repair`, `dbCredential:add`, `dbCredential:delete`, `dbCredential:list`, `dbCredential:testConnection`, `dbCredential:update`, `mcp:add`, `mcp:connect`, `mcp:delete`, `mcp:disconnect`, `mcp:list`, `mcp:update`, `skill:addExternalDir`, `skill:deleteDefault`, `skill:openNote`, `skill:removeExternalDir`, `skill:setGroupEnabled`, `skill:update`, `webSearch:config`, `webSearch:deleteKey`, `webSearch:setKey`, `webSearch:test`
- `settings:set` admin: `webSearch.*`

### `models`

- group: `provider`
- read: `provider:listAvailableModels`, `provider:listClassifierModels`, `provider:listModels`, `provider:oauthStatus`
- admin: `provider:add`, `provider:addModel`, `provider:delete`, `provider:deleteModel`, `provider:getById`, `provider:listAll`, `provider:listEnabled`, `provider:oauthAnswer`, `provider:oauthCancel`, `provider:oauthLogin`, `provider:oauthLogout`, `provider:syncModels`, `provider:toggleEnabled`, `provider:toggleModelEnabled`, `provider:updateConfig`, `provider:updateModelCapabilities`
- `settings:set` admin: `general.defaultModel`, `general.defaultProvider`, `general.defaultThinkingLevel`, `provider.*`

### `security`

- group: `hook`, `mdMeta`, `network`, `policy`, `session`
- read: `hook:getSource`, `hook:list`, `hook:listInvalid`, `network:status`, `policy:getSource`, `policy:list`, `policy:listInvalid`, `session:listAcl`
- write: `hook:openBuiltinNote`, `hook:openFolder`, `policy:openBuiltinNote`, `policy:openFolder`
- admin: `hook:create`, `hook:delete`, `hook:deleteByFile`, `hook:openNote`, `mdMeta:setEnabled`, `network:setEnabled`, `network:setPort`, `policy:create`, `policy:delete`, `policy:deleteByFile`, `policy:openNote`, `session:grantAcl`, `session:removeAclEntry`, `session:setAclAccess`
- `settings:set` admin: `general.classifierModel`, `general.classifierProvider`, `network.*`, `sandbox.*`
- `agent:respondToInput` + `remember`: admin

### `preferences`

- group: `tts`
- read: `tts:getQwen3Status`, `tts:getQwen3Voices`
- write: `tts:abort`, `tts:cancelSetupQwen3`, `tts:speakOnce`
- admin: `tts:setupQwen3`
- `settings:set` write: `appearance.*`, `general.darkTheme`, `general.fontSize`, `general.language`, `general.lightTheme`, `general.theme`, `general.uiZoom`, `notification.*`, `shuvix.figureExport.*`, `shuvix.mobile.*`, `voice.*`, `window.*`

### `telegram`

- group: `telegram`
- read: `telegram:listBots`
- admin: `telegram:addBot`, `telegram:deleteBot`, `telegram:updateBot`, `telegram:validateToken`

### `system`

- group: `appLog`, `classifierLog`, `config`, `httpLog`, `runtimeEnv`, `settings`, `update`
- read: `appLog:info`, `appLog:tail`, `classifierLog:get`, `classifierLog:list`, `classifierLog:scenes`, `config:buildExportSnapshot`, `config:parseImportPayload`, `config:planImport`, `httpLog:get`, `httpLog:list`, `runtimeEnv:list`, `update:getLastEvent`
- write: `classifierLog:clear`, `httpLog:clear`, `update:check`
- admin: `config:applyImport`, `config:buildExportPayload`, `runtimeEnv:create`, `runtimeEnv:delete`, `runtimeEnv:importImage`, `runtimeEnv:prepare`, `runtimeEnv:setDefault`, `runtimeEnv:start`, `runtimeEnv:stop`, `runtimeEnv:update`, `settings:set`, `update:download`, `update:install`
- `settings:set` admin: `httpLog.*`, `updates.*`

<!-- channels:end -->
