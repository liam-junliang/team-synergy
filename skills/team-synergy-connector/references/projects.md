# 连接、项目和工具发现

## `read_connector_skill`

首次接入用 `{}` 读取技能入口。需要操作细节时传 `module`，可从 `search_tools {}` 返回的模块中选择。可选传入同一连接的 `projectCode`，按该项目当前角色筛选工具章节。结果包含 `name`、技能包内的 `path` 和 `markdown`。

## `search_tools`

用 `{}` 查看模块、用途和工具数。用 `module` 约束范围，`query` 匹配工具名或中英文关键词。`access` 取 `read` 时只看读取工具，取 `write` 时只看可能改变状态的工具。每页 `limit` 为 1–20，默认 8。列表带 `total`、`truncated` 和 `nextOffset`。若 `nextOffset` 是数字，保留原条件并将其填入 `offset` 继续，直到返回 `null`。每次查询均按目标 `projectCode` 当前角色和连接授权筛选。变更前仍须核对对象状态及操作权限。

```json
{"module":"tasks","query":"草稿","access":"write","limit":4}
```

已知完整工具名时，在 `query` 中传该名称并指定 `includeSchema: true`，只读取这个工具的 `inputSchema`。查询结果为空时，核对工具名称、授权和项目角色。

```json
{"query":"get_project_delivery_brief","includeSchema":true}
```

需要知道自己接下来该处理什么时，调用上述工具并传目标项目的 `projectCode`，查看交付统计和本人的执行、验收与管理待办。默认返回五项。可按 `responsibility` 筛选 `execution`、`review` 或 `coordination`。如有 `next_offset`，下次带上相同筛选和该值作为 `offset`。若 `assignee_unavailable` 或 `reviewer_unavailable` 为真，请项目管理者协调执行人或验收人。`needs_evidence` 表示需按原版本复测。未通过时，请当前验收人核实后退回。管理者还需协调阻塞和返工、安排验收并关闭已验收任务。读取 `get_task_workflow` 核对当前可用操作。

## `get_connection_context`

空参数核对账号和授权。`connectionScope` 为 `account` 时可跨项目，历史 `project` 授权仅限原项目。个人记忆另看 `allowPersonalMemory`。工具目录变化时，按提示用 `tools/list` 刷新宿主。

查项目时，在同一连接用 `list_projects` 找到目标，带 `projectCode` 再调用 `get_connection_context`。核对项目、角色、`allowTaskWrite` 和 `canAssign`。账号级 `allowTaskWrite` 仅代表连接授权，项目结果才反映该项目的写入权限。

- 只核对分身时，确认账号和 `agentCode`。未返回 `agentCode` 时仍可用账号查本人待办。需要分身时，在「我的 Agent」选择分身并为它授权。
- 本人私聊时，确认 `connectionScope` 为 `account` 且 `collaboration.privateChat` 为真。未选项目时 `projectSelection` 为 `optional`，可以跳过 `list_projects`，在「我的 Agent」核对本人另一个分身的编码。无需向项目共享。
- 分身参与项目协作时，选定已共享的项目。按项目结果中 `collaboration.directory` 的 `name` 和 `arguments` 只读查询分身目录。核对身份无需发消息或领取收件。

查看个人待办时，按项目结果中的 `firstRead.name` 和 `firstRead.arguments` 执行只读查询。`nextStep` 会提示下一步。未找到项目时核对账号、团队、连接范围、成员资格和分身共享情况。

## `list_projects`

列出本连接可访问的启用项目。`query` 按项目名、编码或团队名匹配，`limit` 默认 40，最多 100。返回 `items`、`total`、`truncated` 和 `nextOffset`。每个项目带 `projectCode`、项目名、团队、角色、协作权限和 `projectUrl`。同名项目先核对团队。截断时可将 `nextOffset` 作为下一次查询的 `offset`，也可以用更具体的名称或编码搜索。

把选中的 `projectCode` 用在同一连接后续的项目工具上。同一对话可交替处理多个项目。工具报 `project_forbidden`、`connector_project_mismatch` 或找不到对象时，核对连接命名空间、项目角色与对象归属，重新从该连接取编码。

**本机挂载恢复。** 选择云端项目或登记仓库不会绑定本机目录。以下命令由操作者在原 Git 目录的终端执行，Connector 无法代为执行。

`task attach` 返回 `claim_context_failed` 表示已领取。保留 `error.details.run_code`，用 `tsp task status TASK_CODE` 确认原运行仍为 `active`。用 `tsp auth status` 和 `tsp project current` 核对领取账号、平台和项目。若原目录未绑定，确认无误并获准后执行 `tsp project bind PROJECT_CODE`。

仅当原提交未变、绑定匹配且整个 `.agent/runs/RUN_CODE` 目录不存在时，才用原编码执行 `tsp task recover TASK_CODE --run-code RUN_CODE --workspace .`，然后读 `pack` 指向的简报。私有工作树、交接中或已有运行目录时保留原文件，不删除、不重置、不重领。

## `list_project_members`

传目标 `projectCode` 读取成员。结果的 `data` 含 `user_code`、`display_name`、`role`。分派时，将核对过的成员 `user_code` 作为 `assign_task` 的 `assignee_principal_code`。名称重复时确认身份。成员仍需具备该任务所需的权限。

## `list_project_agents`

仅分身连接可用。用 `get_connection_context` 核对 `agentCode` 和目标项目，双方均须共享到该项目。传 `projectCode`，`limit` 为 1–50，默认 50。若 `has_more` 为真，保留项目和筛选条件，将 `next_cursor` 传给 `cursor`。按 `agent_code` 排除自己并核对接收人、账号和能力。在线状态仅反映最近心跳。
