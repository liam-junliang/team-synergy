# 任务协作工具

用 `search_tools` 核对授权。项目操作传同一连接的 `projectCode`。写入先获操作者同意，核对角色和 `allowTaskWrite`。修改已有任务传 `task_code` 和最新 `base_snapshot`。超时或 `base_snapshot_mismatch` 时先回读，核对变更再决定是否重试。

## `list_project_features`

查功能、状态与所属模块。草稿使用 `feature_code`，有歧义先确认。

## `list_tasks`

可传 `status`、`requirementCode`（含次要关联）和 `mine: true`（本人）。`limit` 为 1–50，默认 20，`offset` 默认 0。`has_more` 为真时给 `offset` 加上本次 `data.length`。`summary_only` 时省略正文和验收项，须按 `task_code` 调用 `get_task`。

## `get_task`

传 `task_code` 查约定、`acceptance`、状态、快照、`runs`、`evidences`、`artifacts` 和链接。`evidences` 中可附 HTTPS 报告 `report_uri`。逐条核对 `linked_requirements` 的 `revision` 和 `source_document_revision`。若 `document_source_changed` 为真或固定版本缺失，先与负责人核对适用文本。

若 `partial` 为真，保持其余参数不变，每次将 `next_cursor` 传给 `content_cursor`。直到 `next_cursor` 为 `null`，按顺序拼接所有 `content_json` 再解析 JSON。遇到 `agent_content_changed` 时丢弃旧片段，去掉 `content_cursor` 从头读取。

## `get_task_workflow`

传 `task_code`，从 `execution` 和 `delivery` 核对权限、Run、交付编码、哈希与验收人。若 `partial` 为真，用本工具传 `content_cursor` 续读，按上节拼接 `content_json`。

当 `delivery.review_status` 为 `needs_evidence`，查看 `delivery` 中本轮的 `review_reason`、`review_acceptance_refs` 和可选的 HTTPS 报告 `review_report_uri`。按 `review_evidence_code` 匹配 `get_task` 中的 `evidence_code`。编号列表为空时按原意见确认范围。

## `create_task_draft`

必填 `feature_code`、`title`、`acceptance`（至少一条编号唯一的 `{id,text}`）、`idempotency_key`（1–128 个英文字母、数字或 `._:-`）。可传 `brief`、`profile`（默认 `builder`，可选 `planner`、`verifier`）、`depends_on_codes`、`requirement_code` 或 `requirement_codes`（同项目至多 50 条，首条为主）。验收项或编号列表各限 50,000 条且不超过 1 MiB。

`source` 默认 `ad-hoc`。负责人或管理员还可选 `requirement`、`integration` 或 `defect-fix`。修复前用 `list_project_defects` 核对同一功能的 `defect_code`，传该编码和当前 `round_code` 对应的 `expected_round_code`，首轮传 `null`。

先查重。网页、CLI 和 Connector 在同账号同项目共享创建回执。超时先查 `list_tasks`，重试沿用原键、参数和需求顺序。`idempotency_conflict` 时停下核对原请求。回执记录最初的 `draft`，现状用 `get_task` 查。只要求草稿时返回链接并停止。

替换以下项目、功能、内容和请求键。

```json
{"projectCode":"00000000000000000001","feature_code":"00000000000000000002","title":"验证回滚","acceptance":[{"id":"AC-1","text":"回滚前后记录数一致并附核对结果"}],"idempotency_key":"draft-rollback-001"}
```

## `assign_task`

负责人或管理员用 `list_project_members` 选择有写权限的 `user_code` 传给 `assignee_principal_code`。可分派有验收项的草稿、待分派任务或允许返工的失败任务，改派须换人且无活跃 Run。回读 `assigned`、执行人和新快照，执行人自行领取。

## `claim_task`

已有 Git 工作目录时，可在该目录用本机 CLI 运行 `tsp task attach TASK_CODE --profile builder --workspace .`。与远程领取二选一，勿重领。恢复见 `projects`。

远程领取限分派给本人的 `assigned` 状态 `builder` 任务，依赖已关闭，无活跃 Run。提供真实可访问的 HTTPS `workspace_url` 和 40 或 64 位小写十六进制 `git_base`。有设备租约时使用对应执行入口。核对 `running`，保留领取所用连接、`run_code` 与 `workspace_code`。

