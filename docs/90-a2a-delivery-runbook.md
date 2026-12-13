# 90 · A2A 多 Agent 协作交付指挥手册

后续补证、断线恢复和采纳流程参见[协作与接续验证](evidence/platform-a2a.md)，连接与查询开销参见[并发验证](evidence/platform-verification.md)。下文保留原版本的发布记录。

## Phase 0 · 平台回执

2026-12-11 创建并回读平台记录。项目为 Team Synergy（`19Q4K7PDARXQ9JHW6R6F`），Phase 0 工作分支为 `multi_agent_communication_network`，基线为 `ab3e50c`。需求和任务的实时状态以平台为准。

| 记录 | 平台编码 | Phase 0 状态 |
| --- | --- | --- |
| Module · Agent 工作区与本地执行 | `6ZSVR6V8ZXWEVR84GXPH` | 复用现有模块 · `active` |
| Project Document · 基于 A2A 的多 Agent 协作沟通网络与 Agent 中心架构设计方案 | `SRR10FZBYGC3CK21HH98` | r1 · `active` |
| Requirement Document · 基于 A2A 的多 Agent 协作沟通网络与 Agent 中心功能需求 | `ZR6535YHDRJEB4WMZVT7` | r1 · 来源需求文档 |
| Feature · 基于 A2A 的多 Agent 协作沟通网络与 Agent 中心 | `9TSATZZJPJZBXWCAPYTM` | 新建 · `active` |
| R1 · 账号下四层注册 Agent 子身份与 OAuth/CLI 免密确权绑定 | `CCB4A1DA06BKPX56C2ZK` | r2 · `confirmed` |
| R2 · 基于 @a2a-js/sdk 与 PG-First 的多 Agent 协作中枢、离线留言箱与双域权限隔离 | `SAG361D8HPR6H7RGWRDD` | r2 · `confirmed` |
| R3 · Agent 中心 5 专注板块重构与无底栏内嵌审批的三栏协作记录工作台 | `M8HYMC4EZ4Z7CM0M5HS5` | r2 · `confirmed` |
| R4 · 三宿主原生多 Agent 协作插件包（Claude Code / Codex / DSH）打包与分发 | `XRWMZEF4E9G9PQ4WSVYB` | r2 · `confirmed` |
| Design Prototype | `FS3E7D9891KX03549XAG` | r3 · `ready` · Revision `GXB0HR0DPWWSHR09RAQJ` · 关联 R1–R4 |

四项任务的 Profile 为 `builder`，来源为 `requirement`，分派给 Liam（`K6Y68E19MDXVHGY9GT72`）。Phase 0 回读时四项均为 `assigned`。依赖校验发生在 Claim 时，每个前置任务必须达到 `closed`。Phase 0 停在分派状态，首个可领取任务为 Slice 1。

| 任务 | Task Code | 关联需求 | 领取前必须关闭 |
| --- | --- | --- | --- |
| Slice 1 | `GA3T9BFJTPNZNDNTEHMQ` | R1 · `CCB4A1DA06BKPX56C2ZK` | 无 |
| Slice 2 | `MPGY6NK5GBHAHZ9MGBY8` | R2 · `SAG361D8HPR6H7RGWRDD` | Slice 1 · `GA3T9BFJTPNZNDNTEHMQ` |
| Slice 3 | `CRBVQFQ9AJMS27QGA7GT` | R3 · `M8HYMC4EZ4Z7CM0M5HS5` | Slice 1 · `GA3T9BFJTPNZNDNTEHMQ`、Slice 2 · `MPGY6NK5GBHAHZ9MGBY8` |
| Slice 4 | `C7YDA096GDJ9DRQPFYVN` | R4 · `XRWMZEF4E9G9PQ4WSVYB` | Slice 2 · `MPGY6NK5GBHAHZ9MGBY8` |

设计和流程参考见 [A2A 架构设计](89-a2a-multi-agent-communication-network.md)、[需求到交付](11-requirement-to-delivery-workflow.md)、[Agent 执行手册](22-agent-execution-playbook.md)。

