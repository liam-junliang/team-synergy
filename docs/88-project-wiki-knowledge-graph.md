# 系统项目资料关联性 Wiki 知识图谱设计方案

适用项目：Team Synergy。本文定义在最新 PG-First 记忆架构下，「Agent 集成 - 记忆」工作台中**系统项目资料关联性 Wiki 知识图谱**的产品信息架构、双树隔离边界、数据模型、接口契约与前端交互规范。相关前置设计参见 [统一文档库与系统目录](39-unified-document-library.md)、[项目资料轻量索引与统一 Agent 能力](78-unified-agent-capabilities-and-memory-index.md) 与 [记忆中心：可见范围、采集与模型观测](85-memory-center.md)。

---

## 一、架构原则与设计边界

1. **100% PostgreSQL 原生（PG-First），零外部引擎与向量化依赖**
   - 图谱节点、目录/模块树骨架、正文双链与引用解析、人为编辑关联边以及 1~2 跳子图遍历，全部建立在 PostgreSQL 权威业务表与轻量派生表之上。
   - **不依赖 Tencent Wiki、OpenViking 或任何外部 Embedding / 向量检索服务**，也不运行后台常驻 LLM 自动生成虚拟概念页（零额外算力开销、零大模型幻觉）。即使未来下线外部双引擎向量化模块，本图谱与 Agent 邻居检索工具仍 100% 独立可用。
2. **实时权限前置（ACL-First）与有效版本守恒**
   - 遵循平台图遍历隔离不变量（参考 [`packages/persistence/src/graph-traversal.ts`](../packages/persistence/src/graph-traversal.ts)）：**先按当前登录账号与所选项目实时计算可见有效节点集，再裁剪和遍历关联边（Fail-Closed）**。
   - 已归档（`archived`）、已撤回（`withdrawn`）、已被新修订或新决定替代（`supersedes`）的对象不进入当前图谱有效集，绝不借由历史连线泄露无权或失效节点。
3. **严格维持证据等级边界**
   - 图谱节点与抽屉必须显式区分 `documented`（资料记载）、`discussed`（议题讨论）、`confirmed`（已确认方案）以及 `clue / verified / needs_review`（排障经验分级）。**存在图谱关联边不代表方案已获团队确认，更不代表代码已实施或测试已通过**。

---

## 二、「项目知识图谱」与「个人记忆树图」双树隔离定稿

针对项目共享知识与账号私有记忆在所有权、生命周期及关联密度上的本质差异，采用**双树严格物理隔离 + 个人经验抽屉单向引用跳板**方案，不在项目公共图谱画布上做公私混合叠加开关：

| 维度 | 项目知识图谱（Project Wiki Graph） | 个人记忆树图（Personal Memory Tree） |
| :--- | :--- | :--- |
| **可见性与权限** | 按 `project_id` + 项目 `read` 权限对项目成员共享同一客观视图 | 按 `principal_id` 严格仅账号本人可见（管理员亦不可越权查看他人） |
| **核心内容** | 系统/自定义目录与功能模块骨架 + 四类项目资料 + 项目共享记忆（议题讨论/已确认方案、项目级排障经验、演进摘要） | 本人账号根 → 跨项目全局通用偏好（`account`）+ 各项目专属偏好（`project`）+ 个人排障经验（`scope='personal'`） |
| **为何不做主图叠加** | 90% 的个人偏好（`preference`，如提交信息格式、回复习惯）与具体单篇资料无双链关系，叠加后仅产生悬空噪点；且团队投屏或截屏分享项目图谱时易误泄私人草稿 | 唯一与项目资料有细粒度引用的是**个人排障经验**的 `evidence`（[`memory-experience-evidence.ts`](../packages/application/src/memory-experience-evidence.ts)） |
| **跨树衔接方式** | 保持 100% 团队公共纯净视图 | 点击个人排障经验节点时，在右侧详情抽屉展示其引用的**「关联项目资料」单向跳转卡片**，点击一键切回对应项目的知识图谱并聚焦目标资料节点 |

---

## 三、菜单路由与信息架构（「Agent 集成 - 记忆」）

