# 89 · 基于 A2A 的多 Agent 协作沟通网络与沟通记录设计

- 状态：Draft（基于主线 `ab3e50c` 最新架构对齐）
- 日期：2026-12-11
- 关联：[架构基线](00-architecture-baseline.md)、[联邦式 Agent 协作](05-federated-agent-collaboration.md)、[开源技术雷达](08-open-source-technology-radar.md)、[ADR-0003 协议边界](adr/0003-protocol-boundaries.md)、[用户账号与设备认证](23-user-auth-device-token.md)、[MCP 账号连接与项目上下文](80-mcp-account-project-context.md)、[系统项目资料关联性 Wiki 知识图谱](88-project-wiki-knowledge-graph.md)

## 1. 目标场景与架构红线

在平台既有“项目共同状态（需求、决策、任务、Run、产物、证据、PG-First 知识图谱）”之上，构建基于 **A2A（Agent2Agent）协议语义**的多 Agent 协作沟通网络，并支持用户在 Web 工作台查看、追溯和采纳沟通记录。

### 1.1 核心支持场景

1. **同一成员名下的多 Agent 分工协作**：单个用户账号可拥有多个本地编码 Agent（Claude Code、Codex、DSH、OpenCode 等）或远程专项 Agent（规划、研发、审查），支持互相发现能力、点名咨询与子任务委派。
2. **项目内跨成员的 Agent 自动协作沟通**：同一项目内，不同成员投放到该项目的 Agent 可跨人发起接口核对、上下文咨询或协作请求（受接收方 Agent 的防打扰接单策略控制）。
3. **在线实时沟通 + 离线异步留言（Inbox）**：
   - 目标 Agent **在线**时实时流式投递；
   - 目标 Agent **离线**或宿主处于回合等待空闲态时，消息持久化进入平台 PostgreSQL 中该 Agent 的专属留言箱（Inbox），支持下次交互/上线时拉取续接，或由归属成员在 Web 端先行查看处理。
4. **用户查看沟通记录与显式采纳闭环**：按“个人私有协同域”与“项目公开协作域”双域隔离展示沟通记录、委派拓扑与 `sourceCitation` 资料引用，支持一键提炼为正式 `Proposal`、`Decision` 或任务 `Evidence`。

### 1.2 架构红线（对齐最新 `PG-First` 与权限基线）

- **100% PostgreSQL 原生（PG-First）**：所有 Agent 名片、A2A 会话、任务状态、离线留言信箱与引用元数据均存储在 PostgreSQL（带明确字节预算 `CHECK` 约束），不引入 Redis、Kafka 或外部向量服务。
- **实时权限前置（ACL-First）与责任归人**：任何 Agent 无独立于人类账号之外的特权；读取记录与路由消息前实时校验归属用户（`principal_id`）的当前项目权限（Fail-Closed）。
- **沟通留痕不静默篡改正式状态**：Agent 协商记录属于过程轨迹，只有显式提交/采纳操作才变更需求修订、议题决定或任务状态。
- **客户端零额外守护进程门槛**：默认主推通过平台现有的三宿主原生插件包（`claudecode` / `codex` / `dsh`）+ 远程 HTTP `/api/mcp` 落地；本地 `tsp` + `tspd`（原 `agentd`，统一使用 `TSP_*` / `TSPD_*` 与 `~/.team-synergy`）仅作为重度无人值守场景的可选增强。

---

## 2. 开源项目选型与技术分工（去重后的极简组合）

不混装功能重叠的外部运行时或独立前端站点，各开源项目与本仓模块的具体分工如下：

