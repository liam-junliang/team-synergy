# Agent 工具动作与权限规范

本文记录 Team Synergy 当前开发分支的工具、权限和操作契约，供成员和 Agent 对照选用。已上线能力以实际连接返回的工具目录及平台发布记录为准。

## 先确认账号与目标

1. 在 HTTP Connector 调用 `get_connection_context {}` 核对 `userCode`。CLI 用 `tsp auth whoami` 核对 `user_code`，再用 `tsp tools call get_connection_context` 核对本机工具返回的 `account.userCode`。任一账号与网页指令不符就先停止。创建项目前用 `list_teams` 核对团队，查询项目时用 `list_projects` 定位。沿用同一平台返回的编码。
2. Connector 用 `search_tools` 按模块、关键词和项目找工具，再看工具的输入 schema。CLI 用 `tsp tools search` 查目录，`tsp tools list` 查看当前安装版本的完整输入 schema。项目动作逐次传 `projectCode`，CLI 可用 `--project`。团队和项目创建使用账号范围的连接。
3. 想知道下一步时，先调用 `get_project_delivery_brief {"projectCode":"CODE"}` 或 `tsp tools call get_project_delivery_brief --project CODE`。请将 `CODE` 换成上一步返回的项目编码。总数含已取消任务，完成率用关闭数除以未取消的任务数。没有未取消任务时不显示完成率。
4. 简报默认列出五项优先工作。`limit` 可设为 1 到 50，`offset` 默认为 0。按 `responsibility` 筛选 `execution`、`review` 或 `coordination`，计数仍然是全项目及当前账号总数。有 `next_offset` 时带回 `offset` 继续，保持项目和筛选条件不变。每页按当时的状态读取，主动更新任务后请从第一页重读。执行人看 `my_execution_count`，验收人看 `my_review_count`，项目负责人和管理员还要看 `my_coordination_count`。补证会把待办交回执行人。若执行人缺失或失去写权限，`assignee_unavailable` 将待办交由管理者协调。若返回 `reviewer_unavailable: true`，原验收人已失去写权限。项目管理者可在任务详情、HTTP 的 `assign_task_review` 或 CLI 的 `tsp task review-assign` 改派。改派须说明理由，结束进行中的验收还须确认。原补证请求继续有效。验收通过后管理者负责关闭。阻塞和失败会提示执行人查原因，同时提示其他管理者协调处理。同一账号对同一任务只计一次。
5. 选中任务后，HTTP Connector 用 `get_task` 和 `get_task_workflow` 核对目标项目、任务编码、验收标准和可用操作。若有 `partial: true`，调用原工具并保持其他参数不变，每次将 `next_cursor` 传给 `content_cursor`。直到 `next_cursor` 为 `null`，按顺序拼接全部 `content_json` 后再解析 JSON。遇到 `agent_content_changed` 要舍弃旧片段，从第一页重新读取。CLI 用 `tsp task status TASK_CODE` 和 `tsp task workflow TASK_CODE` 核对任务内容与版本。
6. 补证前确认 `delivery.review_status` 为 `needs_evidence`，核对原提交、原因、验收项和证据。如原版本复测通过且 `delivery.can_record_delivery` 为真，经操作者确认后可用有任务写入授权的连接调用 `supplement_task_evidence` 或执行 `tsp task supplement`。提交最新快照、原交付编码、实际通过的验收项和摘要。超时先回读。保留原产物、成果作者和验收人。
7. 复测失败或成果需要改动时，执行人报告失败项和证据。当前验收人确认 `delivery.can_return_review` 为真后，可用 `finish_task_review` 传 `result: "return"` 退回，待补证时不能直接通过。验收项编码含逗号时用 `--acceptance-refs-json`，长列表可用 `--acceptance-refs-file` 传入 UTF-8 JSON 数组。见[收到补证请求](../apps/web/public/agent/guide.zh-CN.md#收到补证请求)。

本机 `tsp mcp` 提供知识检索等能力，具体清单由宿主当前连接决定。项目待办可通过 HTTP Connector 或 CLI 查阅。启动 `tsp mcp --agent HANDLE` 时，仅提供该分身有权使用的协作工具。工作树、仓库检出和会话采集在本机处理。连接授权和会话采集分别控制。平台每次按当前账号、项目角色、对象归属及业务状态判定权限。

### 把项目带进正确的本机目录

在目标工作区运行以下只读命令。将 `CODE` 替换为已核对的项目编码。在其他目录操作时，给检查与写入命令指定相同的 `--workspace`。

```sh
tsp skill list --project CODE
tsp skill sync --project CODE --check
```

核对输出的 `project_code`、`directory` 和增删内容。确认后单独运行 `tsp skill sync --project CODE`。已有绑定与当前项目、站点不符时先切回正确工作区。私有运行目录也要核对所属项目。不要通过删除绑定或覆盖锁文件来继续。

登记云端仓库不会绑定本机目录。遇到 `repository_remote_duplicate` 时，用 `list_project_repositories` 核对已有仓库和状态。网页保存提示版本冲突时，刷新列表并核对他人的修改后再保存。

**只领取一次。** 已通过 Connector 的 `claim_task` 领取时，不再执行本机领取命令。需要新工作树时，在本机用 `tsp task claim TASK_CODE --profile builder --repo "REPO_PATH"`。Agent 已在目标 Git 目录工作时，改在该目录用 `tsp task attach TASK_CODE --profile builder --workspace .`。示例中的 `builder` 换成任务指定角色。准备期间保持原目录、绑定和 Git 提交不变。

**恢复挂载资料。** `claim_context_failed` 表示已领取。保留 `error.details.run_code`，用 `tsp task status TASK_CODE` 确认原运行仍为 `active`。仅对 `task attach`，回到原 Git 目录，用 `tsp auth status` 和 `tsp project current` 核对领取账号、平台和项目。挂载时未绑定的目录，确认无误并获准后先用 `tsp project bind PROJECT_CODE` 绑定。检查技能授权，确认 HEAD 仍是领取时的提交，且整个 `.agent/runs/RUN_CODE` 目录不存在。将 `RUN_CODE` 换成原运行编码。

```bash
tsp task recover TASK_CODE --run-code RUN_CODE --workspace .
```

仅在上述条件满足时使用。成功后返回 `context_recovered: true`，按 `pack` 路径打开 `brief.md`，继续使用原运行。恢复只读取服务端状态并生成缺少的本机资料。私有工作树、移交中的运行或已有部分文件的目录请保留现场，核对原资料和执行人后再处理。不要删除目录、重置提交或重新领取来绕过检查。

### 连接权限与可用操作

| Connector 权限 | 适用操作 |
| --- | --- |
| 查看项目 | 账号可访问的项目、文档、规划、需求、设计、缺陷、测试、技能及代码资料。部分读取另校验项目角色 |
| 协作任务 `tasks:write` | 任务草稿、分派、远程领取、自测与补证、验收人指派、独立验收、关闭、取消及测试执行登记 |
| 管理团队和项目 `workspace:write` | 查找团队和成员、使用下表的业务写入。每次按当前团队或项目角色校验 |
| 读取个人记忆 `memory:personal:read` | 当前账号的适用偏好及来源 |

CLI 使用已授权的设备登录，并按对应账号角色执行。旧 Connector 授权继续沿用原范围。需要扩展写入时，在新的连接授权中主动勾选「管理团队和项目」。

## 常见路径

### 创建团队与项目

目标团队已存在时，从 `list_teams` 复用编码。需要新团队时先执行 `create_team`，然后在该团队用 `create_project` 创建。新建项目后从响应或 `list_projects` 取得项目编码；添加成员、登记仓库或创建模块时再逐次传入。项目访问策略变更前调用 `preview_project_access_policy` 核对继承权限。

```text
list_teams {}
create_team {"name":"协作示例团队"}
create_project {"team_code":"TEAM_CODE","name":"协作示例项目","description":"软件交付与回归验证"}
```

```powershell
tsp tools search 项目 --module projects
tsp tools call list_teams
tsp tools call create_project --input '{"team_code":"TEAM_CODE","name":"协作示例项目","description":"软件交付与回归验证"}'
tsp tools call get_project --project PROJECT_CODE
```

创建请求超时后先查团队或项目列表再决定是否重试，避免重复创建。移出团队成员前查看 `preview_team_member_removal` 返回的角色、归属与运行影响。负责人交接按专用流程操作。

### 从需求创建一份任务草稿

项目负责人或管理员可以在需求表单选择「交给 Agent」。复制只生成指令。Agent 先核对账号、项目、需求和已有任务，报告疑似重复项，经确认后再建草稿。创建需求任务需要管理权限。普通成员有项目写权限时可创建临时任务。

选择本地 CLI 时，按实际执行命令的终端选择 PowerShell 或 Bash。Windows 默认显示 PowerShell，若 Agent 在 WSL、Git Bash 或远程 Linux 工作，请手动选 Bash。切换后重新复制整段指令，请保留原请求键。PowerShell 版本通过 Windows 安装包内的 `tsp.ps1` 传参。长内容使用字面量文本块，经管道传给 `--acceptance-file -`。旧启动器可能不转交标准输入，请从站点重新安装最新版，或使用 UTF-8 文件。

| 入口 | 请求键 | 关联多条需求 |
| --- | --- | --- |
| 网页需求表单 | 同一份内容在当前打开的表单及其生成的指令中共用请求键。重新打开时可能换键 | 按选择顺序保留来源需求和其他关联需求 |
| HTTP Connector | `create_task_draft` 必填 `idempotency_key`，需要任务协作授权 | `requirement_codes` 数组 |
| 本地 CLI | `tsp task create` 可选 `--idempotency-key REQUEST_KEY`。省略后重复执行可能重复创建 | `--requirements REQ_A,REQ_B` |

每个新请求使用独立的键，限 1 至 128 个英文字母、数字或 `._:-`。最多关联同项目的 50 条需求，首条为主需求。超时先查项目任务。有任务编码时直接查任务当前状态，避免把创建回执中的 `draft` 和快照当成现状。

长验收标准可以用 `--acceptance-file acceptance.json`，也可在标准输入传入 UTF-8 JSON 数组，使用 `--acceptance-file -`。适用于 `tsp task create` 和 `tsp task update`。每次只能选一种输入，不与 `--acceptance` 同用。文件或管道原始字节上限为 1 MiB，包含文件开头的 BOM 和末尾换行。还须分别满足序列化后标准和任务请求体各 1 MiB 的限制。HTTP Connector 的 128 KiB 限制计入整个 JSON-RPC 请求。网页判定草稿不适合某个入口时，请保留所有验收项和原请求键，改用可完整承载的入口。

跨入口重试须有授权，使用同一账号、同一项目、原键和不变的参数，保留关联需求顺序。每次仍会核对当前权限，不同账号不共享回执。若收到 `idempotency_conflict`、权限变化或目标入口不能完整传递原参数，请停止写入并核对。不要擅自换键重试或重复提交网页表单。

### 把讨论推进到有证据的交付

先查需求议题、当前修订和代码分析版本。业务讨论可记录为想法、议题或评论。确认方案后再登记议题决策。实施结果通过关联任务、实际执行和测试证据核对。缺陷提交按操作步骤、预期结果、实际结果和证据组织，已有截图、日志或录屏可引用来源。任务与缺陷的流转需使用当前状态、版本或快照。

项目负责人或管理员按操作者要求修改或分派任务。用 CLI 核对任务内容和工作流返回的 `data.base_snapshot` 一致后，用该数字替换 `SNAPSHOT`。

- 修改执行前的任务（`draft`、`ready`、`assigned`）可用 `tsp task update TASK_CODE --brief-file brief.md --base-snapshot SNAPSHOT`。文件提供完整简报。修改后如需分派，请先重新核对新版本。
- 分派用 `tsp task assign TASK_CODE --assignee USER_CODE --base-snapshot SNAPSHOT`，其中 `USER_CODE` 取自 `tsp project members PROJECT_CODE` 中有写权限的成员。HTTP Connector 的 `assign_task` 必填 `base_snapshot` 和 `assignee_principal_code`。分派后回读执行人与 `assigned` 状态，领取由执行人完成。

上述两个 CLI 命令省略快照时会读取执行时的版本。多人协作请显式传入已核对的快照。若收到 `base_snapshot_mismatch`，重新核对任务和工作流，确认新改动是否影响原计划，再决定是否合并或继续分派。避免直接替换快照编号重试。

### 选择资料和证据的归档位置

项目描述、设计、接口文档、测试策略和验收矩阵进入项目文档库。源码包、日志、单次验收报告和截图留在关联任务、测试执行或缺陷记录。Connector 可提供文字和链接证据。需要从本机上传或下载附件、操作 Git 工作树、运行脚本或配置采集时使用 CLI 原生命令或相应宿主能力。

## 已有 Connector 和 CLI 能力

| 模块 | HTTP Connector | CLI |
| --- | --- | --- |
| 账号与项目 | `get_connection_context`、`list_projects`、`list_project_members` | `tsp auth`、`tsp project`、`tsp team`、`tsp ownership` |
| 资料与代码 | `list_project_materials`、Glob、Grep、按引用读原文、`read_code_catalog`、`query_code_graph` | `tsp docs`、`tsp code`、`tsp intake` |
| 记忆 | 查简报、关键词和来源，个人范围读取需单独授权 | `tsp memory`、个人记忆编辑与撤回、原生会话采集 |
| 任务与交接 | 查 Feature、任务与操作状态，创建草稿、分派、远程领取、提交自测、取消、独立验收、关闭 | `tsp task`、`tsp task workflow`、`tsp task cancel`、`tsp task review-start`、`tsp task review-finish`、`tsp task handover`，以及设备租约、工作树与执行证据 |
| 测试 | 查用例，登记实际执行结果 | `tsp test case`、`tsp test asset`、`tsp test execution` |
| 业务管理 | 本次扩展补充下表动作 | `tsp feature`、`module`、`phase`、`milestone`、`requirement`、`requirement-doc`、`idea`、`topic`、`architecture`、`design`、`defect`、`skill` 原生命令，以及下表共用动作 |

账号凭据、设备管理、系统管理员归档恢复和硬删除继续通过各自的管理入口。个人记忆治理按账号执行，本次业务写授权只覆盖登记在下表的动作。

<!-- agent-workspace-action-table -->

## 业务动作清单

CLI 使用 `tsp tools call 工具名`。项目范围的 Connector 写操作以及全部账号范围的 Team 管理工具需要 `workspace:write`。接口路径相对 Core API。路径参数、其余可选参数与输入约束可从工具 schema 查看。

### 账号与项目（`projects`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `create_project` | `POST /projects` | `team_code`、`name` | 账号范围 · 按团队角色 | 在指定团队创建项目，创建者成为项目负责人。默认访问方式为 team_read。超时后先查项目列表。 |
| `get_project` | `GET /projects/:projectCode` | `projectCode` | 按项目可读范围 | 查看指定项目的基本信息、当前快照、访问方式和当前账号的项目权限。 |
| `update_project` | `PATCH /projects/:projectCode` | `name`、`projectCode` | 负责人、管理员 | 项目负责人或管理员修改项目名称及说明。传 null 可清空说明。 |
| `reorder_projects` | `PUT /projects/order` | `team_code`、`project_codes` | 账号范围 · 按团队角色 | 更新当前账号在一个团队中的项目显示顺序，按新顺序提交该团队的全部可访问项目编码。 |
| `archive_project` | `PATCH /projects/:projectCode/status` | `projectCode` | 负责人 | 项目负责人归档已完成交接的项目。归档后项目退出日常列表，恢复由系统管理员在后台处理。 |
| `get_project_home` | `GET /projects/:projectCode/home` | `projectCode` | 按项目可读范围 | 查看项目首页绑定的项目说明、参与指引和规范目录。 |
| `get_project_delivery_brief` | `GET /projects/:projectCode/delivery-brief` | `projectCode` | 按项目可读范围 | 查看交付进度、本人执行、验收和管理待办，返回至多五条优先任务。 |
| `update_project_home` | `PUT /projects/:projectCode/home` | `projectCode` | 负责人、管理员 | 项目负责人或管理员将项目文档关联到首页。传 null 解除对应绑定。 |
| `preview_project_access_policy` | `GET /projects/:projectCode/access-policy` | `projectCode` | 负责人 | 项目负责人查看当前访问方式，或预览变更后哪些团队成员获得或失去继承权限。 |
| `update_project_access_policy` | `PUT /projects/:projectCode/access-policy` | `member_policy`、`projectCode` | 负责人 | 项目负责人更新团队成员默认访问方式。先预览影响并确认本次变更。 |
| `add_project_member` | `POST /projects/:projectCode/members` | `user_code`、`role`、`projectCode` | 负责人、管理员 | 为用户添加项目显式角色，支持团队外部协作者。授予管理员角色须由项目负责人执行。 |
| `update_project_member_role` | `PATCH /projects/:projectCode/members/:user_code` | `user_code`、`role`、`projectCode` | 负责人、管理员 | 修改显式项目成员角色。对只有团队继承权限的成员，使用添加项目成员建立显式角色。 |
| `remove_project_member` | `DELETE /projects/:projectCode/members/:user_code` | `user_code`、`projectCode` | 负责人、管理员 | 撤销项目显式角色。团队成员可能恢复默认权限，操作前核对项目访问方式并确认。 |

### 项目资料（`materials`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_project_document_library` | `GET /projects/:projectCode/handoff` | `projectCode` | 按项目可读范围 | 浏览项目文档库的文件夹及关联业务文档。 |
| `create_project_document_folder` | `POST /projects/:projectCode/handoff/folders` | `projectCode`、`name` | 项目成员 · 按业务规则 | 在项目文档库创建普通文件夹，可指定父目录。 |
| `create_project_document` | `POST /projects/:projectCode/handoff/documents` | `projectCode`、`title`、`content` | 项目成员 · 按业务规则 | 发布可长期复用的项目说明、规范或接口文档。单次执行证据随关联任务或测试。 |
| `revise_project_document` | `PATCH /handoff-documents/:document_code` | `projectCode`、`title`、`content`、`document_code`、`base_revision`、`change_summary` | 项目成员 · 按业务规则 | 按刚读取的修订号修改普通项目文档，保留历史。 |

### 代码规格（`code`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_code_analysis_jobs` | `GET /projects/:projectCode/code-understanding/analyses` | `projectCode` | 按项目可读范围 | 列出服务端仓库分析作业及排队、运行和发布状态。 |
| `request_project_code_analysis` | `POST /projects/:projectCode/code-understanding/analyses` | `projectCode`、`idempotency_key` | 项目成员 · 按业务规则 | 申请分析项目已登记仓库的唯一主线。请为同一次请求固定使用幂等键。 |
| `get_code_analysis_job` | `GET /projects/:projectCode/code-understanding/analyses/:job_code` | `projectCode`、`job_code` | 按项目可读范围 | 读取指定服务端分析作业的进度和结果。 |
| `list_code_intake_batches` | `GET /projects/:projectCode/intake` | `projectCode` | 按项目可读范围 | 列出项目规格候选批次和发布状态。 |

### 测试与证据（`testing`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `get_test_case` | `GET /test-cases/:case_code` | `projectCode`、`case_code` | 按项目可读范围 | 读取测试用例、步骤和历史修订。 |
| `create_test_case` | `POST /projects/:projectCode/test-cases` | `projectCode`、`title` | 项目成员 · 按业务规则 | 在项目中创建结构化测试用例及首个修订。 |
| `revise_test_case` | `PATCH /test-cases/:case_code` | `projectCode`、`case_code`、`base_revision`、`change_summary` | 项目成员 · 按业务规则 | 按刚读取的版本修订测试用例。 |
| `list_test_assets` | `GET /projects/:projectCode/test-assets` | `projectCode` | 按项目可读范围 | 列出测试资料、存储类型、长期说明和相关需求。 |
| `create_test_asset` | `POST /projects/:projectCode/test-assets` | `projectCode`、`storage_kind`、`title` | 项目成员 · 按业务规则 | 登记 Markdown 或链接形式的测试资料。 |
| `revise_test_asset` | `PATCH /test-assets/:asset_code` | `projectCode`、`storage_kind`、`asset_code`、`base_revision`、`change_summary` | 项目成员 · 按业务规则 | 按当前版本修订 Markdown 或链接形式的测试资料。 |
| `list_test_executions` | `GET /projects/:projectCode/test-executions` | `projectCode` | 按项目可读范围 | 按标题或执行环境查找项目历史测试执行和结果统计。 |
| `get_test_execution` | `GET /test-executions/:execution_code` | `projectCode`、`execution_code` | 按项目可读范围 | 读取一次实际测试执行的固定用例修订、结果和证据。 |

### 团队管理（`teams`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_teams` | `GET /teams` | 无 | 账号范围 · 按团队角色 | 列出当前账号加入的团队，返回团队编码和角色。创建项目时先找到所属团队。 |
| `create_team` | `POST /teams` | `name` | 账号范围 · 按团队角色 | 新建团队，当前账号成为负责人。超时后先查团队列表，再判断是否需要重试。 |
| `rename_team` | `PATCH /teams/:team_code` | `team_code`、`name` | 账号范围 · 按团队角色 | 团队负责人或管理员修改团队名称。 |
| `reorder_teams` | `PUT /teams/order` | `team_codes` | 账号范围 · 按团队角色 | 更新当前账号的团队显示顺序，按新顺序提交本人全部团队编码。 |
| `list_team_members` | `GET /teams/:team_code/members` | `team_code` | 账号范围 · 按团队角色 | 查看所属团队的正式成员及角色。项目外部协作者不在团队成员列表中。 |
| `list_team_projects_governance` | `GET /teams/:team_code/projects-governance` | `team_code` | 账号范围 · 按团队角色 | 团队负责人或管理员查看团队内活跃项目的名称、状态和负责人等管理信息。 |
| `preview_team_member_removal` | `GET /teams/:team_code/members/:user_code/removal-impact` | `team_code`、`user_code` | 账号范围 · 按团队角色 | 移出团队成员前查询其关联项目、所有权、未完成任务和进行中的 Run。 |
| `add_team_member` | `POST /teams/:team_code/members` | `team_code`、`user_code`、`role` | 账号范围 · 按团队角色 | 团队负责人或管理员向团队添加正式成员。只有团队负责人可授予管理员角色。 |
| `update_team_member_role` | `PATCH /teams/:team_code/members/:user_code` | `team_code`、`user_code`、`role` | 账号范围 · 按团队角色 | 调整团队成员角色。管理员的任免由团队负责人处理。 |
| `remove_team_member` | `DELETE /teams/:team_code/members/:user_code` | `team_code`、`user_code` | 账号范围 · 按团队角色 | 移出团队成员并撤销其在该团队下的项目授权。先预览影响并确认本次移出。 |

### 仓库管理（`repositories`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_project_repositories` | `GET /projects/:projectCode/repositories` | `projectCode` | 按项目可读范围 | 查看项目登记的 Git 仓库、默认分支、用途和状态。 |
| `create_project_repository` | `POST /projects/:projectCode/repositories` | `name`、`remote_url`、`projectCode` | 负责人、管理员 | 项目负责人或管理员登记一个项目 Git 仓库及其默认主线分支。 |
| `update_project_repository` | `PATCH /repositories/:repository_code` | `repository_code`、`projectCode` | 负责人、管理员 | 修改项目仓库名称、用途、远端地址或默认分支。用 null 清空用途或默认分支。 |
| `archive_project_repository` | `PATCH /repositories/:repository_code` | `repository_code`、`projectCode` | 负责人、管理员 | 归档项目仓库，停止作为活跃仓库使用。操作前确认要归档的仓库编码。 |
| `restore_project_repository` | `PATCH /repositories/:repository_code` | `repository_code`、`projectCode` | 负责人、管理员 | 将当前项目已归档的仓库恢复为活跃状态。 |

### 项目计划（`planning`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_project_modules` | `GET /projects/:projectCode/modules` | `projectCode` | 按项目可读范围 | 列出项目功能模块、状态和排序。 |
| `create_project_module` | `POST /projects/:projectCode/modules` | `projectCode`、`name` | 负责人、管理员 | 创建项目功能模块，供需求和 Feature 关联。 |
| `update_project_module` | `PATCH /modules/:module_code` | `projectCode`、`module_code` | 负责人、管理员 | 修改项目功能模块的名称、说明、顺序或状态。 |
| `reorder_project_modules` | `PUT /projects/:projectCode/modules/order` | `projectCode`、`module_codes` | 负责人、管理员 | 按项目全部模块的完整编码顺序重排。 |
| `get_project_feature` | `GET /features/:feature_code` | `projectCode`、`feature_code` | 按项目可读范围 | 查项目 Feature 的目标、状态、所属模块与里程碑。 |
| `create_project_feature` | `POST /features` | `projectCode`、`title` | 负责人、管理员 | 创建项目 Feature，供需求、缺陷和任务关联。 |
| `update_project_feature` | `PATCH /features/:feature_code` | `projectCode`、`feature_code` | 负责人、管理员 | 修改项目 Feature 的目标、状态、归属或计划日期。 |
| `reorder_project_features` | `PUT /projects/:projectCode/features/order` | `projectCode`、`feature_codes` | 负责人、管理员 | 按项目全部 Feature 的完整编码顺序重排。 |
| `list_project_phases` | `GET /projects/:projectCode/phases` | `projectCode` | 按项目可读范围 | 列出项目阶段、日期和目标。 |
| `create_project_phase` | `POST /projects/:projectCode/phases` | `projectCode`、`name` | 负责人、管理员 | 创建项目阶段。日期使用 YYYY-MM-DD。 |
| `update_project_phase` | `PATCH /phases/:phase_code` | `projectCode`、`phase_code` | 负责人、管理员 | 修改项目阶段。显式 null 可清空目标或日期。 |
| `list_project_milestones` | `GET /projects/:projectCode/milestones` | `projectCode` | 按项目可读范围 | 列出项目里程碑、所属阶段、负责人和目标日期。 |
| `create_project_milestone` | `POST /projects/:projectCode/milestones` | `projectCode`、`phase_code`、`name` | 负责人、管理员 | 为当前项目已有阶段创建里程碑。 |
| `update_project_milestone` | `PATCH /milestones/:milestone_code` | `projectCode`、`milestone_code` | 负责人、管理员 | 修改项目里程碑的阶段、日期、状态或负责人。 |

### 需求与议题（`requirements`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_requirements` | `GET /requirements` | `projectCode` | 按项目可读范围 | 列出当前项目结构化需求、状态和来源。可按关键词筛选。 |
| `get_requirement` | `GET /requirements/:requirement_code` | `projectCode`、`requirement_code` | 按项目可读范围 | 读取结构化需求、验收条件和版本。 |
| `create_requirement` | `POST /requirements` | `projectCode`、`feature_code`、`title`、`body` | 项目成员 · 按业务规则 | 为当前项目的 Feature 创建需求草稿。模块、文档与 Feature 须同项目。 |
| `update_requirement` | `PATCH /requirements/:requirement_code` | `projectCode`、`requirement_code` | 负责人、管理员 | 修改当前需求描述、验收条件、开放问题或同项目的关联对象。 |
| `transition_requirement` | `POST /requirements/:requirement_code/transition` | `projectCode`、`requirement_code`、`to` | 负责人、管理员 | 按需求状态机推进或废弃需求，先读当前状态和验收条件。 |
| `list_requirement_documents` | `GET /projects/:projectCode/requirement-documents` | `projectCode` | 按项目可读范围 | 列出版本化需求文档，可按模块和状态筛选。 |
| `create_requirement_document` | `POST /projects/:projectCode/requirement-documents` | `projectCode`、`module_code`、`title`、`content` | 项目成员 · 按业务规则 | 为已有功能模块创建需求文档及首个 Markdown 修订。 |
| `get_requirement_document` | `GET /requirement-documents/:document_code` | `projectCode`、`document_code` | 按项目可读范围 | 读取需求文档正文、修订和关联需求。 |
| `revise_requirement_document` | `PATCH /requirement-documents/:document_code` | `projectCode`、`document_code`、`title`、`summary`、`content`、`keywords`、`change_summary` | 项目成员 · 按业务规则 | 核对当前内容后新增完整的需求文档修订，保留历史。 |
| `list_requirement_baselines` | `GET /projects/:projectCode/requirement-baselines` | `projectCode` | 按项目可读范围 | 列出项目冻结需求基线。 |
| `list_requirement_baseline_bindings` | `GET /projects/:projectCode/requirement-baselines/bindings` | `projectCode` | 按项目可读范围 | 查询任务和交接已绑定的冻结需求基线。 |
| `get_requirement_baseline` | `GET /projects/:projectCode/requirement-baselines/:baseline_code` | `projectCode`、`baseline_code` | 按项目可读范围 | 读取冻结基线采用的具体需求修订和内容。 |
| `compare_requirement_baseline` | `GET /projects/:projectCode/requirement-baselines/:baseline_code/diff` | `projectCode`、`baseline_code` | 按项目可读范围 | 比较冻结基线与当前需求或另一条基线。 |
| `create_requirement_baseline` | `POST /projects/:projectCode/requirement-baselines` | `projectCode`、`name`、`scope`、`reason`、`parent_baseline_code`、`requirements` | 负责人、管理员 | 确认需要冻结后创建需求基线，传入刚核对的父基线和需求修订。 |
| `list_project_ideas` | `GET /projects/:projectCode/ideas` | `projectCode` | 按项目可读范围 | 列出项目想法池，可按标题、详情或归档状态筛选。 |
| `create_project_idea` | `POST /projects/:projectCode/ideas` | `projectCode`、`title` | 项目成员 · 按业务规则 | 将已确认需要记录的观察或想法加入想法池。 |
| `update_project_idea` | `PATCH /ideas/:idea_code` | `projectCode`、`idea_code` | 项目成员 · 按业务规则 | 修改想法内容或归档状态。权限由创建者和项目角色决定。 |
| `list_requirement_topics` | `GET /projects/:projectCode/requirement-topics` | `projectCode` | 按项目可读范围 | 列出需求讨论议题，可区分讨论中、已决定和已归档。 |
| `create_requirement_topic` | `POST /projects/:projectCode/requirement-topics` | `projectCode`、`title` | 项目成员 · 按业务规则 | 创建待讨论的需求议题，可关联同项目想法。 |
| `get_requirement_topic` | `GET /requirement-topics/:topic_code` | `projectCode`、`topic_code` | 按项目可读范围 | 读取议题全文、讨论条目和当前决定。 |
| `add_requirement_topic_entry` | `POST /requirement-topics/:topic_code/entries` | `projectCode`、`topic_code`、`content` | 项目成员 · 按业务规则 | 向议题补充评论、备选方案或反馈。 |
| `record_requirement_topic_decision` | `POST /requirement-topics/:topic_code/entries` | `projectCode`、`topic_code`、`entry_type`、`content` | 负责人、管理员 | 经确认后登记议题决策。替代历史决定时给出原决定编码。 |
| `link_requirement_topic_ideas` | `POST /requirement-topics/:topic_code/ideas` | `projectCode`、`topic_code`、`idea_codes` | 项目成员 · 按业务规则 | 将当前项目的想法关联到现有议题。 |
| `link_requirement_topic_documents` | `POST /requirement-topics/:topic_code/documents` | `projectCode`、`topic_code`、`document_codes` | 项目成员 · 按业务规则 | 将当前项目的需求文档关联到现有议题。 |

### 设计与架构（`design`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_design_prototypes` | `GET /projects/:projectCode/design-prototypes` | `projectCode` | 按项目可读范围 | 列出项目视觉和交互原型。 |
| `get_design_prototype` | `GET /design-prototypes/:prototype_code` | `projectCode`、`prototype_code` | 按项目可读范围 | 查看项目原型及其版本、需求关联和预览入口。 |
| `create_design_prototype_link` | `POST /projects/:projectCode/design-prototypes` | `projectCode`、`title`、`content_kind`、`external_url` | 项目成员 · 按业务规则 | 登记已有原型链接和来源需求。 |
| `revise_design_prototype_link` | `PATCH /design-prototypes/:prototype_code` | `projectCode`、`title`、`content_kind`、`external_url`、`requirement_codes`、`prototype_code`、`change_summary` | 项目成员 · 按业务规则 | 为已有链接原型追加新修订，保留历史。先读取原型确定关系和内容。 |
| `list_architecture_documents` | `GET /projects/:projectCode/architecture-documents` | `projectCode` | 按项目可读范围 | 列出架构图源和说明文档。 |
| `create_architecture_document` | `POST /projects/:projectCode/architecture-documents` | `projectCode`、`title`、`content_kind`、`source_content` | 项目成员 · 按业务规则 | 创建 Mermaid 或 Draw.io 文本图源及首个修订。 |
| `revise_architecture_document` | `PATCH /architecture-documents/:document_code` | `projectCode`、`content_kind`、`source_content`、`document_code`、`base_revision`、`change_summary` | 项目成员 · 按业务规则 | 按当前版本修订 Mermaid 或 Draw.io 图源，保留历史。 |

### 缺陷管理（`defects`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_project_defects` | `GET /defects` | `projectCode` | 按项目可读范围 | 列出本项目缺陷及复现、预期、实际和证据。 |
| `report_defect` | `POST /defects` | `projectCode`、`feature_code`、`title`、`severity`、`action_steps`、`expected_result`、`actual_result`、`evidence` | 项目成员 · 按业务规则 | 用操作步骤、预期结果、实际结果和文字或链接证据提交缺陷。 |
| `transition_defect` | `POST /defects/:defect_code/transition` | `projectCode`、`defect_code`、`to` | 项目成员 · 按业务规则 | 按缺陷状态机推进，修复中需提供同一缺陷的修复任务。 |

### 技能库（`skills`）

| 工具名 | 业务接口 | 必填参数 | 范围或角色 | 用途 |
| --- | --- | --- | --- | --- |
| `list_project_skill_catalog` | `GET /projects/:projectCode/skills` | `projectCode` | 按项目可读范围 | 查看项目采用的技能、别名、修订和启用状态。 |
| `read_project_skill_text` | `GET /projects/:projectCode/skills/reader` | `projectCode`、`skill`、`revision` | 按项目可读范围 | 分页读取项目或当前 Run 固定技能的单个文本文件。 |
| `set_project_skill_version` | `PUT /projects/:projectCode/skills/:skill_code` | `projectCode`、`skill_code`、`revision`、`alias`、`enabled`、`base_generation` | 负责人、管理员 | 管理项目使用的技能版本和启用状态。传入刚读取的版本代数。 |