### 1. 顶栏导航扩展与路由兼容
- **顶栏二级导航新增「记忆」**：
  - 在 [`apps/web/src/workspaceRouting.ts`](../apps/web/src/workspaceRouting.ts) 中将 `AGENT_WORKSPACE_TABS` 扩展为 `['connect', 'guide', 'skills', 'plugins', 'memory'] as const`。
  - 在 [`apps/web/src/App.tsx`](../apps/web/src/App.tsx) 的 `AGENT_TAB_LABELS` 中新增 `memory: '记忆'`。
  - 标准路由：`/agent/memory?project=<projectCode>&memory_view=<projects|personal|experiences|overview>&node=<nodeKey>`。
  - 直接联动「Agent 集成」顶栏右侧既有的 [`ProjectSwitcher.tsx`](../apps/web/src/ProjectSwitcher.tsx) 切换目标项目，页面内部不再重复放置冲突的项目下拉选择器。
- **既有入口兼容**：
  - 头像下拉菜单 [`AccountMenu.tsx`](../apps/web/src/AccountMenu.tsx) 的「记忆中心」入口及历史书签 `/account/memory(?project=...&view=processing)` 平滑跳转或映射至 `/agent/memory` 对应子视图；编辑个人记忆草稿期间维持 `privateBusy` 切页保护。

### 2. 工作台子视图组织

```mermaid
flowchart TD
  Nav["顶栏：Agent 集成 -> 记忆 (/agent/memory) + 顶栏项目切换器"] --> Tabs["记忆工作台子视图切换"]
  Tabs --> V1["1. 项目知识图谱 (选定项目时的默认主视图)"]
  Tabs --> V2["2. 个人记忆 (个人记忆树图 / 卡片编辑管理切换)"]
  Tabs --> V3["3. 经验库 (项目与个人排障经验治理 + 经验推荐开关)"]
  Tabs --> V4["4. 总览与采集诊断 (可见统计 + 本人采集队列回执 + 进程模型观测)"]

  V1 --> G1["力导向交互图谱画布 (目录/模块树骨架 + 横向 Wiki 关联网)"]
  V1 --> D1["右侧知识卡片与双链抽屉 (摘要 + 正向引用 / 反向 Backlinks + 人工增删边 + 跳原件)"]
  V1 --> L1["可切换/折叠：资料检索索引状态清单 (原 ProjectMemorySummary)"]

  V2 --> G2["个人记忆树图 (本人账号根 -> 全局偏好 / 各项目偏好 / 个人经验)"]
  V2 --> Jump["个人经验抽屉引用卡片 -> 一键跳转并聚焦至项目知识图谱资料节点"]
```

---

## 四、节点模型与细节粒度

### 1. 粒度准则
- **图谱节点止于「单篇资料 / 单条有效记忆」**：不将单篇 Markdown 内部的 `# H1/H2/H3` 章节标题拆分为图谱子节点，避免几十篇文档膨胀出数百个碎节点及修改小标题导致连线断裂。
- **版本与章节锚点下沉至「抽屉与边详情」**：每篇资料按稳定 `objectCode` 渲染唯一节点，携带当前有效 `revision` 与 `sourceCitation`（20 位不可变修订编码）；具体引用的章节标题、行号摘录及历史修订变化在右侧抽屉和边悬停信息中展示。

### 2. 项目知识图谱节点定义（命名空间稳定 `nodeKey`）

| 层级 | 节点类型 (`kind`) | `nodeKey` 格式 | 权威数据源 | 说明与状态呈现 |
| :--- | :--- | :--- | :--- | :--- |
| **L0 根** | `project_root` | `root:project:<projectCode>` | `projects` | 当前活跃项目中心锚点 |
| **L1 骨架** | `folder` | `folder:<folderCode>` | `project_document_folders` | 系统根「项目资料」下五大固定目录（项目说明/项目规范/需求文档/架构设计/测试资料）及嵌套普通目录 |
| **L1 骨架** | `module` | `module:<moduleCode>` | `project_modules` | 活跃功能模块，聚合并挂载模块化需求文档 |
| **L1 骨架** | `memory_cluster` | `cluster:<decisions\|experiences\|digests>` | 逻辑分类锚点 | 归集无文件夹归属的共享记忆节点，防止孤点无序飘散 |
| **L2 原子** | `material_project` | `material:project:<objectCode>` | `project_documents` + `project_document_revisions` | 项目说明/规范/接口/交接文档，状态 `documented` |
| **L2 原子** | `material_requirement` | `material:requirement:<objectCode>` | `requirement_documents` + `requirement_document_revisions` | 模块化需求文档，状态 `documented`，附 `keywords` 标签 |
| **L2 原子** | `material_architecture` | `material:architecture:<objectCode>` | `architecture_documents` + `architecture_document_revisions` | 架构图与说明（`mermaid` / `drawio` / `image`），状态 `documented` |
| **L2 原子** | `material_testing` | `material:testing:<objectCode>` | `test_assets` + `test_asset_revisions` | 纳入文档库用途（`DOCUMENT_LIBRARY_TEST_PURPOSES`）的测试资料 |
| **L2 原子** | `topic_decision` | `decision:<entryCode>` | `requirement_topic_entries` / `memory_fragments` | 需求议题共享来源，严格区分 `confirmed`（实心高亮环）与 `discussed`（虚线环） |
| **L2 原子** | `project_experience` | `experience:<experienceCode>` | `memory_experiences` (`scope='project'`) | 项目共享排障经验（`verified` / `clue` / `needs_review`） |
| **L2 原子** | `project_digest` | `digest:<digestCode>` | `project_memory_digests` (`active=true`) | 引用守恒的项目演进摘要节点 |