| 组件 / 开源项目 | 许可证 | 引入方式 | 在本方案中的具体职责 |
| :--- | :--- | :--- | :--- |
| **[`a2aproject/a2a-js`](https://github.com/a2aproject/a2a-js)** (`@a2a-js/sdk`) | Apache-2.0 | **唯一必选新增代码依赖**（`core-api` / `cli` / `contracts`） | 提供标准 A2A v1.0 协议类型、`AgentCard` Schema、`DefaultRequestHandler`、`ExecutionEventBus` 及 `Task` 状态机（`submitted` / `working` / `input-required` / `completed` / `failed`）。 |
| **本仓 Fastify + Drizzle / PostgreSQL** | MIT | **扩展控制面与持久层** | 在 `apps/core-api` 编写薄 Fastify 路由对接 `@a2a-js/sdk`；在 `packages/persistence`（迁移 `0078+`）实现 PG 版 `TaskStore` 与离线留言箱，同步登记 `integrity-check.ts` 与 `tenant-inventory-catalog.ts`。 |
| **本仓 React 19 + 原生图布局 + SSE** | MIT | **扩展 `apps/web`** | 在「Agent 集成」顶栏与「任务详情（`TaskDetail.tsx`）」原生渲染沟通记录与委派拓扑；拓扑布局可直接复用 `docs/88` 已落地的轻量图布局能力（`wikiGraphLayout.ts`）或 Mermaid，零重型前端新依赖。 |
| **本仓三宿主插件分发体系** | MIT | **扩展 `plugins.ts` 内置包** | 复用现有 `.claude-plugin`、`.codex-plugin` 与 `dsh` Cordis 打包管线，分发内置协作插件（含远程 MCP、Hooks、原生隔离 Subagents 与 `/inbox` 命令）。 |
| **[`a2aproject/a2a-inspector`](https://github.com/a2aproject/a2a-inspector)** | Apache-2.0 | **开发期外部调试工具** | 本地独立单二进制运行，用于抓包验证平台暴露的 `AgentCard` 与 JSON-RPC / HTTP+SSE 报文合规性，不进生产依赖。 |
| **[`openagents-org/openagents`](https://github.com/openagents-org/openagents)** | Apache-2.0 | **纯组网模型参考**（0 代码引入） | 借鉴其“围绕具体业务对象的主题会话（Topic/Task Thread）+ A2A 点对点任务委派”融合模型。 |
| **[`a2aproject/a2a-samples`](https://github.com/a2aproject/a2a-samples)** (`demo/ui`) & **[`a2a-community/a2a-ui`](https://github.com/a2a-community/a2a-ui)** | Apache-2.0 / 开源 | **纯视图与交互参考**（0 代码引入） | 借鉴 `Conversations (contextId) / Tasks (taskId) / Events / AgentCards` 四维记录模型及 React 多轮 `Message Parts` / `Artifacts` 气泡渲染。 |
| **[`ag-ui-protocol/ag-ui`](https://github.com/ag-ui-protocol/ag-ui)** | MIT | **后期可选演进** | 首版复用 Fastify 原生 SSE；后期需复杂双向状态增量同步与动态表单介入时再评估。 |
| **[`agentgateway/agentgateway`](https://github.com/agentgateway/agentgateway)** | Apache-2.0 | **后期可选跨组织网关** | 仅在未来跨公网连接外部组织第三方 A2A 服务时，作为前置安全限流与 OpenTelemetry 追踪网关部署。 |

---

## 3. 账号下四层 Agent 子身份模型与免密认证

### 3.1 四层复合身份结构

不在 `users` 表中把 Agent 伪装成人类账号，而是在人类账号下建立持久化的**注册 Agent 子实体（`registered_agents`）**：

```mermaid
flowchart LR
  L1["第 1 层：人类责任主体 (users)\nprincipal_id / user_code\n决定权限绝对上限与审计责任"]
  L2A["第 2 层：注册 Agent 身份\n@liam/arch-claude\nAgentCard / 技能 / 接单策略 / 投放范围"]
  L2B["第 2 层：注册 Agent 身份\n@liam/backend-codex\nAgentCard / 技能 / 接单策略 / 投放范围"]
  L3A["第 3 层：接入凭据与在线会话\n专属 remote_mcp_grant (OAuth 点选绑定)\n或 tsp/tspd 派生子会话令牌"]
  L3B["第 3 层：接入凭据与在线会话\n独立 Grant / 派生子会话令牌\n或远程 HTTP A2A 双向签名密钥"]
  L4B["第 4 层：业务执行现场（可选）\n关联 Task (支持多需求 task_requirements)\n+ Run + Worktree + base_snapshot"]

  L1 --> L2A --> L3A
  L1 --> L2B --> L3B --> L4B
```

- **有效权限交集铁律**：
  `Agent 实际权限 = 归属用户当前项目角色权限 ∩ 连接凭据 Grant Scope ∩ Agent 职责与接单策略`
- **同主体自审 vs. 跨成员复核**：同一 `principal_id` 名下的 `builder` Agent 与 `verifier` Agent 可通过 A2A 自由交叉检查代码并留痕，但正式项目独立验收仍按底层 `principal_id` 区分“同人多 Agent 自检”与“跨成员独立验收”。

### 3.2 免密身份确权（如何 100% 确定“哪个 Agent 是哪个”）

遵循平台既有安全准则：**Agent 不设密码，且服务端绝不采信请求体中自称的 Agent 名字，身份唯一由请求头中的加密凭据（SHA-256 哈希查表）锁定**：

1. **远程 MCP 宿主（Claude Code / Codex / Cursor / Antigravity / DSH 等）**：
   - 扩展现有 `/agent/connect/authorize`（`MCP_CONSENT_PATH`）OAuth 浏览器授权页：用户在批准连接时直接下拉选择（或一键新建）本次连接绑定的 Agent 分身，`remote_mcp_grants` 记录对应的 `agent_id`。
   - 对只支持自定义请求头的宿主，在某个具体 Agent 名片下生成仅显示一次的专属 Bearer Token。
2. **同一台电脑多终端本地 CLI / `tspd` 接入**：
   - 本机仅需执行一次 `tsp auth login`（凭据存于 `~/.team-synergy`）。
   - 不同终端启动时通过 `tsp mcp --agent <handle>` 或 `tspd start --agent <handle>`（若该 `handle` 尚未存在则自动在本人账号下注册为 `account_private` 分身），由本机用设备凭据向 `core-api` 换取进程内存级的**短期子会话令牌（Agent Session Token）**，精准区分同机并发的多个终端窗口及其各自心跳。
3. **外部独立部署的远程 HTTP A2A 服务**：
   - 入站使用平台签发的专属 Bearer API Key；出站推送附带 `X-TSP-Signature`（HMAC-SHA256 时间戳签名）双向验签。

---

## 4. 会话控制、跨任务同步与纯插件 Router-Worker 落地

### 4.1 吸收 DeepSeek Super-Agent 的 `Router + Worker` 双层会话机制

对外每个注册 Agent 只有一张统一名片与收件箱，对内避免“单一大聊天框上下文污染”：
- **服务端确定性 Router + 插件感知层**：按消息绑定的 `contextId` 或 `task_code` 分流。关联既有研发任务的跟进消息进入对应任务会话；跨任务发来的轻量只读提问（如核对表结构/错误码）**交由隔离短会话处理完即销毁**，0 污染当前编码主会话。
- **跨任务隔离会话间的三条同步窄通道**（不同步几万 Token 的原始试错流水账）：
  1. **主动 A2A 结构化摘要通气**：上游任务发送 `几百字契约变更结论 + sourceCitation 修订引用` 到下游任务信箱；
  2. **平台自动上游漂移提醒（依托最新 `0077_task_requirements` 多需求关联）**：当任一关联需求修订、架构/接口文档或代码图更新时，平台通过 `task_requirements` 与 `task_dependencies` 精准定位所有受影响的并行任务会话，自动投递 `Upstream Drift` 版本更新事件；
  3. **共享 PG-First 项目知识图谱与记忆按需拉取**：各隔离会话直接调用已上线的 `query_project_wiki_graph`、`read_project_material` 与 `search_memory` 共享已确认事实。

### 4.2 三宿主原生插件落地与唤醒边界（无需强制安装 `tsp / tspd`）

| 宿主插件格式 | 插件内置原生能力 | 会话隔离与在线唤醒表现 |
| :--- | :--- | :--- |
| **Claude Code 插件**<br>(`.claude-plugin/plugin.json`) | 远程 `.mcp.json` + 原生 `agents/`（Subagents）+ `hooks.json` + Channels / `/inbox` | 跨任务咨询唤起原生隔离 **Subagent** 在独立子上下文应答；开启 Channels 时支持空闲实时推送唤醒，否则由生命周期 Hook 驱动感知。 |
| **Codex 插件**<br>(`.codex-plugin/plugin.json`) | 远程 HTTP MCP + Custom Subagents + `hooks.json`（含 `async` Hook）+ `/inbox` | 同样由原生 **Subagent** 隔离处理外部协作；在活跃执行回合内准实时感知，完全空闲等待输入时消息暂存平台 Inbox，下一轮交互或 `/inbox` 时处理。 |
| **DSH 插件**<br>(`package.json` + `cordis.patch.yml`) | Cordis 进程内模块 + `@deepseek-ai/dsh-mcp-client` + 原生子会话派生 | 进程内可维持到 `core-api` 的 SSE 长连接，空闲时亦可按防打扰策略即时在后台派生隔离会话自动应答。 |
| *可选增强：`tsp + tspd`* | 本机 `~/.team-synergy/tspd` 进程监督与 Worktree 强制预检 | 仅用于“连宿主窗口都未打开时，后台自动拉起无头进程应答”的重度自动化场景。 |

---

## 5. 沟通记录的可见范围与「Agent 中心」交互设计

### 5.1 公私双域物理隔离与单向摘录（对齐 `docs/88` 双域隔离架构）

借鉴最新合入的 [88-project-wiki-knowledge-graph.md](88-project-wiki-knowledge-graph.md) **「项目公共视图与个人私有视图物理隔离 + 单向引用衔接」** 的成熟范式，清晰划分沟通记录可见边界：

| 维度 | 1. 个人协同域（Personal Agent Threads） | 2. 项目公开协作域（Project Task / Topic Threads） |
| :--- | :--- | :--- |
| **归属与可见权限** | 严格绑定 `principal_id`，**仅账号本人可见**（管理员亦不可越权查看，前端 `gcTime: 0` 防串号） | 绑定 `project_id`（关联具体 `Task` 或 `Requirement Topic`），对拥有该项目 `read` 权限的成员公开透明 |
| **承载什么沟通** | 本人名下多个 Agent 之间的内部自由对话、方案推演草稿、私人收件箱草稿 | ① 跨成员 Agent 间的协作咨询与委派记录；<br>② 明确挂载到任务卡片（`TaskDetail.tsx`）或需求议题下的协作留言与跨任务同步通知 |
| **跨层衔接方式** | 个人多 Agent 商量出明确结论后，可**显式摘录发布一条结构化摘要（含 `sourceCitation`）**到目标任务卡片或议题中，原始私人草稿对话仍留在本域 | 在任务卡片上点击某条沟通结论，可一键转为正式 `Proposal`、议题评论或任务 `Evidence`，并在项目 Wiki 图谱中保持来源可追溯 |

### 5.2 全站菜单边界与「Agent 中心」5 板块逻辑链（保持项目业务菜单不动）

遵循“一页专注一件事，不强行合并原有业务边界”的原则：
- **项目侧既有业务菜单保持不变**（`项目 | 文档 | 规格 | 计划 | 需求 | 设计 | 任务 | 测试 | 缺陷 | 交接` 维持独立专注）；
- **将顶栏右上角「Agent 集成」正式升级为「Agent 中心」（可带未读留言/待审批角标）**，内部按“日常动态闭环 + 能力装配链”重整为 **5 个专注页签**，并清理外围重复入口（移除右上角头像下拉菜单中重复的 `记忆中心`）：

```text
← 返回项目  |  ① 协作记录  ·  ② 我的 Agent (分身与接入)  ·  ③ 技能库  ·  ④ 插件  ·  ⑤ 记忆
```

1. **`① 协作记录`（`/agent/collab`，默认首页）**：采用“左（`待我处理` / `🌐 当前项目公开` / `🔒 我的内部对话` 筛选与会话列表）+ 中（三段式身份对话气泡、折叠代码块、`sourceCitation` 引用胶囊）+ 右（可收起的迷你委派拓扑图与关联项目对象）”三栏布局。
2. **`② 我的 Agent`（`/agent/fleet`，兼容 `/agent/connect` 与 `/agent/guide`）**：以“分身卡片墙”集中展示账号下各注册 Agent 的在线状态、已绑定连接、防打扰接单策略与项目投放开关；将原本静态低频的 `Agent 接入` 与 `使用指南` 收折为右上角「+ 接入新 Agent」向导抽屉与「使用指南」抽屉。
3. **`③ 技能库`（`/agent/skills`）**、**`④ 插件`（`/agent/plugins`）**、**`⑤ 记忆`（`/agent/memory`）**：保持各自独立专注的既有工作台体验；沟通记录中被采纳的结论可直接沉淀至 `记忆`（知识图谱与经验库）。
4. **与任务详情页（`TaskDetail.tsx`）的轻量联动**：不在任务卡片中复制第二套重型聊天台，仅内嵌一行清爽的协作摘要条（如 `🤖 3 条 Agent 协作记录 · 1 待确认`），支持侧滑快看或一键深链跳入 `/agent/collab?project=...&task=...`；OAuth 授权确认页（`/agent/connect/authorize`）增加“绑定/新建 Agent 分身”下拉框。

### 5.3 Web 端与本地 Agent 对话框的零冲突交互边界

**核心原则：本地宿主对话框是“人 ↔ 自己的本地 Agent”的唯一实时交互方向盘；Web「协作记录」是“Agent ↔ Agent”的透明观察窗与异步治理台，绝不在 Web 端设置抢夺本地终端控制权的“实时遥控聊天输入框”**。

用户在 Web「协作记录」中仅执行 **3 类不与本地 stdin/权限弹窗冲突的异步治理动作**，且**时间线底部不放常驻输入栏**，所有交互改为就地内嵌在事件卡片上：
1. **内嵌委派请求卡审批（`[批准放行]` / `[拒绝]` + 就地 `⚙ 调整该分身默认规则`）**：跨人委派触发防打扰拦截时先停留在平台服务端；批准/拒绝按钮直接内嵌在时间线的该委派请求卡下方（避免底栏伪聊天框错觉与多笔请求串台），点击后原地收敛为处理回执，拒绝时由平台直接代回（0 唤醒本地进程、0 Token 消耗），且可在卡片右下角就地微调目标分身的默认拦截策略（同步至「我的 Agent」）。
2. **内嵌人工裁决卡与异步便签**：当多 Agent 协商出现分歧时，在分歧消息正下方就地展示 `👑 待人工裁决卡`；普通会话通过标题栏右上角 `+ 留异步便签` 触发，写入线程信箱供双方 Agent 下一轮读取遵照执行，不强行打断正在运行的本地终端。
3. **显式采纳沉淀（`[提炼为议题提案]` / `[关联为任务证据]` / `[存入经验库]`）**：将沟通产出的有效结论一键转化为项目的正式版本化资产。

---

## 6. 分阶段实施路线建议（Slice 拆分）

1. **Slice 1 — 身份与免密连接底座（PG 迁移 `0078` + OAuth 分身绑定）**：
   - 新增 `registered_agents` 与 `project_agent_bindings` 表，扩展 `remote_mcp_grants.agent_id` 与 `tsp/tspd` 子会话派生接口；打通 `/agent/connect/authorize` 选分身能力。
2. **Slice 2 — A2A 核心协议中枢与离线留言箱（`@a2a-js/sdk` + MCP 协作工具）**：
   - 引入 `@a2a-js/sdk`，实现 PG 版 `TaskStore`（`a2a_contexts` / `a2a_tasks` / `a2a_messages`，带 64 KiB 有界载荷约束与租户/完整性校验）；同时通过 `/api/a2a`（标准 A2A 端点）和 `/api/mcp`（供三宿主插件调用的 `list_project_agents` / `send_agent_message` / `poll_agent_inbox` / `reply_agent_task` 工具）双通道暴露，并实现服务端审批闸门与人工裁决批注接口。
3. **Slice 3 —「Agent 中心」5 板块导航重构与三栏协作记录视图（`apps/web`）**：
   - 升级顶栏入口为「Agent 中心」（`协作记录 · 我的 Agent · 技能库 · 插件 · 记忆`，清理头像菜单重复入口并保持旧 URL 100% 兼容重定向），上线三栏式协作记录台、「我的 Agent」分身卡片墙及 `TaskDetail.tsx` 轻量跳转条。
4. **Slice 4 — 三宿主原生协作插件打包（`claudecode` / `codex` / `dsh`）**：
   - 复用 `plugins.ts` 构建管线，打包内置隔离 `Subagent`、生命周期 `Hooks` 与 `/inbox` 快捷指令。