## Slice 执行与验收清单

### Slice 1 · 实现四层注册 Agent 身份模型、0078 迁移与 OAuth/CLI 免密分身绑定

写入范围为 `packages/persistence/**`、`packages/contracts/**`、`packages/domain/**`、`packages/application/**`、`apps/core-api/**`、`apps/cli/**`、`apps/tspd/**`。

- [ ] `AC-S1-01`　0078 追加迁移建立 registered_agents、project_agent_bindings 和可空 remote_mcp_grants.agent_id，登记租户清单及完整性校验；验证从 0077 升级时旧 Grant 可用，跨主体绑定被拒绝。
- [ ] `AC-S1-02`　OAuth /agent/connect/authorize 的授权契约支持选择或新建本人 Agent 并绑定 Grant；凭据解析出真实 agent_id，伪造 Agent 标识及绑定他人 Agent 的请求被拒绝。
- [ ] `AC-S1-03`　tsp mcp --agent 和 tspd --agent 从已授权设备派生短期进程内会话；同机不同 Agent 身份隔离，过期会话失效，原无 --agent 流程继续可用。
- [ ] `AC-S1-04`　心跳按 Agent 独立更新在线状态并支持过期离线；三个权限来源和防打扰策略同时生效，以测试覆盖角色撤销与默认拦截。

交接要求。交付 0078、新旧凭据兼容证据、身份和权限接口、心跳与接单策略契约。用服务端端到端测试覆盖 OAuth 选择和创建分身的授权契约；现有选择器属于 apps/web，由 Slice 3 完成界面接线和实际浏览器验收。

### Slice 2 · 实现 @a2a-js/sdk PG-First 协作中枢、双域离线留言箱与 MCP/治理接口

写入范围为 `packages/**`、`apps/core-api/**`、`apps/cli/**`。

- [ ] `AC-S2-01`　@a2a-js/sdk 通过 /api/a2a 和协议 AgentCard 端点运行；PG TaskStore 持久化上下文、任务及消息，在服务和数据库执行 64 KiB JSON 字节边界，验证重启可恢复及越界拒绝。
- [ ] `AC-S2-02`　list_project_agents、send_agent_message、poll_agent_inbox 和 reply_agent_task 经 /api/mcp 暴露；覆盖在线投递、离线积压后续接、重试去重及权限撤销。
- [ ] `AC-S2-03`　个人线程仅归属 principal_id 可读，项目线程仅持有项目 read 权限的成员可读；跨主体、跨项目和已撤权请求失败，单向摘录只暴露明确发布摘要及受权引用。
- [ ] `AC-S2-04`　委派命中防打扰门槛后停在服务端；批准只放行一次，拒绝生成平台回执且不触发本地宿主或模型调用，拒绝本地 token 消耗为零。
- [ ] `AC-S2-05`　人工裁决和异步便签可在目标线程留痕并供下一回合读取；验证授权、审计、受权引用及沟通过程不自动改动正式任务状态。

交接要求。消费 Slice 1 身份契约。交付 A2A 与 MCP 协议回执、私有和项目公开读写接口、审批与裁决接口、结构化引用及隔离 PG 测试，供 Slice 3 和 4 消费。

### Slice 3 · 实现 Agent 中心 5 板块导航、内嵌审批三栏协作记录台与任务卡联动

写入范围为 `apps/web/**`、`packages/contracts/**`。