### 3. 个人记忆树图节点定义
- **L0 根**：`root:account:<principalCode>`
- **L1 分组骨架**：
  - `personal-group:global`（`applicability = 'account'` 的跨项目全局偏好）
  - `personal-group:project:<projectCode>`（按来源或适用项目分组的项目偏好与个人排障经验）
- **L2 原子节点**：
  - `personal_preference:<rootFragmentCode>`（当前未撤回的最新修订偏好）
  - `personal_experience:<experienceCode>`（`scope = 'personal'` 且未撤回的个人排障经验，附带有效项目引用跳板列表）

---

## 五、关联边（Wiki Edges）三源生成与人为编辑设计

每条图谱边统一具备：`id`、`source`（起点 `nodeKey`）、`target`（终点 `nodeKey`）、`origin`（`hierarchy` | `extracted` | `manual`）、`relationType` 及可选元数据（`anchor`、`line`、`excerpt`、`note`、`drift` 版本更新提示）。

```mermaid
flowchart LR
  subgraph H["1. 树骨架归属边 (origin: hierarchy)"]
    F["系统目录 / 普通文件夹 / 功能模块"] -->|contains| DOC["四类项目资料"]
    CL["共享记忆分类簇"] -->|contains| MEM["议题决策 / 项目经验 / 演进摘要"]
  end

  subgraph E["2. 自动确定性解析边 (origin: extracted)"]
    DOC -->|"references (正文 [[Wiki双链]] / 站内链接 / 20位编码)"| DOC2["目标项目资料"]
    DEC["议题决策 / 讨论"] -->|"decides / discusses"| REQ["需求文档"]
    EXP["项目排障经验"] -->|"supports / contradicts"| DOC2
    DIG["项目演进摘要"] -->|"summarizes ([source: CODE])"| DOC
  end

  subgraph M["3. 人为编辑稳定对象边 (origin: manual)"]
    DOC2 ==>|"depends_on / relates_to / elaborates / verifies / contradicts / supersedes"| ANY["项目内任意资料或共享记忆"]
  end
```

### 1. 自动确定性引用提取（`origin: 'extracted'`）
- **文档正文双链与站内引用解析**：
  - 扫描范围：四类活跃项目资料当前修订的可检索文本（`project_documents.content`、`requirement_document_revisions.content`、`architecture_document_revisions.notes_markdown`、`test_asset_revisions.content_json->>'content'`）。
  - 识别语法：
    1. Wiki 双链：`[[sourceKind/objectCode.md]]`、`[[objectCode]]`、`[[精确资料标题]]`，以及带章节锚点形式 `[[目标#章节名]]`（提取 `anchor`、命中行号 `line` 与单行上下文摘录 `excerpt`）；
    2. 站内路由链接：Markdown 链接中的 `/projects/:projectCode/documents?document=<CODE>`、`/requirements?document=<CODE>`、`/overview?tab=architecture&document=<CODE>`、`/testing?tab=assets&item=<CODE>`；
    3. 显式来源标记：`[source: <20位编码>]`（若命中某资料的历史或当前 `revisionCode`，反查归一到该资料的稳定 `objectCode` 节点，并在边元数据记录被引用修订号）。
  - **按修订缓存**：解析结果按不可变 `revision_code` 幂等缓存在派生表 `project_material_wiki_extractions` 中；资料未发生新修订时无需重复扫描大文本，产生新修订后自动切换到新修订的提取结果。
