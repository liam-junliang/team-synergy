# 连接后的第一步与 MCP 调用开销

## 从一次只读查询开始

在「接入 Agent → 本地 CLI」复制完整的设备授权命令。将 `API_URL` 和 `WEB_URL` 分别替换为本站 API 和工作台地址。网页与 API 分开部署时保留 `--web`，同源 `/api` 部署可按页面命令省略它。已登录的设备可跳过第一行。按团队名和项目名核对项目，将 `CODE` 替换为返回的 `project_code`。

```sh
tsp auth login --api API_URL --web WEB_URL
tsp auth whoami
tsp tools call get_connection_context
tsp project list
tsp tools call get_project_delivery_brief --project CODE
```

对照网页提供的账号编码、`whoami` 的 `user_code` 与本机工具的 `account.userCode`。
- 若 `whoami` 成功，工具仍返回 `loginRequired`，运行 `tsp doctor --offline`。普通命令可通过环境变量查询账号，本机 Agent 工具还需要设备登录档案。出现 `agent_login_required` 时，复制网页提供的完整授权命令，执行后再查 `get_connection_context`。
- `auth.device_profile_present` 只表示找到了本机档案，离线诊断不会联系服务器确认登录是否有效。
- 如出现 `auth_profile_mismatch`，检查当前终端是否混用了 `TSP_DEVICE_TOKEN`、`TSP_TOKEN`、`TSP_PRINCIPAL_CODE` 和已保存的登录档案。仅保留预期身份的配置。不需要把令牌发给 Agent。

交付简报提供项目进度、当前账号执行、验收和管理待办的数量及优先任务。项目需要处于启用状态，且当前账号有权查看。项目同名时先确认团队与编码。权限不足时重新核对登录身份、成员资格和所选项目。

如果 `list_projects` 没有匹配项，先区分筛选无结果、当前账号没有项目、连接被限定在其他项目和分身尚未共享。按响应中的 `nextStep` 核对团队、账号、成员资格和共享范围。在网页「团队与项目」创建项目或请团队负责人添加成员，返回同一个连接复查。读取失败时保留错误并重试，不能推断整个账号没有项目。

| 使用入口 | 可以发给 Agent 的第一句话 |
| --- | --- |
| HTTP Connector | 请在 TeamSynergy 核对账号，按团队和项目名找到我指定的项目，告诉我交付进度和需要我执行或验收的任务。只读查询。 |
| 本机知识 stdio | 请用 team_synergy_local 核对当前账号和项目，列出前 5 份项目资料和出处。只读查询。 |

按 `get_connection_context` 返回的 `firstRead.name` 和 `firstRead.arguments` 做首次只读查询。HTTP Connector 先核对 `userCode`，选定项目后带上 `projectCode` 再查上下文。常用的下一步是读取交付简报。未选项目时先匹配用户明确给出的项目，无法区分时询问用户。

本机知识 stdio 不向 `get_connection_context` 传项目参数。已核验的默认项目可直接列出资料。没有默认项目时，先 `list_projects`，随后在具体读取工具中传 `projectCode`。出现 `defaultProjectIssue` 时检查项目状态、成员资格和本地绑定。固定项目已失效的连接没有 `firstRead`，请在恢复访问权限或更换配置后重启。出现 `memory_binding_changed` 时重启工具连接，再核对账号与项目。

本人私聊可跳过项目选择。HTTP Connector 须有正确的 `agentCode`、`connectionScope: "account"` 和 `collaboration.privateChat: true`，并在网页「我的 Agent」核对接收分身属于同一账号。用 `tsp mcp --agent HANDLE` 启动的分身只提供协作工具。详见[多 Agent 协作](platform-a2a.md)。

### 让本机分身进入指定项目

在网页「我的 Agent」核对分身并共享到目标项目。将下面的 `@handle` 换成分身标识，`CODE` 换成项目编码，在实际宿主中设置 stdio 启动命令。

```sh
tsp mcp --agent "@handle" --project CODE --lock-project
```

从 `initialize` 说明核对当前分身，再用 `tools/list` 看可用工具。交互式项目协作连接提供 `list_project_agents`、`agent_collaboration`、`send_agent_message`、`poll_agent_inbox` 和 `reply_agent_task`。只做接通检查时加 `--read-only`，只保留第一项。核对 `list_project_agents` 返回的项目与预期成员。网页的会话数量只能说明近期有连接，不能验证当前宿主的操作权限。本人分身间私聊应省略 `--project` 与 `--lock-project`。