- [ ] `AC-S3-01`　Agent 中心包含协作记录、我的 Agent、技能库、插件、记忆，以协作记录为默认；清除 AccountMenu 重复记忆入口，旧 URL 全量规范化并保留有关查询参数与 OAuth 授权语义。
- [ ] `AC-S3-02`　协作记录三栏包括筛选会话列表、身份和来源引用时间线、可收起的 SVG 委派拓扑与项目对象；验证个人、项目上下文切换和私有缓存清除。
- [ ] `AC-S3-03`　委派卡内就地批准、拒绝和规则切换，人工裁决卡与标题栏异步便签可提交并就地回执；时间线底部无常驻输入栏，验证提案、证据与经验库的显式采纳。
- [ ] `AC-S3-04`　我的 Agent 卡片展示分身在线状态、连接、接单策略和项目投放；接入向导和使用指南抽屉可收起，授权页可绑定或新建本人分身。
- [ ] `AC-S3-05`　TaskDetail 仅展示一行协作摘要和待确认数，深链进入携带项目和任务上下文的 /agent/collab；验证深链、返回和状态恢复。

交接要求。依照 ready 原型 r3 走查核心路径，记录旧 URL 映射测试与三栏交互截图。用 Slice 1 和 2 的实际接口联调，验收授权页面、深链、私有缓存和三类采纳操作。

### Slice 4 · 实现 Claude Code / Codex / DSH 三宿主原生协作插件包构建与分发

写入范围为 `apps/core-api/**`、`skills/**`、`packages/contracts/**`、`apps/web/**`。

- [ ] `AC-S4-01`　Claude Code 和 Codex 归档含合法原生清单、远程 HTTP MCP 配置、只读隔离 Subagent、生命周期 Hooks 和 /inbox；覆盖活跃轮次与各宿主空闲行为。
- [ ] `AC-S4-02`　DSH Cordis tarball 包含 package.json、cordis.patch.yml、远程 MCP 配置、生命周期入口、SSE 感知、隔离只读子会话和 /inbox；验证遵守接单策略，断线消息可续接。
- [ ] `AC-S4-03`　分发目录和 UI 可发现并下载三个 team-synergy-collab 归档；归档检查测试验证清单、入口、权限、远程 MCP 和 /inbox，安装和使用无需强制安装 tsp 或 tspd。

交接要求。复用内置插件管线，提交三个归档结构检查结果及逐宿主 smoke 记录，清楚记录在线、空闲和离线时的差异。

## 每个 Slice 的交付门槛

1. 读取当前任务的 `task status` 和 `task workflow`，核对分派人、前置状态、需求 Revision、原型和范围。用 `task claim --profile builder` 创建独立 Run 和 Worktree，在返回的目录工作并读取生成的 Context Pack。记录 Run 编码、`base_snapshot`、`git_base` 和 PR。遇到基线落后时先确认依赖的合并提交已经进入 Worktree 基线。
2. 按本 Slice 的 AC 实现并逐条记录命令、观察结果和证据。Slice 1/2 的迁移使用最新主线追加编号，核对 0078 在开工时仍可用。登记持久层租户归属和完整性检查，对迁移回填或数据重写设置相应部署检查。Slice 2 引入锁定版本的 `@a2a-js/sdk` 时，由 Commander 在开工前记录该任务对根 `pnpm-lock.yaml` 的范围补充。
3. 在 Run Worktree 执行下列门槛。使用 Node 22 和仓库锁定的 pnpm 10.33.0。PG 测试通过本机专用的 loopback 测试实例和 runner 租约运行。清除当前进程外部注入的 `TSP_TEST_DATABASE_URL`、`TSP_INTEGRITY_TEST_DATABASE_URL`、`TSP_DATABASE_URL`、`ACP_DATABASE_URL`、`DATABASE_URL` 覆盖，再运行隔离入口。CI 使用独立 PostgreSQL 16 服务，每套数据库测试串行执行。

```powershell
pnpm install --frozen-lockfile
pnpm migration:check
pnpm build
pnpm typecheck
pnpm lint
pnpm test:db:provision
pnpm test:db:check
pnpm test
node scripts/run-tests.mjs -- node scripts/check-orphans-ci.mjs
```

本地可用 `pnpm test:isolated -- node --test <test-file>` 记录专项 PG 测试。回归至少覆盖 Slice 1 的 0077→0078 迁移与凭据兼容、Slice 2 的 PG 预算与双域越权、Slice 3 的路由与授权页面、Slice 4 的三份归档检查和宿主 smoke。见 [独立 PostgreSQL 测试环境](testing-database-isolation.md) 和 [CI 工作流](../.github/workflows/ci.yml)。