- **既有结构化业务证据联表直连**：
  - `requirement_topic_documents` + `requirement_topic_entries`：议题讨论/已确认决定 → 关联需求文档（`discusses` / `decides`）；
  - `memory_fragments.adopted_from_id`：已确认方案 → 原讨论备选记录（`adopted_from`）；
  - `memory_experience_evidence`（`scope = 'project'`，`kind = 'memory'`）：项目排障经验 → 被引用的项目资料或共享记忆（按 `outcome` 映射为 `supports` 或 `contradicts`）；
  - `project_memory_digests.cited_sources`：活跃演进摘要 → 所引用的确认方案与项目资料（`summarizes`）。

### 2. 人为编辑关联边与「升版不断链」（`origin: 'manual'`）
- **绑定稳定对象而非单次修订**：成员在图谱上手动建立的“《支付架构图》依赖《退款需求文档》”关联边绑定两端的稳定标识（`source_kind + source_code`、`target_kind + target_code`），同时快照建边时观察到的两边版本号 `source_observed_revision` / `target_observed_revision`。
- **升版不断链与漂移提醒**：当任一端文档发布新修订（`current_revision > observed_revision`）时，连线继续保留，同时在右侧双链抽屉显示温和提示 `关联资料已更新 (r2 → r3)`，支持有写权限成员核对后一键刷新确认版本。
- **编辑边界**：仅项目 `write` / `manage` 成员可增删改 `manual` 边；`hierarchy` 与 `extracted` 边由目录归属或原文档正文决定，界面只读展示来源并引导前往原文档修订，不允许在图谱层手工伪造删除。

---

## 六、数据库持久层设计（迁移 `0076_project_wiki_graph.sql`）

遵循 ADR-0010（`bigint` 内部标识 + 20 位公开编码）、ADR-0011（项目栅栏）及 [`scripts/check-migrations.mjs`](../scripts/check-migrations.mjs) 迁移策略，新增两张表并同步登记至 [`tenant-inventory-catalog.ts`](../packages/persistence/src/tenant-inventory-catalog.ts)（`project_descendants`）与 [`integrity-check.ts`](../packages/persistence/src/integrity-check.ts)：

1. **`project_material_wiki_extractions`（资料修订正文双链提取缓存表）**
   - `id`: `bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`
   - `project_id`: `bigint NOT NULL REFERENCES projects(id)`
   - `source_kind`: `text NOT NULL CHECK (source_kind IN ('project', 'requirement', 'architecture', 'testing'))`
   - `object_code`: `varchar(20) NOT NULL`
   - `revision`: `integer NOT NULL CHECK (revision > 0)`
   - `revision_code`: `varchar(20) NOT NULL`
   - `links_json`: `jsonb NOT NULL`（有界提取结果数组：目标类型/编码或待解析标题、锚点、行号、短摘录，单篇最多提取 100 条去重引用）
   - `extracted_at`: `timestamptz NOT NULL DEFAULT now()`
   - 唯一索引：`uq_project_material_wiki_extractions_revision` ON `(project_id, source_kind, revision_code)`

2. **`project_wiki_links`（人为编辑有类型 Wiki 关联边表）**
   - `id`: `bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`
   - `code`: `varchar(20) NOT NULL DEFAULT acp_generate_public_code() UNIQUE`
   - `project_id`: `bigint NOT NULL REFERENCES projects(id)`
   - `source_kind`: `text NOT NULL CHECK (source_kind IN ('material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest'))`
   - `source_code`: `varchar(20) NOT NULL`
   - `target_kind`: `text NOT NULL CHECK (target_kind IN ('material_project', 'material_requirement', 'material_architecture', 'material_testing', 'topic_decision', 'project_experience', 'project_digest'))`
   - `target_code`: `varchar(20) NOT NULL`
   - `relation_type`: `text NOT NULL CHECK (relation_type IN ('depends_on', 'relates_to', 'elaborates', 'verifies', 'contradicts', 'supersedes'))`
   - `note`: `text CHECK (note IS NULL OR char_length(note) <= 500)`
   - `source_observed_revision`: `integer CHECK (source_observed_revision IS NULL OR source_observed_revision > 0)`
   - `target_observed_revision`: `integer CHECK (target_observed_revision IS NULL OR target_observed_revision > 0)`
   - `created_by`: `bigint NOT NULL REFERENCES users(id)`
   - `updated_by`: `bigint NOT NULL REFERENCES users(id)`
   - `created_at`: `timestamptz NOT NULL DEFAULT now()`
   - `updated_at`: `timestamptz NOT NULL DEFAULT now()`
   - `archived_at`: `timestamptz`
   - 约束：禁止自环 `CHECK (NOT (source_kind = target_kind AND source_code = target_code))`；部分唯一索引 `(project_id, source_kind, source_code, target_kind, target_code, relation_type) WHERE archived_at IS NULL`。

