# 项目与个人记忆

在同一连接使用已确认的 `projectCode`。项目记忆包括讨论、决定和资料引用。读取本人偏好前核对 `get_connection_context` 的 `allowPersonalMemory`，并显式传 `scope: "personal"`。按结果中的 `applicability` 区分账号和项目适用范围，偏好仍需按本次任务授权使用。

示例中的 20 位编码应替换成同一连接查得的项目编码或实际返回的来源。

## 需要分几步取证时

直接计算、一般知识问答可以用零次记忆调用作答。排障时可以先用错误码搜索项目记录，只有资料卡不足以回答时才展开原文。询问发布状态时，讨论、决定或资料只能帮助定位，实际是否发布要查对应的业务记录。个人格式偏好用已授权的个人范围读取；混合问题在同一轮分别读取各自的范围。

给读取工具传 `turn` 即可使用跨步预算。第一步例如 `"turn":{"goal":"diagnosis","gap":"连接池告警的原始依据"}`。后续步骤传相同的 `goal` 和上一步返回的 `receipt`。按 `evidence` 中的来源修订与类型引用，查看 `remaining` 和 `gaps` 决定是否继续。展开资料使用确切的修订编码，按需传字符偏移。避免重复相同检索或已展开页。

依据足够时调用 `finish_memory_read`，原因用 `sufficient`；缺少项目、版本或验证记录且需要询问用户时用 `clarify`。重复、预算耗尽或回执失效时，结合已经得到的事实说明未决项。回执只在签发的身份、项目和连接内使用。

## `search_memory`

适合查明确主题、关键字或事由。`query` 必填，去除首尾空白后为 1 至 256 字符。可选传 `alternates`（最多 4 个同义词或中英文改写词）参与双语与代码标识符多路 RRF 融合，以及可选 `dateFrom`/`dateTo` 时间窗口和 `budgetChars`（800 至 24000 字符预算）。`scope` 默认 `project`，可选 `personal`。返回 `data` 数组，每条含 `source`、`scope`、`state` 和 `text`，最多 30 条。项目结果可能带关联议题、需求和修订，也可能是资料索引卡或只读项目演进摘要。按 `source` 继续核对上下文，或按下述来源类型读取正文。

```json
{"projectCode":"00000000000000000001","query":"备份验收","alternates":["backup verification","恢复演练"],"scope":"project"}
```

## `read_memory_brief`

用于快速了解当前项目，或在关键词检索无命中时查近期线索。`scope` 必填，选择 `project` 或 `personal`。返回 `data` 数组，最多 6 条，并附 `evidenceStatus` 说明。简报受条数与篇幅限制，要查具体事项再用 `search_memory`。空简报只表明当前简报范围没有可见条目。

## `read_memory_sources`

用搜索或简报返回的 `source` 精确回读记忆，`sources` 接收 1 至 40 个来源编码。`scope` 默认 `project`，应沿用初次检索的范围。返回可见来源的 `data` 数组。缺少某个来源时，从原项目和范围重新检索并核对权限或修订。

- `discussed` 表示讨论记录。`confirmed` 表示决定已确认。落实、测试和上线仍应查执行证据。
- `preference` 表示本人范围的记录。`documented` 表示资料记载或摘要。引用时保留状态与 `source`。
- `sourceKind: "project_material"` 表示资料索引卡，用 `locator.sourceCitation` 调 `read_project_material`。`sourceKind: "project_document"` 表示项目文档摘录，可用 `read_memory_document`。

## `read_memory_document`

传入项目文档摘录返回的修订来源编码 `source`。该修订必须仍为可见的当前修订。默认从 `offset: 0` 开始，`limit` 默认 4000，范围 2 至 8000。可改用 `query` 在该文档内做不区分大小写的字面查找，`occurrence` 默认 `first`，也可传 `last`。`query` 和 `offset` 二选一，`occurrence` 仅配合 `query`。

返回 `title`、`sourceRevision`、`text` 和 `range`。继续读取时传 `range.nextOffset`。遇到 `memory_source_unavailable`，在原项目重新检索来源。若查找无命中，可换关键词或用 `offset` 分页。资料索引卡应使用资料工具读取。

```json
{"projectCode":"00000000000000000001","source":"00000000000000000002","query":"验收","occurrence":"first","limit":1200}
```