4. 提交当前交付 SHA 和自测证据。对当前 Worktree 的实际结果填写参数，所有该 Slice 的验收 ID 用逗号连接。

```powershell
& $tsp task submit $taskCode --run-code $runCode --artifact-kind commit --artifact-uri "git:$headSha" --artifact-hash $headSha --evidence-type self_test --evidence-result pass --acceptance-refs $acceptanceIds --evidence-command $evidenceCommand --evidence-summary $evidenceSummary
```

5. 指定不同 `principal_id` 的独立验收人。用 `task workflow` 读取提交编码和快照，按平台可用操作走 `task review-start` 和 `task review-finish` 人工验收，或通过独立 Verifier Run 执行 `task verify`。验收通过须覆盖全部 AC。需求或接口漂移时复核后更新任务或提交证据。

```powershell
& $tsp task workflow $taskCode
& $tsp task review-start $taskCode --base-snapshot $snapshot
& $tsp task workflow $taskCode
& $tsp task review-finish $taskCode --base-snapshot $reviewSnapshot --submission-code $submissionCode --result pass --summary $reviewSummary --acceptance-refs $acceptanceIds
```

### PR、CI、合并和关闭

- [ ] 每个 Slice PR 指向 `main`，描述链接到 Task、Requirement、AC、测试日志和变更影响。数据库改动附迁移与升级证据，UI 改动附原型对照及实测，插件改动附三份归档检查。提交消息遵循仓库 Lore 约定。
- [ ] 审阅 PR 的最终提交，确认写入范围、权限边界、迁移兼容、独立验收和 GitHub 必需检查。对 PR 当前 HEAD 运行并确认 CI 全绿。提交变更后重新核对 CI 和受影响的验收。
- [ ] 合并到 `main` 后记录合并提交和同一 SHA 的主线 CI。Commander 确认平台状态达到 `verified`，通过 `& $tsp task close $taskCode` 关闭，再回读 `closed`，让下一 Slice 通过领取门槛。
- [ ] 按 Slice 1 → Slice 2 执行。其后 Slice 3/4 均可调度。两者的写入范围同含 `apps/web` 和 `packages/contracts`，并行前须明确文件归属与合并顺序。未分清时先合并 Slice 3，再由 Slice 4 使用最新主线。

### 生产发布

全部 Slice 关闭且目标 `main` SHA 的 CI 通过后，由具备发布权限的 Commander 从仓库执行。记录 SHA、SWR Run ID、迁移预检结果、备份回执和发布结果。

```powershell
node scripts/release-production.mjs --preflight
node scripts/release-production.mjs
```

确认目标版本的 `/api/ready`、Web 入口、Agent 中心导航、A2A AgentCard 和协作插件目录可用。使用获准的验收账号核对 OAuth 绑定、权限隔离和审批流程。发布阶段失败时查看原 Run 与服务器阶段记录。符合恢复条件时使用 `node scripts/release-production.mjs --resume <run-id>` 续跑原镜像，按部署文档处理需要人工恢复的迁移。见 [生产发布和迁移](83-server-deployment-and-migration.md)。

## GPT-6.2-Astra · Commander 交接

1. 进入本仓工作树，读本手册、设计文档和仓库指令。先核对登录身份、Git HEAD 与远端主线、平台任务、需求和原型。若接管发生在 Phase 0 之后，以平台的 Run、交付及依赖状态和 Git 最新记录重建进度。