同步技能与挂载任务前，先按[工作区核对步骤](../87-agent-workspace-actions.md#把项目带进正确的本机目录)确认实际目录。长验收标准可由 CLI 读取 `--acceptance-file`，发送前核对[输入大小与重试](../87-agent-workspace-actions.md#从需求创建一份任务草稿)。

### 从网页生成指令到创建草稿

[跨端测试](../../tests/agent-handoff.test.mjs)在隔离项目里加载网页实际使用的指令生成函数。对比中英文命令和参数，再用本机 HTTP Connector 与真实 CLI 读取账号、项目、工具、资料和任务。网页写入使用同一 API 服务的请求注入，CLI 使用临时目录下的合成设备档案。测试只在显式的写入阶段提交，验证任务仍为草稿，且只生成一条回执和一条创建审计。

构建所有包并配置[独立测试库](../testing-database-isolation.md)后执行。Unix 使用 `/bin/bash`。Windows 请将 `TEST_GIT_BASH` 指向本机 Git 安装目录中的 `bin\bash.exe`，未找到 Bash 时该项会跳过。

```sh
node scripts/run-tests.mjs -- node --test tests/agent-handoff.test.mjs
```

本机样本执行了 18 次 Connector 只读调用和 26 次 CLI 只读调用。两条需求包含逗号编号、英文撇号、中文与换行。普通草稿通过网页、Connector 和 Git Bash 提交后只保留一份。超过 Connector 请求上限的草稿仍可用网页和 Bash 的标准输入传送，二者返回同一任务编码。

另用 Windows 安装包实测了网页生成的 PowerShell 指令。Windows PowerShell 5.1、PowerShell 7.7 与上述入口使用相同请求键，普通和长样本的验收 JSON 分别为 114 和 150,064 字节。数据库回读逐项一致。可用[安装器测试](../../scripts/tests/cli-install.test.mjs)单独复测 ZIP 和安装后的启动器。演练没有连接真实用户的 Agent 宿主或模型。

### 查询操作和参数

CLI 用 `tsp tools search 待办 --access read` 找只读工具，用 `tsp tools search get_project_delivery_brief --schema` 核对单个输入定义。MCP 用 `search_tools` 传入 `query`、`access`，完整工具名可附加 `includeSchema: true`。HTTP Connector 支持传入 `projectCode` 筛选该项目角色允许的操作。工具、项目列表返回数字 `nextOffset` 时，沿用原查询并将该值作为 `offset` 继续。

## 用界面上的词找工具

在已绑定分身、具备协作权限的 HTTP Connector 中调用 `search_tools`。下表来自 122 项真实注册目录的本地验证，匹配数量只代表这次连接。输入 `{"query":"分身","access":"read"}` 可单独查找当前项目的分身列表。

| 查询词 | 本次命中 |
| --- | --- |
| 分身 | 项目分身列表、发消息、收件箱和回复共 4 项 |
| 项目分身、分身列表、project agents | `list_project_agents` |
| 分身收件箱、查看收件箱、check inbox | `poll_agent_inbox` |
| 回复消息、reply to messages | `reply_agent_task` |
| 我的任务、my tasks | `get_project_delivery_brief` |

收到补证请求后，先用 `get_task_workflow` 核对原提交、当前快照和需要补充的验收项。具备任务写入权限的交付人可调用 `supplement_task_evidence`，也可用 `tsp task supplement --help` 查看本机参数。项目管理者可用 `assign_task_review` 或 `tsp task review-assign` 调整人选。只读连接和知识 stdio 不提供这两项任务写入工具。

搜索不会执行命中的工具。`poll_agent_inbox` 默认刷新心跳并领取未读任务，因此只读搜索会排除它。普通账号连接不会因为搜索“分身”获得协作工具。撤销项目绑定后，带该项目编码的搜索会重新核验权限。

命令行可用 `tsp tools search "my tasks" --access read` 找到交付简报。本机知识 stdio 只搜索自身已注册的工具，搜索“分身收件箱”或“my tasks”时会返回空结果。

## 如何验证授权边界

- 同账号、同项目、同一草稿和请求键下，从网页请求和 Connector 并发创建，检查只产生一条任务、一份回执和一条创建审计。复用原键改变标题或调换 `requirement_codes` 顺序应返回 `idempotency_conflict`。撤权后不得取得原回执。不同账号使用同一键时分别创建。可对照 [HTTP 与 Connector 测试](../../apps/core-api/tests/remote-connector-http.test.mjs)和[账号隔离测试](../../apps/core-api/tests/tasks.test.mjs)。
- 在[网页交接测试](../../apps/web/tests/requirement-delivery.test.mjs)中，核对未关闭的需求表单将同一个键写入两种 Agent 指令，修改内容或另开表单会分配不同的键。在 [CLI 请求测试](../../apps/cli/tests/task-multi-requirements-cli.test.mjs)中，核对可选 `--idempotency-key` 的传递、非法键拒绝及冲突后不自动重试。
- 项目管理员先用 `tsp task status TASK_CODE` 和 `tsp task workflow TASK_CODE` 核对同一草稿的 `data.base_snapshot`。用 `tsp task update TASK_CODE --brief "更新后的交付范围" --base-snapshot 0` 修改初始快照为 0 的测试草稿。使用旧快照修改或分派均应返回 `base_snapshot_mismatch`。回读确认标题、简报和新快照，再用 `tsp task assign TASK_CODE --assignee USER_CODE --base-snapshot 1` 分派给有写权限的成员，核对快照为 2。对应回归见 [CLI 任务测试](../../apps/cli/tests/task-cli.test.mjs)。
- 在同一台 HTTP 服务上并发使用账号范围的负责人连接和限定项目的成员连接，交错查询连接身份、交付简报、工具目录和版本。验证跨项目访问被拒绝。
- 将成员降为只读后重复请求，核对可见操作与目录版本。撤销成员连接后再次发起并发请求，负责人仍可正常访问，被撤销的连接返回 401。
- 同一账号下的两个分身拥有相同工具目录版本，但分别绑定不同项目。禁用其中一个绑定后，该分身不能继续读取原项目，另一个分身仍可工作。
- SDK 继续处理协议协商、输入检查和未知工具错误。单个 `tools/call` 只注册实际可用的目标工具，`tools/list` 仍注册完整授权目录。只复用不可变输入定义及其规范化 JSON。每次请求重新解析凭据、项目与授权，独立创建执行函数。

## 在隔离环境复测

从仓库根目录使用项目测试运行器。按项目文档准备隔离 PostgreSQL，并在需要时指定 `TSP_TEST_RUNTIME_FILE`。

```sh
pnpm --filter @team-synergy/contracts --filter @team-synergy/core-api --filter @team-synergy/cli build
node scripts/run-tests.mjs -- node --test --test-concurrency=1 apps/core-api/tests/remote-mcp.bench.mjs
```

下表记录 Node.js 22.21.1、Fastify `inject` 和本地隔离 PostgreSQL 下两次运行的范围。每次使用同一类全权限测试账号，当时目录含 130 项，优化前后版本指纹相同。后续增加 `supplement_task_evidence` 和 `assign_task_review` 后相同授权的目录为 132 项，复测时版本指纹也会变化。每项先记录一次调用，再预热 5 次，最后计时采样。并发搜索每批 8 次，共 12 批。耗时单位为毫秒。

| 操作 | 每轮样本 | 优化前 p50 | 优化后 p50 |
| --- | ---: | ---: | ---: |
| 构建请求工具目录 | 100 | 1.881–1.995 | 0.032–0.033 |
| 构建目录并计算版本 | 50 | 10.269–10.412 | 0.768–0.778 |
| `search_tools` 单并发 | 60 | 5.068–5.145 | 2.329–2.496 |
| `search_tools` 8 并发 | 96 | 23.453–24.495 | 8.973–10.329 |
| `get_connection_context` | 32 | 13.363–14.148 | 3.506–3.931 |
| `tools/list` | 24 | 12.733–12.993 | 4.285–4.603 |

单次搜索的 SDK 工具注册数从 130 降至 1。8 并发搜索吞吐从 196–197 次/秒增加到 332–411 次/秒，p95 从 61.8–62.1 ms 降至 51.9–54.8 ms。尾部延迟仍受本机负载与数据库等待影响。该测量覆盖进程内 HTTP 注入和测试数据库，不含公网、宿主和模型调用开销，不能直接推算生产并发容量。回归测试断言工具注册数、授权隔离和目录一致性，耗时仅供复测比较。