---

## 七、Core-API 接口与 CLI / MCP Agent 工具契约

### 1. Core-API HTTP 接口
所有响应均设置 `Cache-Control: no-store`，身份仅从会话凭据提取，拒绝任何 `owner` / `principalCode` 覆盖参数：

- `GET /projects/:projectCode/memory/wiki-graph`
  - 权限：`assertProjectAccess(tx, projectId, principalId, 'read')`
  - 返回：`{ projectCode, canWrite, nodes, edges, counts, truncated, observedAt }`
- `POST /projects/:projectCode/memory/wiki-links`
  - 权限：`assertProjectAccess(tx, projectId, principalId, 'write')`
  - 入参：`{ sourceKind, sourceCode, targetKind, targetCode, relationType, note? }`
  - 行为：校验两端对象在当前项目真实存在且处于活跃未撤回状态，自动填入两端当前版本号作为 `observed_revision`；若同向同类型已归档边存在或新建冲突则按幂等/明确业务错误返回。
- `PATCH /projects/:projectCode/memory/wiki-links/:linkCode`
  - 权限：`assertProjectAccess(tx, projectId, principalId, 'write')`
  - 入参：`{ relationType?, note?, verifyRevisions?: boolean }`（用于修改备注、关系类型或确认已核对最新升版）。
- `DELETE /projects/:projectCode/memory/wiki-links/:linkCode`
  - 权限：`assertProjectAccess(tx, projectId, principalId, 'write')`
  - 行为：设置 `archived_at = now()` 软归档移除人工边。
- `GET /memory/personal/wiki-graph`
  - 权限：当前已认证活跃账号本人
  - 返回：本人账号根、全局与分项目分组节点、有效个人偏好与个人排障经验节点、树归属边，以及个人排障经验所引用的当前有权项目资料跳板摘要。

### 2. CLI 与 MCP 统一图谱检索工具
在 [`packages/contracts/src/project-materials.ts`](../packages/contracts/src/project-materials.ts)（或 `wiki-graph.ts`）与 [`apps/cli/src/agent-capabilities.ts`](../apps/cli/src/agent-capabilities.ts) 注册共享只读能力，使 `tsp tools list/call`、原生 MCP 与 HTTP Connector 保持完全一致的输入校验和返回结构：

- **工具名称**：`query_project_wiki_graph`（CLI 同步提供快捷子命令 `tsp docs graph`）
- **输入参数（Zod Strict Schema）**：
  - 锚点定位（至少提供一项）：
    - `path?: string`（如 `"requirement/5CBB6HKH8215XVB1743E.md"`）
    - `sourceCitation?: PublicCode`（20 位资料修订或记忆来源编码）
    - `nodeKey?: string`（如 `"experience:..."` 或 `"material:architecture:..."`）
    - `query?: string`（1~200 字符关键词，在当前有效节点标题/编码/摘要中定位种子节点）
  - `hops?: 1 | 2`（默认 `1`，最大 2 跳有界子图）
  - `direction?: 'out' | 'in' | 'both'`（默认 `'both'`，同时覆盖正向引用与反向 Backlinks）
  - `includeHierarchy?: boolean`（默认 `false`：Agent 默认仅遍历高价值的 `extracted` 与 `manual` 横向逻辑边，避免把同目录无关文档塞入模型上下文）
  - `relationTypes?: Array<'depends_on' | 'relates_to' | 'elaborates' | 'verifies' | 'contradicts' | 'supersedes' | 'references' | 'decides' | 'discusses' | 'supports' | 'summarizes'>`
  - `limit?: number`（`1..60`，默认 `25`）
  - 支持顶层 `goal` 与 `receipt`（`MemoryReadTurnToolOptions`），无缝接入 `memory_read_turns` 多步取证预算控制。
