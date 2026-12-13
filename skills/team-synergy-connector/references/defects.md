# 缺陷管理

先查重并核对同项目的 Feature。报告应包含操作、预期、实际、证据四项。回归与关闭要引用实际通过的验证和当前状态。

## `list_project_defects`

传 `projectCode`，可选 `feature_code`、`status`、`limit`（1–50，默认 50）、`offset`（默认 0）。`has_more` 为真时用 `next_offset` 续页。`summary_only` 为真时只展示本轮最近三条修复任务，`fix_tasks_omitted` 统计其余记录。查看完整证据和修复历史时清除列表的 `offset` 并传单个 `defect_code`。

若 `partial` 为真，保持其余参数不变，每次将 `next_cursor` 传给 `content_cursor`。直到 `next_cursor` 为 `null`，按顺序拼接所有 `content_json` 再解析 JSON。遇到 `agent_content_changed` 时丢弃旧片段，去掉 `content_cursor` 从头读取。

## `transition_defect`

先核对缺陷状态、证据和修复任务。获得授权后传 `projectCode`、`defect_code`、`to` 和当前 `round_code` 对应的 `expected_round_code`，首轮传 `null`。进入 `fixing` 时传同缺陷本轮未取消的 `fix_task_code`，至少一项本轮修复任务验收通过才可转 `retest`。轮次变化时重新查本轮任务，勿沿用旧修复记录。
