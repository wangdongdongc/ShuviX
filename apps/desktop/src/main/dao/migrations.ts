import { randomUUID } from 'crypto'
import Database from 'better-sqlite3'
import { createLogger } from '../logger'

const log = createLogger('Migration')

export interface Migration {
  version: number
  description: string
  up: (db: Database.Database) => void
}

/**
 * 增量迁移脚本列表
 *
 * 规则：
 * 1. version 从 1 开始严格递增，不可跳号、不可乱序
 * 2. 新迁移只能追加到数组末尾，已发布的迁移不可修改
 * 3. up() 应保持幂等（使用 IF NOT EXISTS / try-catch），因为失败重试会再次执行
 * 4. 只写原始 SQL，不引用应用层代码（Service / DAO）
 * 5. ALTER TABLE ADD COLUMN 必须带 DEFAULT 值
 *
 * 添加新迁移示例：
 * ```ts
 * {
 *   version: 2,
 *   description: '为 sessions 表添加 tags 列',
 *   up: (db) => {
 *     db.exec(`ALTER TABLE sessions ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`)
 *   }
 * }
 * ```
 */
export const migrations: Migration[] = [
  {
    version: 1,
    description: '基线：创建所有初始表和索引',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          projectId TEXT DEFAULT NULL,
          provider TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          systemPrompt TEXT NOT NULL DEFAULT 'You are a helpful assistant.',
          modelMetadata TEXT NOT NULL DEFAULT '',
          settings TEXT NOT NULL DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          sessionId TEXT NOT NULL,
          role TEXT NOT NULL,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          metadata TEXT DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          displayName TEXT NOT NULL DEFAULT '',
          apiKey TEXT DEFAULT '',
          baseUrl TEXT DEFAULT '',
          apiProtocol TEXT NOT NULL DEFAULT 'openai-completions',
          isBuiltin INTEGER NOT NULL DEFAULT 1,
          isEnabled INTEGER DEFAULT 1,
          sortOrder INTEGER DEFAULT 0,
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS provider_models (
          id TEXT PRIMARY KEY,
          providerId TEXT NOT NULL,
          modelId TEXT NOT NULL,
          isEnabled INTEGER DEFAULT 0,
          sortOrder INTEGER DEFAULT 0,
          capabilities TEXT DEFAULT '{}',
          FOREIGN KEY (providerId) REFERENCES providers(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS http_logs (
          id TEXT PRIMARY KEY,
          sessionId TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          payload TEXT NOT NULL,
          response TEXT NOT NULL DEFAULT '',
          inputTokens INTEGER DEFAULT 0,
          outputTokens INTEGER DEFAULT 0,
          totalTokens INTEGER DEFAULT 0,
          createdAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          path TEXT NOT NULL,
          systemPrompt TEXT NOT NULL DEFAULT '',
          dockerEnabled INTEGER NOT NULL DEFAULT 0,
          dockerImage TEXT NOT NULL DEFAULT '',
          sandboxEnabled INTEGER NOT NULL DEFAULT 1,
          settings TEXT NOT NULL DEFAULT '{}',
          archivedAt INTEGER NOT NULL DEFAULT 0,
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_servers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          type TEXT NOT NULL DEFAULT 'stdio',
          command TEXT NOT NULL DEFAULT '',
          args TEXT NOT NULL DEFAULT '[]',
          env TEXT NOT NULL DEFAULT '{}',
          url TEXT NOT NULL DEFAULT '',
          headers TEXT NOT NULL DEFAULT '{}',
          isEnabled INTEGER NOT NULL DEFAULT 1,
          cachedTools TEXT NOT NULL DEFAULT '[]',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ssh_credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 22,
          username TEXT NOT NULL,
          authType TEXT NOT NULL DEFAULT 'password',
          password TEXT NOT NULL DEFAULT '',
          privateKey TEXT NOT NULL DEFAULT '',
          passphrase TEXT NOT NULL DEFAULT '',
          metadata TEXT NOT NULL DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS message_steps (
          id TEXT PRIMARY KEY,
          sessionId TEXT NOT NULL,
          role TEXT NOT NULL,
          type TEXT NOT NULL,
          content TEXT NOT NULL,
          model TEXT NOT NULL DEFAULT '',
          metadata TEXT DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS telegram_bots (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          token TEXT NOT NULL,
          username TEXT NOT NULL DEFAULT '',
          allowedUsers TEXT NOT NULL DEFAULT '[]',
          isEnabled INTEGER NOT NULL DEFAULT 1,
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(sessionId);
        CREATE INDEX IF NOT EXISTS idx_message_steps_session ON message_steps(sessionId);
        CREATE INDEX IF NOT EXISTS idx_provider_models_provider ON provider_models(providerId);
        CREATE INDEX IF NOT EXISTS idx_http_logs_createdAt ON http_logs(createdAt DESC);
      `)

      // 兼容旧数据库：ssh_credentials 可能缺少 metadata 列
      try {
        db.exec(`ALTER TABLE ssh_credentials ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'`)
      } catch {
        // 列已存在，忽略
      }
    }
  },
  {
    version: 2,
    description: '新增 db_credentials 表（远程 MySQL/PostgreSQL 凭据）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS db_credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          dbType TEXT NOT NULL,
          host TEXT NOT NULL DEFAULT '',
          port INTEGER NOT NULL DEFAULT 0,
          username TEXT NOT NULL DEFAULT '',
          password TEXT NOT NULL DEFAULT '',
          database TEXT NOT NULL DEFAULT '',
          authType TEXT NOT NULL DEFAULT 'password',
          token TEXT NOT NULL DEFAULT '',
          connStr TEXT NOT NULL DEFAULT '',
          readonly INTEGER NOT NULL DEFAULT 1,
          metadata TEXT NOT NULL DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_db_credentials_name ON db_credentials(name);
      `)
    }
  },
  {
    version: 3,
    description: '新增 mcp_server_logs 表（MCP 对外服务工具调用日志）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_server_logs (
          id TEXT PRIMARY KEY,
          sessionId TEXT NOT NULL DEFAULT '',
          clientName TEXT NOT NULL DEFAULT '',
          clientVersion TEXT NOT NULL DEFAULT '',
          toolName TEXT NOT NULL DEFAULT '',
          arguments TEXT NOT NULL DEFAULT '',
          result TEXT NOT NULL DEFAULT '',
          isError INTEGER NOT NULL DEFAULT 0,
          durationMs INTEGER NOT NULL DEFAULT 0,
          createdAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_mcp_server_logs_created ON mcp_server_logs(createdAt);
      `)
    }
  },
  {
    version: 4,
    description: '为 providers、mcp_servers、telegram_bots 表添加 metadata 列',
    up: (db) => {
      db.exec(`ALTER TABLE providers ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'`)
      db.exec(`ALTER TABLE mcp_servers ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'`)
      db.exec(`ALTER TABLE telegram_bots ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'`)
    }
  },
  {
    version: 5,
    description: '为 messages 和 message_steps 表添加 archived 列（Full Compaction）',
    up: (db) => {
      db.exec(`ALTER TABLE messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`)
      db.exec(`ALTER TABLE message_steps ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`)
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_session_archived ON messages(sessionId, archived)`
      )
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_message_steps_session_archived ON message_steps(sessionId, archived)`
      )
    }
  },
  {
    version: 6,
    description: '新增 custom_sub_agents 表（子智能体配置）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS custom_sub_agents (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          displayName TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          systemPrompt TEXT NOT NULL DEFAULT '',
          tools TEXT NOT NULL DEFAULT '[]',
          maxTurns INTEGER NOT NULL DEFAULT 40,
          isBuiltin INTEGER NOT NULL DEFAULT 0,
          isEnabled INTEGER NOT NULL DEFAULT 1,
          metadata TEXT NOT NULL DEFAULT '{}',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        );
      `)
      // 原本此处种子了内置 explore 子智能体，v10 迁移已将其移至代码定义
      // (src/main/subagent/builtins/)，并清除 isBuiltin=1 的 DB 行。
    }
  },
  {
    version: 7,
    description: '将 projects.systemPrompt 列从 plain text 转为 JSON 信封 {sections:[]}',
    up: (db) => {
      // 老 plain text 内容直接清空(用户决策),改为标准空信封
      db.exec(`UPDATE projects SET systemPrompt = '{"sections":[]}'`)
    }
  },
  {
    version: 8,
    description: '删除 projects.sandboxEnabled 列(改用会话级 settings.autoAllow 统一控制)',
    up: (db) => {
      // SQLite 3.35+ 支持 DROP COLUMN(better-sqlite3 内置版本满足)
      db.exec(`ALTER TABLE projects DROP COLUMN sandboxEnabled`)
    }
  },
  {
    version: 9,
    description: '新增 widgets 表（AI 创建的常驻迷你 Web 小工具）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS widgets (
          id           TEXT PRIMARY KEY,
          name         TEXT NOT NULL,
          description  TEXT NOT NULL DEFAULT '',
          entryFile    TEXT NOT NULL DEFAULT 'index.tsx',
          createdAt    INTEGER NOT NULL,
          updatedAt    INTEGER NOT NULL,
          lastOpenedAt INTEGER NOT NULL DEFAULT 0,
          openCount    INTEGER NOT NULL DEFAULT 0,
          archivedAt   INTEGER NOT NULL DEFAULT 0,
          metadata     TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_widgets_lastOpenedAt ON widgets(lastOpenedAt DESC);
      `)
    }
  },
  {
    version: 10,
    description:
      '为 mcp_servers 表添加 isBuiltin 列并种子内置 Tavily MCP；将内置 sub-agent 迁移至代码定义',
    up: (db) => {
      // 1. 扩展 mcp_servers：isBuiltin 标记内置 server（不可删除，除 env/isEnabled 外字段只读）
      db.exec(`ALTER TABLE mcp_servers ADD COLUMN isBuiltin INTEGER NOT NULL DEFAULT 0`)

      const now = Date.now()

      // 2. 种子：内置 Tavily MCP（远程 HTTP endpoint，{{TAVILY_API_KEY}} 在连接时替换）
      db.prepare(
        `INSERT OR IGNORE INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, 'http', '', '[]', ?, ?, '{}', '{}', 0, 1, '[]', ?, ?)`
      ).run(
        'builtin-mcp-tavily',
        'tavily',
        JSON.stringify({ TAVILY_API_KEY: '' }),
        'https://mcp.tavily.com/mcp/?tavilyApiKey={{TAVILY_API_KEY}}',
        now,
        now
      )

      // 3. 将 v6 种子的内置 sub-agent（explore 等）从 DB 迁移至代码定义：
      //    先把用户已禁用的项名存到 settings（保留用户偏好），再删除所有 isBuiltin=1 行。
      //    此后内置 sub-agent 由 src/main/subagent/builtins/ 加载，i18n 与 prompt 随版本更新无需 DB 迁移。
      interface BuiltinRow {
        name: string
        isEnabled: number
      }
      const builtinRows = db
        .prepare('SELECT name, isEnabled FROM custom_sub_agents WHERE isBuiltin = 1')
        .all() as BuiltinRow[]
      const disabledNames = builtinRows.filter((r) => r.isEnabled === 0).map((r) => r.name)
      if (disabledNames.length > 0) {
        db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).run(
          'subagent.builtinDisabled',
          JSON.stringify(disabledNames)
        )
      }
      db.exec(`DELETE FROM custom_sub_agents WHERE isBuiltin = 1`)
    }
  },
  {
    version: 11,
    description: '禁用 pi-ai 0.71 已移除的 google-gemini-cli / google-antigravity provider',
    up: (db) => {
      const removed = ['google-gemini-cli', 'google-antigravity']
      const stmt = db.prepare(
        `UPDATE providers SET isEnabled = 0, updatedAt = ? WHERE name = ? AND isEnabled = 1`
      )
      const now = Date.now()
      for (const name of removed) {
        const result = stmt.run(now, name)
        if (result.changes > 0) {
          log.warn(
            `Provider "${name}" 已被 pi-ai 0.71 移除，自动禁用。如需继续使用请通过自定义 provider 重新接入。`
          )
        }
      }
    }
  },
  {
    version: 12,
    description:
      '废弃 custom_sub_agents 表：sub-agent 改由文件系统管理（resources/agents + ~/.shuvix/agents/<name>/AGENT.md）',
    up: (db) => {
      // 用户自定义 sub-agent 不做数据迁移 —— 用户需在 ~/.shuvix/agents/ 下重建 AGENT.md。
      // 历史 tool_use 消息（toolName='explore'/'research'/<custom>）不改写，依赖 ToolCallBlock fallback
      // (presentation?.label || toolName) + Wrench 默认图标渲染。
      db.exec(`DROP TABLE IF EXISTS custom_sub_agents`)
      // 旧 settings key 设为孤儿（无副作用），如需洁癖可一并清理
      db.prepare(`DELETE FROM settings WHERE key = ?`).run('subagent.builtinDisabled')
    }
  },
  {
    version: 13,
    description:
      '废弃 widgets 表：widget 改由文件系统管理（<dir>/widget.json + <dir>/schema.sql + widgets/.config.json）',
    up: (db) => {
      // 不做数据迁移（明确的产品决定）。身份字段本来就有同名副本落在每个 widget 目录的
      // widget.json 里，扫描即可恢复；仅 DB 独有的三类状态就此丢弃：
      //   - metadata.dbSchema → 已建库的 widget 失去自愈重放，需重跑一次 db-init
      //   - archivedAt        → 已归档的 widget 会重新出现在活跃列表里
      //   - lastOpenedAt      → 卡片排序退回按创建时间
      db.exec(`DROP TABLE IF EXISTS widgets`)
    }
  },
  {
    version: 14,
    description:
      '会话转写迁出数据库：改由 pi AgentHarness 的 JSONL 会话树承载（<userData>/data/sessions/<id>.jsonl），废弃 messages / message_steps',
    up: (db) => {
      // 不做数据迁移（明确的产品决定，早期无存量用户）。两张旧表整体丢弃：
      //   - messages / message_steps 的行模型（role+type+content+metadata）是 UI 契约，
      //     与 pi 的 AgentMessage 不同构；逐行回填会引入一层永久的兼容投影，
      //     正是本次要消除的东西。
      //   - archived 归档位随之消失：压缩改由 compaction entry + 构建期过滤表达。
      //
      // 对话内容不再进数据库：会话树是 append-only 的 entry 流，SQLite 在这里没有
      // 查询优势（ShuviX 从不按消息内容做 SQL 查询），JSONL 反而更快（一次读进内存）
      // 且可读可 diff。sessions 表继续存业务字段，leafId 由 JSONL 文件自身推导。
      db.exec(`DROP TABLE IF EXISTS messages`)
      db.exec(`DROP TABLE IF EXISTS message_steps`)
    }
  },
  {
    version: 15,
    description:
      '运行配置以会话树为唯一事实源：删除 sessions 的 provider / model / modelMetadata / systemPrompt 列',
    up: (db) => {
      // 这四列在 JSONL 会话树里都有对应表达，留着就是两份可漂移的副本：
      //   provider + model        → model_change entry
      //   modelMetadata           → thinking_level_change + active_tools_change entry
      //   systemPrompt            → 本来就是死列（写入后从无读取；实际提示词由
      //                             buildSystemPrompt() 每次现算）
      // 读当前值走 agent.init（从树上推导），改动走 agent.setModel / setThinkingLevel /
      // setEnabledTools（Agent 未创建时后端直接往树上追加 entry）。
      db.exec(`ALTER TABLE sessions DROP COLUMN provider`)
      db.exec(`ALTER TABLE sessions DROP COLUMN model`)
      db.exec(`ALTER TABLE sessions DROP COLUMN modelMetadata`)
      db.exec(`ALTER TABLE sessions DROP COLUMN systemPrompt`)
    }
  },
  {
    version: 16,
    description:
      '群聊会话改用 chat_messages 表承载转写（v2）：新建表，并**删除**既有聊天会话（不做数据迁移）',
    up: (db) => {
      // 群聊消息是**平的**：没有分叉、没有工具块/思考块、没有压缩切点 —— 会话树的那些能力
      // 一个都用不上，而「谁说的」在树的数据模型里只能靠署名侧车（消息前多写一条 custom
      // entry，投影时靠「紧邻」配对）这种补丁表达。一列 authorKind + botName 取代整套机制。
      //
      // displayName 存**落库当时**的显示名：bot md 被删或改名后，历史消息仍然显示当初那个
      // 名字（与 v1 的侧车同一条纪律，历史永不裂）。decision 是 clarify 回连的判定材料
      // （上一条 bot 消息是某个 bot 的 clarify 时，下一条无提及消息硬路由回它）。
      //
      // hop / rootId 曾是 bot 响应 bot 的两道护栏（纵向跳数 / 横向扇出计数）。接力已经
      // 取消：新写入 hop 恒为 0、rootId 恒空，两列留作遗留 —— SQLite 删列不值一次迁移。
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_messages (
          id           TEXT PRIMARY KEY,
          sessionId    TEXT NOT NULL,
          seq          INTEGER NOT NULL,
          authorKind   TEXT NOT NULL,
          botName      TEXT,
          displayName  TEXT,
          content      TEXT NOT NULL,
          decision     TEXT,
          reply        TEXT,
          inlineTokens TEXT,
          attachments  TEXT,
          isError      INTEGER NOT NULL DEFAULT 0,
          replyToId    TEXT,
          rootId       TEXT,
          hop          INTEGER NOT NULL DEFAULT 0,
          createdAt    INTEGER NOT NULL
        )
      `)
      // 会话内按 seq 取全量/区间（列表、回退区间、笔记增量窗）—— 唯一的查询形状
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_chat_messages_session_seq ON chat_messages(sessionId, seq)`
      )

      // **删除既有聊天会话**（产品裁决：不做数据迁移）。它们的转写在 JSONL 会话树里，
      // 新渲染路径没有读它的来源；留着等于在侧栏里放几条点开就空白的会话，比删掉更糟。
      // 对应的 `<userData>/data/sessions/<id>.jsonl` 成为孤儿文件 —— 与既有策略一致
      // （sessionStorage 明确不做启动扫描兜底：后果只是几个不再被引用的文本文件）。
      db.exec(`
        DELETE FROM sessions
        WHERE json_array_length(json_extract(settings, '$.bots')) > 0
      `)
    }
  },
  {
    version: 17,
    description: '子会话：sessions 增加 parentId 列（agent 经 session 工具自建的会话的父指针）',
    up: (db) => {
      // 父子是**关系**不是形态配置，所以是一列而不是 settings 键 —— 与 projectId 同层同用途
      // （指向另一行、只被列表分组消费）。另两个理由是硬的：settings 的 JSON patch 没有删键
      // 路径（见 SessionSettings.bots 的注释），而父子关系必须能被解除；级联删除要的是
      // `WHERE parentId = ?`，不是把每条会话的 JSON 拉出来扫。
      db.exec(`ALTER TABLE sessions ADD COLUMN parentId TEXT DEFAULT NULL`)
      // 唯一的查询形状：取某个会话的子会话（工具的 list、删除级联、侧栏分组）
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_parentId ON sessions(parentId)`)
    }
  },
  {
    version: 18,
    description: '订阅登录：providers 增加 oauth 列（加密的 OAuth 凭据 JSON）',
    up: (db) => {
      // OAuth 凭据与 apiKey 是并列的两种认证材料，都必须加密落库，但形状不同：apiKey 是
      // 一个用户填一次的字符串，OAuth 是一组会被刷新改写的字段（access/refresh/expires）。
      // 不塞 metadata —— 那一列是明文 JSON（customHeaders 住在里面），且会整列覆盖写，
      // 后台刷新与用户在设置里保存 headers 会互相踩。
      db.exec(`ALTER TABLE providers ADD COLUMN oauth TEXT NOT NULL DEFAULT ''`)
    }
  },
  {
    version: 19,
    description:
      '拆除旧 Bots：删除 chat_messages 表与既有聊天会话（无根 + 管线形态，不做数据迁移）',
    up: (db) => {
      // 旧 Bots（workflow 管线 + 无根聊天会话）整体拆除。bot 会话如今是一条普通有根会话
      // （settings.bot + 根档案 bot），转写在会话树里 —— chat_messages 没有读者了。
      //
      // **删除既有聊天会话**（与 v16 同一条产品裁决，不做数据迁移）：它们的转写只在这张表里，
      // 表一删，留下的就是侧栏里点开即空白的会话，比删掉更糟。两种遗留形态都算：一对一时代的
      // `$.bot`（无根）与群聊时代的 `$.bots` 名单。v19 之前不存在有根的 bot 会话，所以此刻
      // `$.bot` 有值只可能是旧形态。
      //
      // bot md 本身不受影响：`~/.shuvix/bots/` 里的文件照常解析（正文本来就是人设与记忆），
      // 用户从侧栏开一条新会话即可接着聊。孤儿文件与 v16 同样处置 ——
      // `<userData>/data/chat-attachments/<id>/` 留在盘上，不做启动扫描清理。
      db.exec(`
        DELETE FROM sessions
        WHERE (json_type(settings, '$.bot') = 'text' AND trim(json_extract(settings, '$.bot')) != '')
           OR json_array_length(json_extract(settings, '$.bots')) > 0
      `)
      db.exec(`DROP INDEX IF EXISTS idx_chat_messages_session_seq`)
      db.exec(`DROP TABLE IF EXISTS chat_messages`)
    }
  },
  {
    version: 20,
    description: '工作流换成 hook：删除旧 __workflows__ 载体项目及其笔记本会话（不做数据迁移）',
    up: (db) => {
      // workflow md 注册表整体退役（换成 ~/.shuvix/hooks 的 hook md）。它的隐藏载体项目
      // `__workflows__` 不再被 isHiddenProjectId 认得，留着会以「Workflows」之名出现在项目
      // 列表里 —— 删掉项目行与挂在它下面的笔记本会话。同 v19 的裁决：不做数据迁移，磁盘上的
      // ~/.shuvix/workflows/ 与那几条会话的 jsonl 原样留下，不做启动扫描清理。
      db.exec(`DELETE FROM sessions WHERE projectId = '__workflows__'`)
      db.exec(`DELETE FROM projects WHERE id = '__workflows__'`)
    }
  },
  {
    version: 21,
    description: '拆除旧 wiki：删除 __wiki__ 载体项目及其笔记本会话（不做数据迁移）',
    up: (db) => {
      // 旧 wiki（~/.shuvix/wikis + wiki / wiki-writer 两个内置 agent + 侧栏分组）整体下线，
      // 知识库 v2 接手。隐藏载体项目 `__wiki__` 不再被 isHiddenProjectId 认得，留着会以
      // 「知识库」之名冒到项目列表里 —— 删掉项目行与挂在它下面的笔记本会话。同 v19 / v20 的
      // 裁决：不做数据迁移，**磁盘上的 ~/.shuvix/wikis/ 原样留着**（用户的 md 随时可以自己
      // 拷进知识库），那几条会话的 jsonl 也不做启动扫描清理。
      db.exec(`DELETE FROM sessions WHERE projectId = '__wiki__'`)
      db.exec(`DELETE FROM projects WHERE id = '__wiki__'`)
    }
  },
  {
    version: 22,
    description: '种子内置能力服务器 ssh（inproc MCP，全局可用、会话默认不勾）',
    up: (db) => {
      // 「内置能力服务器」= 随产品发布、跑在进程内、按会话实例化的 MCP server（type: 'inproc'），
      // 没有 command / url / env 可配，所以除了启用位之外整行只读。
      //
      // **isEnabled = 1**，与 v10 种的 Tavily（默认 0）刻意不同：Tavily 默认关是因为没填
      // API key 之前连不上；ssh 不需要任何配置，它该立刻出现在会话的扩展能力列表里让人去勾。
      // 真正的「默认关」在**会话那一层** —— settings.enabledTools 缺省为空，不勾就没有 ssh。
      const now = Date.now()
      db.prepare(
        `INSERT OR IGNORE INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, 'ssh', 'inproc', '', '[]', '{}', '', '{}', '{}', 1, 1, '[]', ?, ?)`
      ).run('builtin-mcp-ssh', now, now)
    }
  },
  {
    version: 23,
    description: '删除 ssh_credentials 表：SSH 凭据改为复用用户自己的 ~/.ssh/config',
    up: (db) => {
      // 旧 ssh 工具把 password / privateKey / passphrase 存在这张表里，加密用的密钥却是同机
      // 明文文件（~/.shuvix/.session-state）—— 那是混淆不是保护。内置 ssh 能力服务器改为只接受
      // 用户 ~/.ssh/config 里的 host 别名，由 ssh 自己解析与认证，ShuviX 不再持有任何 SSH 秘密。
      //
      // **不做数据迁移、不做导出**（同 v19 / v20 / v21 的裁决）：这张表里是私钥和密码，
      // 把它们写进 ~/.ssh/ 是替用户动他最敏感的目录，不该由一次升级代劳。
      db.exec(`DROP TABLE IF EXISTS ssh_credentials`)
    }
  },
  {
    version: 24,
    description: 'Tavily 不再是内置 server：清掉 isBuiltin，交给用户自己管',
    up: (db) => {
      // v10 把 Tavily 种成 isBuiltin=1。那一位的含义是「随产品发布、用户不能删改」，
      // 可 Tavily 是一台 **远程第三方 endpoint** —— 与「内置」在这里应有的含义（跑在进程内、
      // 代码随产品发布、因此 annotations 可信）不是一回事。两种东西共用一个徽章，
      // 读起来就是同一类，而它们的信任级别恰好相反。
      //
      // **只清标记，不删行**：已经填过 key 的用户不该在一次升级里丢掉配置。降级之后那一行
      // 变成普通的自定义 server —— 可改、可删、不置顶、不带徽章，想要就留着，不想要点删除。
      // url 里的 `{{TAVILY_API_KEY}}` 模板对自定义 server 一样生效，所以它照常能用。
      db.exec(`UPDATE mcp_servers SET isBuiltin = 0 WHERE id = 'builtin-mcp-tavily'`)
    }
  },
  {
    version: 25,
    description: 'sessions.lastActiveAt：用户动手时间，与账本 updatedAt 拆开',
    up: (db) => {
      // 日历 / 侧栏原先把 updatedAt 当成「最后活跃」。updatedAt 是账本时间（改 title /
      // settings 就 bump），打开旧会话补 enabledTools 键也会把它刷成今天。
      // lastActiveAt 才是「用户在这条会话上动过手」；打开、补键、自动标题都不算。
      // 回填用当前 updatedAt 是有损的（今天被补键刷过的会暂时仍停在今天），接受；
      // 不读 JSONL 消息。
      db.exec(`ALTER TABLE sessions ADD COLUMN lastActiveAt INTEGER NOT NULL DEFAULT 0`)
      db.exec(`UPDATE sessions SET lastActiveAt = updatedAt WHERE lastActiveAt = 0`)
    }
  },
  {
    version: 26,
    description: 'session_day_prompts：按本地日索引用户开口，日历按天列出（不回填）',
    up: (db) => {
      // 同一会话可以出现在多个日历日上（那天真正发过用户消息）。
      // day 按写入瞬间的本机本地 YYYY-MM-DD 落，事后不用 UTC 重算。
      // 本迁移只建空表：存量 JSONL 用 scripts/backfill-session-day-prompts.mjs 一次性回填，
      // 不进 CI、不在启动时跑。
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_day_prompts (
          sessionId  TEXT    NOT NULL,
          entryId    TEXT    NOT NULL,
          day        TEXT    NOT NULL,
          timestamp  INTEGER NOT NULL,
          PRIMARY KEY (sessionId, entryId),
          FOREIGN KEY (sessionId) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_day_prompts_day
          ON session_day_prompts(day);
        CREATE INDEX IF NOT EXISTS idx_session_day_prompts_session_day
          ON session_day_prompts(sessionId, day);
      `)
    }
  },
  {
    version: 27,
    description:
      '种子内置能力服务器 browser（inproc MCP，会话默认不勾）；内置名被自定义 server 占着时让位',
    up: (db) => {
      // browser 从内置工具改成内置能力服务器：与 v22 的 ssh 同一个形状 —— 全局启用、整行只读，
      // 真正的「默认关」在会话那一层（settings.enabledTools 缺省为空，不勾就没有浏览器）。
      //
      // **撞名要先让位**。mcp_servers.name 是 UNIQUE，而 v22 用的是 INSERT OR IGNORE：已经装了
      // 一台叫 `ssh` 的自定义 server 的用户，内置 ssh 从来没种上，也没有任何提示。browser 撞名的
      // 概率更高（有人会把 Playwright MCP 起名叫 browser）。所以两台一起处理：内置行缺失、名字
      // 却被别的行占着 → 把那一行改名为 `<name>-custom`（再撞就加序号），然后种内置行。
      // 会话里既有的 `mcp:<name>` 勾选从此指向内置的那台 —— 「这个会话要一个浏览器 / ssh」，
      // 意图不变；改名后的自定义 server 仍在，用户想用可以重新勾。
      const now = Date.now()
      const hasId = db.prepare('SELECT 1 FROM mcp_servers WHERE id = ?')
      const holderOf = db.prepare('SELECT id FROM mcp_servers WHERE name = ?')
      const rename = db.prepare('UPDATE mcp_servers SET name = ?, updatedAt = ? WHERE id = ?')
      const insert = db.prepare(
        `INSERT INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, 'inproc', '', '[]', '{}', '', '{}', '{}', 1, 1, '[]', ?, ?)`
      )
      for (const { id, name } of [
        { id: 'builtin-mcp-ssh', name: 'ssh' },
        { id: 'builtin-mcp-browser', name: 'browser' }
      ]) {
        if (hasId.get(id)) continue
        const occupant = holderOf.get(name) as { id: string } | undefined
        if (occupant) {
          let freeName = `${name}-custom`
          for (let n = 2; holderOf.get(freeName); n++) freeName = `${name}-custom-${n}`
          rename.run(freeName, now, occupant.id)
        }
        insert.run(id, name, now, now)
      }
    }
  },
  {
    version: 28,
    description:
      '种子内置能力服务器 database（inproc MCP，会话默认不勾）；内置名被自定义 server 占着时让位',
    up: (db) => {
      // database 从内置工具改成内置能力服务器，与 v27 的 browser 同一个形状与同一条让位规则：
      // 内置行缺失、名字却被别的行占着 → 那一行改名为 `database-custom`（再撞就加序号），再种内置行。
      // 已保存的数据库连接（db_credentials）原样不动 —— server 在进程内读它们。
      const now = Date.now()
      const holderOf = db.prepare('SELECT id FROM mcp_servers WHERE name = ?')
      if (db.prepare('SELECT 1 FROM mcp_servers WHERE id = ?').get('builtin-mcp-database')) return
      const occupant = holderOf.get('database') as { id: string } | undefined
      if (occupant) {
        let freeName = 'database-custom'
        for (let n = 2; holderOf.get(freeName); n++) freeName = `database-custom-${n}`
        db.prepare('UPDATE mcp_servers SET name = ?, updatedAt = ? WHERE id = ?').run(
          freeName,
          now,
          occupant.id
        )
      }
      db.prepare(
        `INSERT INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, 'inproc', '', '[]', '{}', '', '{}', '{}', 1, 1, '[]', ?, ?)`
      ).run('builtin-mcp-database', 'database', now, now)
    }
  },
  {
    version: 29,
    description:
      '种子内置能力服务器 chrome（inproc MCP，用户真实的 Chrome；只由 Chrome 标签页会话的 tab 档案声明）；内置名被自定义 server 占着时让位',
    up: (db) => {
      // 与 v27 / v28 同一个形状、同一条让位规则。chrome 不出现在普通会话的扩展能力选择里（桌面自己的
      // 会话只用应用内浏览器面板），这一行存在是为了让 tab 档案的 `mcp:chrome` 按名解析得到，
      // 也给 MCP 设置页一个挂「Chrome 扩展连接状态」的位置。
      const now = Date.now()
      const holderOf = db.prepare('SELECT id FROM mcp_servers WHERE name = ?')
      if (db.prepare('SELECT 1 FROM mcp_servers WHERE id = ?').get('builtin-mcp-chrome')) return
      const occupant = holderOf.get('chrome') as { id: string } | undefined
      if (occupant) {
        let freeName = 'chrome-custom'
        for (let n = 2; holderOf.get(freeName); n++) freeName = `chrome-custom-${n}`
        db.prepare('UPDATE mcp_servers SET name = ?, updatedAt = ? WHERE id = ?').run(
          freeName,
          now,
          occupant.id
        )
      }
      db.prepare(
        `INSERT INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, 'inproc', '', '[]', '{}', '', '{}', '{}', 1, 1, '[]', ?, ?)`
      ).run('builtin-mcp-chrome', 'chrome', now, now)
    }
  },
  {
    version: 30,
    description:
      '会话存储类型：sessions 增加 storageKind 列（已有会话标为 harness-v3-jsonl；存储换代时新会话用新类型，旧会话不迁移）',
    up: (db) => {
      // 默认值即「pi 0.80 harness 的 v3 JSONL」：加列时已有的每一行都落成它，之后建的会话也是它，
      // 直到新建会话改用新的存储（见 chat-protocol 的 sessionStorageKind.ts）。只追加、不回填别的值 ——
      // 这一列说的是「这条会话的内容当初存成什么格式」，与之后换没换存储无关。
      // 列已在就跳过：user_version 被拨回 30 以前的库（e2e 的迁移用例为了重跑 v27 / v28 就这么做）
      // 会把本迁移再跑一遍，SQLite 的 ADD COLUMN 没有 IF NOT EXISTS，重复加列会让启动直接崩掉
      const columns = db.prepare(`PRAGMA table_info(sessions)`).all() as Array<{ name: string }>
      if (columns.some((c) => c.name === 'storageKind')) return
      db.exec(
        `ALTER TABLE sessions ADD COLUMN storageKind TEXT NOT NULL DEFAULT 'harness-v3-jsonl'`
      )
    }
  },
  {
    version: 31,
    description:
      'md 扩展元数据：md_attrs 表（挂在 agent / bot / hook / policy 文件 frontmatter 的 shuvix-id 上，一个顶层键一行，只补 md 没写的键）',
    up: (db) => {
      // 设计见 docs/md-metadata-design.md。身份只认文件里的 shuvix-id（UUID，或内置的
      // `<kind>:builtin:<name>`）：没有 id 的文件一条元数据都不挂，所以这里没有对象登记表、也不存类型
      // —— 类型由持有这个 id 的文件决定，复制出来的副本与原件共用同一套行。
      // scope 与 ns 进主键是因为 SQLite 改不了主键：scope 预留给项目级（'' = 全局），
      // ns 把补进 frontmatter 的键（'fm'）与宿主自己的键（'meta'，启用开关等）分开，永不撞名。
      // value 是 JSON（YAML 1.2 core 解析出来的那棵树）。只建表，不搬任何数据，也不改任何文件
      db.exec(`
        CREATE TABLE IF NOT EXISTS md_attrs (
          objectId   TEXT    NOT NULL,
          scope      TEXT    NOT NULL DEFAULT '',
          ns         TEXT    NOT NULL,
          key        TEXT    NOT NULL,
          value      TEXT    NOT NULL,
          updatedAt  INTEGER NOT NULL,
          PRIMARY KEY (objectId, scope, ns, key)
        )
      `)
    }
  },
  {
    version: 32,
    description:
      '分类器调用日志：classifier_logs 表（每次调用分类模型一行 —— 场景、对象摘要、题目与发送内容、答案、耗时、状态；供审计，与场景无关）',
    up: (db) => {
      // 通用于所有分类场景（今天只有命令风险分类 scene='command-risk'）：request / response 原样存 pi 的
      // ClassifierContext 与答案 JSON，界面按题型通用渲染，新场景不用加列、不用加页面。条数有上限（服务层修剪）
      db.exec(`
        CREATE TABLE IF NOT EXISTS classifier_logs (
          id          TEXT    PRIMARY KEY,
          createdAt   INTEGER NOT NULL,
          scene       TEXT    NOT NULL,
          sessionId   TEXT    NOT NULL DEFAULT '',
          toolCallId  TEXT    NOT NULL DEFAULT '',
          subject     TEXT    NOT NULL DEFAULT '',
          provider    TEXT    NOT NULL DEFAULT '',
          model       TEXT    NOT NULL DEFAULT '',
          request     TEXT    NOT NULL DEFAULT '',
          response    TEXT    NOT NULL DEFAULT '',
          status      TEXT    NOT NULL,
          error       TEXT    NOT NULL DEFAULT '',
          ms          INTEGER NOT NULL DEFAULT 0,
          inputTokens INTEGER NOT NULL DEFAULT 0,
          cost        REAL    NOT NULL DEFAULT 0
        )
      `)
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_classifier_logs_createdAt ON classifier_logs(createdAt DESC)'
      )
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_classifier_logs_scene ON classifier_logs(scene, createdAt DESC)'
      )
    }
  },
  {
    version: 33,
    description:
      '会话权限表：session_acl 表（一条会话被授予的访问权一条一行，kind 区分客体种类，今天只有 path）；旧会话设置里的 allowList（Read(...) / Write(...)）搬成 user 行后删掉该键',
    up: (db) => {
      // 形状见 chat-protocol 的 sessionAcl.ts。kind / access / source 都是文本：以后的网络权限之类加一个
      // kind 即可，不改表。唯一索引按 (会话, 种类, 来源, 来源键, 目标) —— 同一来源对同一目标只有一行，
      // 访问方式就地改；它以 sessionId 打头，按会话列出也走它。派生行（工作目录、会话目录、知识库、技能）
      // 不在这里生成：宿主第一次用到这条会话的权限表时按当时的设置对账补上
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_acl (
          id         TEXT    PRIMARY KEY,
          sessionId  TEXT    NOT NULL,
          kind       TEXT    NOT NULL,
          target     TEXT    NOT NULL,
          access     TEXT    NOT NULL,
          source     TEXT    NOT NULL,
          sourceKey  TEXT    NOT NULL DEFAULT '',
          attrs      TEXT    NOT NULL DEFAULT '{}',
          createdAt  INTEGER NOT NULL,
          updatedAt  INTEGER NOT NULL
        )
      `)
      db.exec(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_session_acl_entry ON session_acl(sessionId, kind, source, sourceKey, target)'
      )

      // 搬 allowList：逐行在 JS 里解析（设置是坏 JSON 的行 SQL 的 json_each 会整条语句报错），条目形态与
      // 旧的 parseAllowEntry 同一个正则 —— 历史遗留的 Bash(...) / SSH(...) 本来就不授予任何东西，丢掉。
      // 同一路径既有 Read 又有 Write 的合成一行 write。再跑一遍（user_version 被拨回）时键已删、无事可做
      const rows = db
        .prepare(`SELECT id, settings, updatedAt FROM sessions WHERE settings LIKE '%"allowList"%'`)
        .all() as Array<{ id: string; settings: string; updatedAt: number }>
      const insert = db.prepare(
        `INSERT INTO session_acl (id, sessionId, kind, target, access, source, sourceKey, attrs, createdAt, updatedAt)
         VALUES (?, ?, 'path', ?, ?, 'user', '', '{}', ?, ?)
         ON CONFLICT (sessionId, kind, source, sourceKey, target)
         DO UPDATE SET access = CASE WHEN excluded.access = 'write' THEN 'write' ELSE access END`
      )
      const dropKey = db.prepare(
        `UPDATE sessions SET settings = json_remove(settings, '$.allowList') WHERE id = ?`
      )
      for (const row of rows) {
        let settings: unknown
        try {
          settings = JSON.parse(row.settings)
        } catch {
          continue
        }
        if (!settings || typeof settings !== 'object' || !('allowList' in settings)) continue
        const list = (settings as { allowList?: unknown }).allowList
        for (const entry of Array.isArray(list) ? list : []) {
          if (typeof entry !== 'string') continue
          const m = entry.match(/^(Read|Write)\((.+)\)$/)
          if (!m) continue
          const access = m[1] === 'Write' ? 'write' : 'read'
          insert.run(randomUUID(), row.id, m[2], access, row.updatedAt, row.updatedAt)
        }
        dropKey.run(row.id)
      }
    }
  },
  {
    version: 34,
    description:
      'session_day_prompts 加 origin 列：一条用户条目是谁发的（InputOrigin 的种类：local / remote / chrome / telegram / parent-session / session / trigger），日历的「当天有人写过消息的会话数」只数人打的',
    up: (db) => {
      // 可空：旧行与会话建成那一行（entryId = 'created'）都是 NULL。不回填 —— 旧行几乎都是人打的，
      // 数「有人写过消息」时按人算（宁可让触发条件多放行一次，不让它漏掉）。再跑一遍（user_version 被拨回）时列已在
      const columns = db.prepare('PRAGMA table_info(session_day_prompts)').all() as Array<{
        name: string
      }>
      if (!columns.some((c) => c.name === 'origin')) {
        db.exec('ALTER TABLE session_day_prompts ADD COLUMN origin TEXT')
      }
    }
  },
  {
    version: 35,
    description:
      '触发日志：trigger_logs 表（触发源的一次事件命中某个 bot 的绑定、或绑定的条件出错时记一行 —— 触发源、bot、绑定、结果、运行会话、原始事件；设置 → 触发源 一页展示）',
    up: (db) => {
      // 触发源与 bot 解绑（2026-10-24）：触发源不知道谁会响应，「哪个事件叫起了哪个 bot」靠这张表让用户看见。
      // 条数有上限（服务层修剪，只留最新的一千条）
      db.exec(`
        CREATE TABLE IF NOT EXISTS trigger_logs (
          id             TEXT    PRIMARY KEY,
          createdAt      INTEGER NOT NULL,
          updatedAt      INTEGER NOT NULL,
          sourceId       TEXT    NOT NULL DEFAULT '',
          trigger        TEXT    NOT NULL,
          bot            TEXT    NOT NULL,
          botDisplayName TEXT    NOT NULL DEFAULT '',
          botFile        TEXT    NOT NULL DEFAULT '',
          bindingIndex   INTEGER NOT NULL DEFAULT 0,
          "when"         TEXT    NOT NULL DEFAULT '',
          outcome        TEXT    NOT NULL,
          sessionId      TEXT    NOT NULL DEFAULT '',
          error          TEXT    NOT NULL DEFAULT '',
          event          TEXT    NOT NULL DEFAULT '{}'
        )
      `)
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_trigger_logs_createdAt ON trigger_logs(createdAt DESC)'
      )
    }
  },
  {
    version: 36,
    description:
      '内置浏览器的历史记录：browser_history_urls（一个网址一行，访问次数只数用户自己的）+ browser_history_visits（每次访问一行，sessionId = 哪个会话的 agent 打开的）',
    up: (db) => {
      // 照 Chrome 的 History 库分两张表：地址栏建议读网址表（只看 visitCount > 0 = 用户自己去过的 ——
      // agent 打开的页面记进访问表、不加这个数，2026-10-29 用户裁定），历史记录页读访问表。保留 90 天（服务层修剪）
      db.exec(`
        CREATE TABLE IF NOT EXISTS browser_history_urls (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          url         TEXT    NOT NULL UNIQUE,
          title       TEXT    NOT NULL DEFAULT '',
          favicon     TEXT    NOT NULL DEFAULT '',
          visitCount  INTEGER NOT NULL DEFAULT 0,
          typedCount  INTEGER NOT NULL DEFAULT 0,
          lastVisitAt INTEGER NOT NULL DEFAULT 0
        )
      `)
      db.exec(`
        CREATE TABLE IF NOT EXISTS browser_history_visits (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          urlId      INTEGER NOT NULL,
          visitedAt  INTEGER NOT NULL,
          transition TEXT    NOT NULL DEFAULT 'link',
          sessionId  TEXT
        )
      `)
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_browser_history_visits_visitedAt ON browser_history_visits(visitedAt)'
      )
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_browser_history_visits_urlId ON browser_history_visits(urlId)'
      )
    }
  },
  {
    version: 37,
    description:
      '种子内置能力服务器 plan（inproc MCP，任务列表，实验，会话默认不勾）；内置名被自定义 server 占着时让位',
    up: (db) => {
      // 与 v27–v29 同一个形状、同一条让位规则：内置行缺失、名字却被别的行占着 → 那一行改名为 `plan-custom`
      // （再撞就加序号），再种内置行。任务列表见 docs/task-list-design.md
      const now = Date.now()
      const holderOf = db.prepare('SELECT id FROM mcp_servers WHERE name = ?')
      if (db.prepare('SELECT 1 FROM mcp_servers WHERE id = ?').get('builtin-mcp-plan')) return
      const occupant = holderOf.get('plan') as { id: string } | undefined
      if (occupant) {
        let freeName = 'plan-custom'
        for (let n = 2; holderOf.get(freeName); n++) freeName = `plan-custom-${n}`
        db.prepare('UPDATE mcp_servers SET name = ?, updatedAt = ? WHERE id = ?').run(
          freeName,
          now,
          occupant.id
        )
      }
      db.prepare(
        `INSERT INTO mcp_servers
           (id, name, type, command, args, env, url, headers, metadata, isEnabled, isBuiltin, cachedTools, createdAt, updatedAt)
         VALUES (?, ?, 'inproc', '', '[]', '{}', '', '{}', '{}', 1, 1, '[]', ?, ?)`
      ).run('builtin-mcp-plan', 'plan', now, now)
    }
  },
  {
    version: 38,
    description:
      'bot 会话只归属 bot：在项目里建的 bot 会话（连同它们的子会话）不再是项目的成员 —— projectId 挪进 settings.workProject（项目作为工作位置的引用），另记项目路径快照 settings.workingDirectory',
    up: (db) => {
      // 2026-10-31 用户裁定：bot 会话收拢到 bot 名下，不再归属项目；项目的设置照样经引用生效（chat-protocol
      // botSession.ts 的 projectContextIdOf）。只改这一列与设置里两个键，对话文件、权限表、日历都不动。
      // 笔记本 / Chrome 标签页形态不是 bot 会话（形态推导里它们优先），不碰
      const rows = db
        .prepare(
          `SELECT s.id AS id, s.parentId AS parentId, s.settings AS settings, s.projectId AS projectId,
                  p.path AS path
             FROM sessions s LEFT JOIN projects p ON p.id = s.projectId
            WHERE s.projectId IS NOT NULL`
        )
        .all() as Array<{
        id: string
        parentId: string | null
        settings: string | null
        projectId: string
        path: string | null
      }>
      // 解析不过（坏 JSON / 不是对象）→ null：这样的行一概不碰，改写只会把它原来那份设置冲掉
      const parse = (json: string | null): Record<string, unknown> | null => {
        try {
          const v = JSON.parse(json || '{}')
          return v && typeof v === 'object' && !Array.isArray(v) ? v : null
        } catch {
          return null
        }
      }
      const isBotRoot = (s: Record<string, unknown>): boolean =>
        typeof s.bot === 'string' &&
        s.bot.trim() !== '' &&
        !s.notebookPath &&
        (s.chromeTab === undefined || s.chromeTab === null)
      const settingsOf = new Map(rows.map((r) => [r.id, parse(r.settings)]))
      const roots = new Set(
        rows
          .filter((r) => {
            const s = settingsOf.get(r.id)
            return !r.parentId && !!s && isBotRoot(s)
          })
          .map((r) => r.id)
      )
      const update = db.prepare('UPDATE sessions SET projectId = NULL, settings = ? WHERE id = ?')
      for (const r of rows) {
        // bot 会话本身，与挂在它下面的子会话（子会话随父会话的工作位置；留在项目里会随项目被删，父会话却还在）
        if (!roots.has(r.id) && !(r.parentId && roots.has(r.parentId))) continue
        const settings = settingsOf.get(r.id)
        if (!settings) continue
        settings.workProject = r.projectId
        // 项目行已不在（悬空的 projectId）：没有路径可记，退回临时工作区
        if (r.path) settings.workingDirectory = r.path
        update.run(JSON.stringify(settings), r.id)
      }

      // 触发器开出来的运行会话打上 triggerRun（侧栏行首是定时器图标）：它的第一条用户条目是
      // 触发器发的（session_day_prompts.origin，v34 起记；会话建成那一行 entryId = 'created' 不算）。v34 之前没有
      // 记来源的那些认不出，就照普通会话列着
      // 设置是坏 JSON 的行在 SQL 里一 json_extract 就整条迁移报错 —— 拿出来在 JS 里认
      const botRoots = db
        .prepare('SELECT id, settings FROM sessions WHERE parentId IS NULL')
        .all() as Array<{ id: string; settings: string | null }>
      const firstOrigin = db.prepare(
        `SELECT origin FROM session_day_prompts
          WHERE sessionId = ? AND entryId <> 'created'
          ORDER BY timestamp ASC LIMIT 1`
      )
      const mark = db.prepare('UPDATE sessions SET settings = ? WHERE id = ?')
      for (const r of botRoots) {
        const settings = parse(r.settings)
        if (!settings || !isBotRoot(settings) || settings.triggerRun) continue
        const first = firstOrigin.get(r.id) as { origin: string | null } | undefined
        if (first?.origin !== 'trigger') continue
        settings.triggerRun = true
        mark.run(JSON.stringify(settings), r.id)
      }
    }
  },
  {
    version: 39,
    description:
      '组件成为 MCP 服务器（`widget-<id>`）：用户自己叫 `widget-…` 的服务器改名让位，会话与项目勾选里的引用跟着改',
    up: (db) => {
      // 新名字在前面加 custom-：v27–v37 的 `<名字>-custom` 在这里还带着保留前缀。引用要跟着改，否则勾选里留下的
      // `mcp:widget-x` 会落到同 id 的组件头上，而勾选算读授权。这个版本之前还没有组件服务器，所以指向别的 `widget-…`
      // 的引用（那台服务器早删了）一并抹掉
      const occupants = db
        .prepare(`SELECT id, name FROM mcp_servers WHERE name LIKE 'widget-%'`)
        .all() as Array<{ id: string; name: string }>
      const now = Date.now()
      const holderOf = db.prepare('SELECT id FROM mcp_servers WHERE name = ?')
      const rename = db.prepare('UPDATE mcp_servers SET name = ?, updatedAt = ? WHERE id = ?')
      const renamed = new Map<string, string>()
      for (const occupant of occupants) {
        let freeName = `custom-${occupant.name}`
        for (let n = 2; holderOf.get(freeName); n++) freeName = `custom-${occupant.name}-${n}`
        rename.run(freeName, now, occupant.id)
        renamed.set(occupant.name, freeName)
      }
      const rewritten = (entry: unknown): unknown[] => {
        if (typeof entry !== 'string') return [entry]
        const optOut = entry.startsWith('-mcp:')
        if (!optOut && !entry.startsWith('mcp:')) return [entry]
        const name = entry.slice(optOut ? 5 : 4)
        const next = renamed.get(name)
        if (next !== undefined) return [`${optOut ? '-' : ''}mcp:${next}`]
        return name.startsWith('widget-') ? [] : [entry]
      }
      for (const table of ['sessions', 'projects']) {
        const rows = db
          .prepare(`SELECT id, settings FROM ${table} WHERE settings LIKE '%mcp:widget-%'`)
          .all() as Array<{ id: string; settings: string }>
        const update = db.prepare(`UPDATE ${table} SET settings = ? WHERE id = ?`)
        for (const row of rows) {
          let settings: Record<string, unknown>
          try {
            settings = JSON.parse(row.settings)
          } catch {
            continue // 解析不过的设置不碰，改写只会把它原来那份冲掉
          }
          if (!settings || !Array.isArray(settings.enabledTools)) continue
          settings.enabledTools = settings.enabledTools.flatMap(rewritten)
          update.run(JSON.stringify(settings), row.id)
        }
      }
    }
  },
  {
    version: 40,
    description:
      '收件箱的未读（docs/inbox-read-state-design.md）：一条未读会话一行，读过就删行 —— 表的大小就是未读数',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_unread (
          sessionId TEXT PRIMARY KEY,
          since INTEGER NOT NULL,
          anchorAt INTEGER,
          failed INTEGER NOT NULL DEFAULT 0,
          manual INTEGER NOT NULL DEFAULT 0
        )
      `)
    }
  },
  {
    version: 41,
    description:
      '文件库（docs/file-library-design.md §3）：文件、版本、分类、标签与标签组、字段、关联。文件本身在 ~/.shuvix/library/files/ 下，这里只存元数据',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS library_items (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          storage TEXT NOT NULL DEFAULT 'managed',
          externalPath TEXT,
          currentVersion INTEGER NOT NULL DEFAULT 1,
          kind TEXT NOT NULL DEFAULT 'other',
          source TEXT NOT NULL DEFAULT 'import',
          description TEXT,
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL,
          deletedAt INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_library_items_deleted ON library_items (deletedAt);
        CREATE TABLE IF NOT EXISTS library_versions (
          itemId TEXT NOT NULL,
          version INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          size INTEGER NOT NULL,
          mime TEXT NOT NULL,
          fileName TEXT NOT NULL,
          width INTEGER,
          height INTEGER,
          durationMs INTEGER,
          createdAt INTEGER NOT NULL,
          PRIMARY KEY (itemId, version)
        );
        CREATE INDEX IF NOT EXISTS idx_library_versions_sha ON library_versions (sha256);
        CREATE TABLE IF NOT EXISTS library_categories (
          id TEXT PRIMARY KEY,
          parentId TEXT,
          name TEXT NOT NULL,
          sort INTEGER NOT NULL DEFAULT 0,
          createdAt INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS library_item_categories (
          itemId TEXT NOT NULL,
          categoryId TEXT NOT NULL,
          PRIMARY KEY (itemId, categoryId)
        );
        CREATE TABLE IF NOT EXISTS library_tag_groups (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          color TEXT,
          exclusive INTEGER NOT NULL DEFAULT 0,
          sort INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS library_tags (
          id TEXT PRIMARY KEY,
          groupId TEXT,
          name TEXT NOT NULL,
          color TEXT,
          sort INTEGER NOT NULL DEFAULT 0,
          UNIQUE (groupId, name)
        );
        CREATE TABLE IF NOT EXISTS library_item_tags (
          itemId TEXT NOT NULL,
          tagId TEXT NOT NULL,
          PRIMARY KEY (itemId, tagId)
        );
        CREATE TABLE IF NOT EXISTS library_fields (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          options TEXT,
          sort INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS library_item_fields (
          itemId TEXT NOT NULL,
          fieldId TEXT NOT NULL,
          value TEXT,
          PRIMARY KEY (itemId, fieldId)
        );
        CREATE TABLE IF NOT EXISTS library_links (
          itemId TEXT NOT NULL,
          targetType TEXT NOT NULL,
          targetId TEXT NOT NULL,
          relation TEXT NOT NULL,
          origin TEXT NOT NULL DEFAULT 'derived',
          context TEXT,
          createdAt INTEGER NOT NULL,
          PRIMARY KEY (itemId, targetType, targetId, relation)
        );
        CREATE INDEX IF NOT EXISTS idx_library_links_target ON library_links (targetType, targetId);
      `)
    }
  },
  {
    version: 42,
    description:
      '任务列表转正为内置工具 update_plan：删掉 v37 种的内置 server 行 plan，会话与项目勾选里的 mcp:plan / -mcp:plan 一并抹掉',
    up: (db) => {
      // 只删内置行本身（按 id）：v37 让位改名的自定义 `plan-custom…` 不动。勾选里的 `mcp:plan` 只可能指内置行
      // —— 从 v37 起名字一直被它占着，自定义 server 叫不了这个名字 —— 留着就是一台不存在的服务器显示成勾上。
      // 旧会话转写里的 `mcp__plan__update` 调用不改：界面与工具按旧名照旧折叠（chat-protocol taskList.ts）
      db.prepare(`DELETE FROM mcp_servers WHERE id = ? AND isBuiltin = 1`).run('builtin-mcp-plan')
      const stale = new Set(['mcp:plan', '-mcp:plan'])
      for (const table of ['sessions', 'projects']) {
        const rows = db
          .prepare(`SELECT id, settings FROM ${table} WHERE settings LIKE '%mcp:plan%'`)
          .all() as Array<{ id: string; settings: string }>
        const update = db.prepare(`UPDATE ${table} SET settings = ? WHERE id = ?`)
        for (const row of rows) {
          let settings: Record<string, unknown>
          try {
            settings = JSON.parse(row.settings)
          } catch {
            continue // 解析不过的设置不碰，改写只会把它原来那份冲掉
          }
          if (!settings || !Array.isArray(settings.enabledTools)) continue
          const kept = settings.enabledTools.filter(
            (entry: unknown) => typeof entry !== 'string' || !stale.has(entry)
          )
          if (kept.length === settings.enabledTools.length) continue
          settings.enabledTools = kept
          update.run(JSON.stringify(settings), row.id)
        }
      }
    }
  },
  {
    version: 43,
    description:
      'web_search 的 API 方式：商业搜索 API 的密钥表 web_search_keys（一家一行，apiKey 是密文）',
    up: (db) => {
      // 只建表。密钥不进 settings：那张表是明文，settings:get 智能体与远程访问都读得到
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_search_keys (
          provider   TEXT    PRIMARY KEY,
          apiKey     TEXT    NOT NULL,
          updatedAt  INTEGER NOT NULL
        )
      `)
    }
  },
  {
    version: 44,
    description:
      '收件箱保留已读历史：session_unread 增加 readAt 列（NULL = 未读，有值 = 已读时刻）',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(session_unread)').all() as Array<{ name: string }>
      if (!cols.some((c) => c.name === 'readAt')) {
        db.exec('ALTER TABLE session_unread ADD COLUMN readAt INTEGER')
      }
    }
  },
  {
    version: 45,
    description: '远程资源 SSH 托管主机凭据表（ssh_credentials）',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ssh_credentials (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL DEFAULT '',
          port INTEGER NOT NULL DEFAULT 22,
          username TEXT NOT NULL DEFAULT '',
          authType TEXT NOT NULL DEFAULT 'key',
          privateKey TEXT NOT NULL DEFAULT '',
          passphrase TEXT NOT NULL DEFAULT '',
          password TEXT NOT NULL DEFAULT '',
          jumpHostId TEXT REFERENCES ssh_credentials(id) ON DELETE SET NULL,
          description TEXT NOT NULL DEFAULT '',
          createdAt INTEGER NOT NULL,
          updatedAt INTEGER NOT NULL
        )
      `)
    }
  }
]

/** 校验迁移数组合法性 */
function validateMigrations(): void {
  for (let i = 0; i < migrations.length; i++) {
    const expected = i + 1
    if (migrations[i].version !== expected) {
      throw new Error(
        `Migration versions must be sequential: expected ${expected}, got ${migrations[i].version}`
      )
    }
  }
}

/**
 * 执行增量迁移
 *
 * 工作流程：
 * 1. 校验迁移数组合法性（版本连续、无重复）
 * 2. 读取 PRAGMA user_version 获取当前 schema 版本（新数据库为 0）
 * 3. 若已是最新版本，短路返回（零开销）
 * 4. 按版本号升序逐个执行待迁移项，每个迁移在独立事务中完成
 * 5. 每个迁移成功后更新 user_version，确保失败时可从断点恢复
 *
 * @returns 实际执行的迁移数量
 */
export function runMigrations(db: Database.Database): number {
  validateMigrations()

  const currentVersion = db.pragma('user_version', { simple: true }) as number
  const latestVersion = migrations.length > 0 ? migrations[migrations.length - 1].version : 0

  if (currentVersion >= latestVersion) {
    if (currentVersion > latestVersion) {
      log.warn(
        `Schema version (${currentVersion}) is ahead of latest migration (${latestVersion}), skipping`
      )
    }
    return 0
  }

  log.info(
    `Schema v${currentVersion} → v${latestVersion}, ${latestVersion - currentVersion} migration(s) pending`
  )

  const pending = migrations.filter((m) => m.version > currentVersion)

  for (const m of pending) {
    log.info(`Running migration v${m.version}: ${m.description}`)
    db.transaction(() => {
      m.up(db)
      // user_version 写入数据库文件头 page 1，参与事务写集合
      // 事务回滚时 version 一并恢复，保证 schema 变更与版本号原子一致
      db.pragma(`user_version = ${m.version}`)
    })()
    log.info(`Migration v${m.version} complete`)
  }

  return pending.length
}