- **输出价值**：返回种子节点与 1~2 跳邻居的轻量索引卡片（含 `nodeKey`、`kind`、`title`、`state`、`sourceCitation`、600 字以内摘要）及连接它们的有类型证据边。Agent 无需依赖向量数据库，即可顺着团队沉淀的 Wiki 关联链完成“需求 → 架构 → 测试 → 历史排障经验”的精确多跳取证，随后按需调用 `read_project_material` 或 `read_memory_source` 读取正文。

---

## 八、前端轻量力导向图与无障碍交互规范

遵循 [`apps/web/package.json`](../apps/web/package.json) 零重型图库依赖与 [Web UI 设计系统](34-web-ui-design-system.md) 规范：

1. **确定性树种子力导向引擎（Tree-Seeded Force Simulation）**
   - 纯 TypeScript 实现（约 250 行）：按 L1 目录/模块划分圆周扇区计算确定性初始坐标（保证同一项目每次打开布局方位稳定，不随机乱跳），再通过父子弹簧引力、横向 Wiki 边引力与节点库仑斥力做固定步数阻尼收敛。
   - 使用 SVG / HTML5 Canvas 渲染画布，支持滚轮/按钮缩放、拖拽平移、一键适应视口（Fit View）及节点拖拽微调。
2. **高信噪比视觉与筛选控制**
   - **视觉编码**：不同色系区分 `项目文档`、`需求文档`、`架构资料`、`测试资料`、`确认方案/讨论`、`排障经验` 与 `演进摘要`；节点半径随被引用入度（Backlinks 数量）平滑增大，突出核心枢纽文档；`manual` 人工边、`extracted` 自动边与 `hierarchy` 树骨架边采用不同线宽与虚实样式。
   - **过滤栏**：支持关键词即时检索定位、`显示/隐藏目录与模块树骨架` 一键切换、按节点类别多选过滤，以及 `全局图谱 / 1 跳邻居 / 2 跳邻居` 聚焦模式切换。
   - **列表回退与键盘可访问性**：提供 `图谱视图 ⇄ 结构化双链列表视图` 切换，满足键盘导航、屏幕阅读器与窄屏（如 `920×671` 验收视口）完整可操作性。
3. **右侧「Wiki 知识卡片与双链抽屉」**
   - 点击画布任意节点在右侧展开详情抽屉（不遮挡主画布焦点）：
     - 展示标题、类型/状态徽标、版本号 `rN`、`sourceCitation` 复制按钮、证据边界提示语及 **「查看原资料」** 直达链接；
     - 展示 600 字轻量摘要；
     - 分组列出 **正向引用（Outgoing）** 与 **反向链接（Backlinks）**，展示关系类型、命中行摘录或人工备注、升版漂移提示，点击任意邻居在画布平滑聚焦；
     - 对具备项目 `write` 权限的成员提供内联 **「+ 添加关联边」** 表单（搜索目标节点、选择关系类型、填写备注）及已有人工边的编辑/移除操作。

---

## 九、验证与回归门控

1. **迁移与完整性校验**：通过 `pnpm migration:check`，并在 `integrity-check` 与 `tenant-inventory` 测试中覆盖新增表的父子引用与多租户归属分类。
2. **隔离测试数据库门控**：所有数据库与 API 回归测试必须通过专用 `55432` 测试集群（`pnpm test:isolated` / `createTestFixture`）执行，严禁连接业务库或写入合成业务数据。
3. **核心安全与业务回归场景**：
   - 未登录、越权项目、跨项目伪造人工连线（`source` 与 `target` 不在同一项目）全部拒绝；
   - 资料或记忆归档、撤回、`supersedes` 替代后，项目图谱 API 与 `query_project_wiki_graph` 工具实时剔除失效节点与悬挂边；
   - 文档升版（`r1 → r2`）后：正文新增/删除的 `[[Wiki双链]]` 自动更新，`manual` 人工边保持不断链并正确返回版本漂移标记；
   - 个人记忆树图严格隔离不同账号，管理员亦不可读取他人个人记忆树图，个人排障经验仅在当前账号仍对该目标项目有 `read` 权限时才解析出可点击的项目资料跳板详情；
   - Web 端组件与路由测试覆盖 `/agent/memory` 顶栏切换、`ProjectSwitcher` 联动、`/account/memory` 兼容导航、个人记忆草稿 `privateBusy` 防丢保护及 `typecheck / lint / build` 全量通过。