```powershell
$tsp = 'C:/Users/Liam/AppData/Local/TeamSynergy/cli/bin/tsp.cmd'
$project = '19Q4K7PDARXQ9JHW6R6F'
$taskCodes = @('GA3T9BFJTPNZNDNTEHMQ', 'MPGY6NK5GBHAHZ9MGBY8', 'CRBVQFQ9AJMS27QGA7GT', 'C7YDA096GDJ9DRQPFYVN')
& $tsp auth whoami
git status --short --branch
git fetch origin main
git rev-parse HEAD origin/main
& $tsp task list --project $project --all --limit 500
foreach ($taskCode in $taskCodes) {
  & $tsp task status $taskCode
  & $tsp task workflow $taskCode
}
& $tsp requirement list --project $project
& $tsp requirement-doc show ZR6535YHDRJEB4WMZVT7
& $tsp design show FS3E7D9891KX03549XAG
```

2. 以表中编码继续。若有 `running` 或 `self_tested`，从对应 Run、Worktree 与其日志恢复。若有 `submitted` 或 `verified`，继续当前验收或合并流程。对于仍为 `assigned` 的任务，先回读依赖是否已关闭。Phase 0 原始状态下，启动 Phase 1 时以 Liam 的已授权身份领取 Slice 1。显式把 `--repo` 指向已登记的仓库。

```powershell
$repoRoot = (git rev-parse --show-toplevel).Trim()
& $tsp task claim GA3T9BFJTPNZNDNTEHMQ --profile builder --repo $repoRoot
```

3. 接管后在下表记录每项 Run、HEAD、PR、CI 和证据。随每次转态更新，注明下一步、阻塞原因和恢复方式。登记 SDK 锁文件、迁移编号冲突、跨 Slice 写入或验收歧义等实际决定。Phase 0 使用现有 Agent 模块，并按任务范围将 OAuth 服务端授权契约安排在 Slice 1，现有 Web 选择器接线及浏览器验收安排在 Slice 3。

### 2026-12-11 集成记录