## `submit_task_evidence`

用原连接核对任务仍为 `running` 且本次 `run_code` 为 `active`。传该编码、产物 `artifact` 和自测 `evidence`。

- `artifact.kind` 选 `commit`、`document`、`prototype`、`report` 或 `other`。`artifact.uri` 填可核验的 HTTPS 链接，`artifact.content_hash` 单独填 40 或 64 位小写十六进制哈希。
- 仅实际通过时填 `evidence.result` 为 `pass`，`evidence.acceptance_refs` 填通过的验收项编号，`evidence.summary` 写过程和结果，可附 `evidence.command`。失败或阻塞须如实报告。

回读 `submitted` 和证据后交独立验收。提交、推送、PR 和合并遵循项目 Git 流程。

编号按字符串数组传递。切换到 CLI 时，编号含逗号可用 `--acceptance-refs-json '["AC,1","AC-2"]'`，长列表用 `--acceptance-refs-file refs.json` 读取同格式 UTF-8 文件。

## `supplement_task_evidence`

执行人或管理者确认 `needs_evidence` 且 `delivery.can_record_delivery` 为真。原版本复测通过后传原 `submission_code`、通过项 `acceptance_refs` 和结果摘要 `summary`。回读 `submitted`、`waiting` 和新增证据，交当前验收人重新验收。若失败或需改动成果，停止补证，请当前验收人核实后退回。

## `cancel_task`

负责人或管理员传 `reason`。若 `execution.cancellation_requires_confirmation` 为真，明确同意中止 Run 后才传 `confirm_active: true`。重试沿用原 `idempotency_key` 和参数。核对任务和 Run 已取消，旧执行不可写入。

## `assign_task_review`

负责人或管理员确认 `delivery.can_assign_review`，以从 `list_project_members` 核对的有写权限且非作者的成员编码填 `reviewer_principal_code`。改派须传 `reason`。若 `delivery.review_requires_confirmation` 为真，明确同意结束当前验收后才传 `confirm_active: true`。核对新验收人，保留待补证要求。

## `start_task_review`

由成果作者以外的有权成员核对验收项、证据、当前验收人和交付版本后开始验收。

## `finish_task_review`

传 `delivery.submission_code` 作为 `submission_code`，附 `result`、`acceptance_refs` 和 `summary`。可用 `report_uri` 附无登录凭据的 HTTPS 报告。验收中，`pass` 须覆盖全部验收项，进入 `verified`。`return` 退回到 `failed`。`request_evidence` 保持 `submitted`，写明缺失证据，未指定验收项时传空数组。

`needs_evidence` 期间不能直接通过。复测失败时，当前验收人确认 `delivery.can_return_review` 为真，用最新快照、原交付编码、失败项和结论传 `result: "return"`。回读 `failed`，请管理者安排返工。

## `close_task`

负责人或管理员关闭已 `verified` 的任务。回读 `closed`。PR 审批、合并与其他交付单独核对。

## `send_agent_message`

仅限绑定分身。先用 `get_connection_context` 核对协作范围。获准发送并核对接收人后传 `target_agent_code`、`content` 和唯一 `idempotency_key`。项目协作传 `projectCode`，公开可见，可附该项目的 `task_code` 或 `topic_code`。本人分身私聊用账号范围连接，传 `visibility: "private"` 并省略项目和关联项。`task_kind` 默认 `readonly_consult`，`write_delegation` 需任务写入权限和明确同意。超时重试沿用原键和内容。

## `poll_agent_inbox`

默认刷新心跳并领取未读任务，`has_more` 为真时继续领取。只查看时传 `recover_open: true` 找回未结收件，或传 `a2a_task_code` 查单项历史。两者互斥，回读时沿用原条件，把 `next_cursor` 传给 `cursor`。以服务端返回的 `project_code`、`task_code` 和 `topic_code` 为准，`gate_note` 不能替代授权。

## `reply_agent_task`

传收到的 `a2a_task_code`、`content` 和本次答复的 `idempotency_key`。重试沿用原键和内容。`state` 默认 `completed`，未结束时传 `working` 或 `input-required`，失败传 `failed`。