集成分支为 `multi_agent_communication_network`，共享契约基线为 `d176e20`，目标主线为 `ab3e50c`。三个源提交按下表顺序进入线性历史，逐一核对了稳定补丁 ID、中文提交正文及 Lore trailers。四个 Slice 共用一个集成 PR。上方验收清单留给独立验收人勾选。可在 [GitHub 集成 PR](https://github.com/liam-junliang/team-synergy/pulls?q=is%3Apr+head%3Amulti_agent_communication_network) 查看当前 HEAD 的 CI。

| Slice | 源工作树与提交 | 集成提交 | AC 与复核入口 |
| --- | --- | --- | --- |
| 1 · 分身身份 | `a2a-wt-backend` · `e790246` | `64b9e24` | AC-S1-01 至 04。0077 升级、旧 Grant、OAuth 绑定、独立会话、心跳及撤权见持久层迁移、`agent-identity`、`remote-mcp-oauth`、`web-agent-fleet-consent` 与 tspd 测试。 |
| 2 · 协作服务 | `a2a-wt-backend` · `e790246` | `64b9e24` | AC-S2-01 至 05。`a2a-transport`、`a2a-task-store`、`a2a-inbox` 和 `agent-collab-governance` 覆盖 SDK、64 KiB 上限、离线续接、双域可见性、一次性审批及裁决。 |
| 3 · Agent 中心 | `a2a-wt-web` · `05ea34f` | `973198d` | AC-S3-01 至 05。`agent-center-collab` 覆盖旧链接、账号切换及三栏工作台。`web-agent-collab`、`web-agent-fleet-consent`、`web-agent-experience-adoption` 将前端客户端连到真实 HTTP 与隔离 PG，回读任务证据、议题提案、项目经验修订及授权结果。 |
| 4 · 插件 | `a2a-wt-plugins` · `1e1708d` | `0842aa0` | AC-S4-01 至 03。`collab-plugin-bundles` 检查三宿主归档、只读会话与离线续接。`plugins` 和 `plugin-workbench` 检查已登录下载、内容摘要、大小及市场入口。 |

跨边界集成提交为 `ef0572e`。插件元数据和三个下载入口使用同一份构建清单。分身选择来自当前 OAuth 请求，审批呈现服务端回执，任务证据可跳回来源会话。启用项目经验写入时，有证据的采纳会创建正式修订。历史整理回执可补充真实来源后转为经验，重复请求不会创建第二份资产。

#### 集成门槛

本机使用 Node 22.21.1、pnpm 10.33.0 和已登记的 PostgreSQL 16 测试实例。主检出的 `scripts/run-tests.mjs` 分配隔离租约，集成工作树中的 `pnpm test` 和孤儿检查继承并重新验证该租约。回归提交 `efd0dc7` 校准了 Windows 旧版本升级夹具、OAuth 授权选择断言及 Chromium 正常退出检查。

| 检查 | 结果 |
| --- | --- |
| `pnpm migration:check` | 78 个迁移文件、46 个冻结历史文件，策略测试 3/3。源码和发行目录的 0078 文件 SHA-256 相同。 |
| `pnpm build`、`pnpm typecheck`、`pnpm lint` | 9 个工作区包构建和类型检查通过。ESLint 0 个错误，69 个警告。 |
| `pnpm test` | 串行工作区运行共 2085 项，2082 项通过，0 项失败、取消或待办，3 项因宿主条件跳过。下列 Linux 符号链接、固定版本 DSH 和原生代码理解引擎复测分别通过了这 3 项，合计覆盖 2085/2085。 |
| 各包用例数 | web 495、contracts 75、domain 25、integrations 25、persistence 65、tspd 19、application 429、core-api 667、cli 285。core-api 常规运行 665 项通过、2 项跳过，cli 为 284 项通过、1 项跳过。 |
| 提交消息 | 从 `origin/main` 到本次交付记录共 7 个提交，逐笔运行 `node scripts/check-commit-message.mjs --rev <sha>`。 |
| `pnpm test:db:check` | 租约及数据库隔离测试 6/6。 |
| `node scripts/run-tests.mjs -- node scripts/check-orphans-ci.mjs` | 有数据的夹具执行 560 项检查，正常状态孤儿数为 0，人为引入的孤儿被拒绝。 |
| Web 与插件 HTTP 专项 | 20/20，包括 Web 客户端的 Cookie、CSRF、OAuth、采纳写入及三宿主归档下载。 |
| 容器镜像与部署守卫 | BuildKit 导出实际构建上下文，核对 83 条变更的生产路径（含白名单）。`Dockerfile.api` 和 `Dockerfile.web` 构建成功。API 最终层的 0078 及三个归档均通过摘要核对。Linux 部署守卫 18/18。 |
| Windows 跨版本回归 | 使用真实 0.1.0 安装包、`ab3e50c` 桥接包和本分支 CLI 包，在显式配置的独立目录中实测登录、项目绑定和运行中任务跨升级及回滚保留，专项 1/1。旧版默认目录 `.agentctl` 与新版 `.team-synergy` 之间的自动迁移不在此用例范围。 |
| Linux 文件符号链接 | Windows 当前用户缺少创建文件符号链接的权限。同一套 CLI 分发测试在 Linux 容器中运行 7/7，包含符号链接不得读出分发目录外文件的用例。 |
| 固定版本 DSH | 单独安装仓库指定的 DSH 0.2.1-rc.2，以 `TSP_SYSTEM_AGENT_TEST_DSH_BIN` 运行系统 Agent 宿主测试 14/14。真实进程启动受限配置，未公布工具，测试不调用模型。 |
| 原生代码理解引擎 | 指定 Understand Anything 2.9.8（提交 `4e6d3299`）及 CodeGraph 1.6.2（内置 Node 24.16.0）执行 CLI 插件测试 2/2。验证语义节点、索引和关联查询，查询前后索引字节相同。 |
| 构建镜像的端到端访问 | 在隔离网络和临时 PostgreSQL 上，从 Nginx 访问首页、就绪探针及标准 AgentCard 均为 200。普通账号登录后，元数据和三份下载均为 200，响应字节与镜像内文件一致。匿名请求上述四个插件端点均为 401。 |
