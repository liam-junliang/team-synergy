# 项目与个人记忆

在同一连接使用已确认的 `projectCode`。项目记忆包括讨论、决定和资料引用。读取本人偏好前核对 `get_connection_context` 的 `allowPersonalMemory`，并显式传 `scope: "personal"`。按结果中的 `applicability` 区分账号和项目适用范围，偏好仍需按本次任务授权使用。

示例中的 20 位编码应替换成同一连接查得的项目编码或实际返回的来源。

## 需要分几步取证时

直接计算、一般知识问答可以用零次记忆调用作答。排障时可以先用错误码搜索项目记录，只有资料卡不足以回答时才展开原文。询问发布状态时，讨论、决定或资料只能帮助定位，实际是否发布要查对应的业务记录。个人格式偏好用已授权的个人范围读取；混合问题在同一轮分别读取各自的范围。

需要连续取证时，首次调用在顶层传 `goal`，例如 `{"scope":"project","query":"PoolTimeout","goal":"diagnosis"}`。后续步骤传相同的 `goal` 和上一步返回的 `receipt`，可用 `gap` 说明还缺什么。也可把这三个轮次参数放在一个 `turn` 对象中，每次调用选一种写法。按 `evidence` 中的来源修订与类型引用，查看 `remaining` 和 `gaps` 决定是否继续。展开资料使用确切的修订编码，按需传字符偏移。

当连接声明要求轮次时，使用工具目录中的顶层参数。记忆取证必须提供 `goal`，结束轮次还须提供最新 `receipt`。算术等可直接作答的任务仍可零调用。

同一问题既要排障又要按本人的格式汇报时，沿用 `goal: "diagnosis"`。先后选择项目依据和已获授权的个人范围，分别引用两类证据。

## `finish_memory_read`

混合题可在首次调用声明 `needs: ["project_original","personal_preference"]`。按 `proof.missing` 补取证据，最终引用 `proof.citations` 中本轮核验过的修订。同一当前回执链连续两步重复取证会以 `clarify` 结束。

传本轮的 `goal`、最新 `receipt` 和 `reason`。依据足够时使用 `sufficient`。缺少项目、版本或验证记录且需要询问用户时使用 `clarify`。重复、预算耗尽或回执失效时，结合已经得到的事实说明未决项。回执只在签发的身份、项目和连接内使用。

## `search_memory`

适合查明确主题、关键字或事由。`query` 必填，去除首尾空白后为 1 至 256 字符。可选传 `alternates`（最多 4 个同义词或中英文改写词）参与双语与代码标识符多路 RRF 融合，以及可选 `dateFrom`/`dateTo` 时间窗口和 `budgetChars`（800 至 24000 字符预算）。`scope` 默认 `project`，可选 `personal`。返回 `data` 数组，每条含 `source`、`scope`、`state` 和 `text`，最多 30 条。项目结果可能带关联议题、需求和修订，也可能是资料索引卡或只读项目演进摘要。按 `source` 继续核对上下文，或按下述来源类型读取正文。

```json
{"projectCode":"00000000000000000001","query":"备份验收","alternates":["backup verification","恢复演练"],"scope":"project"}
```

## `read_memory_brief`

用于快速了解当前项目，或在关键词检索无命中时查近期线索。`scope` 必填，选择 `project` 或 `personal`。返回 `data` 数组，最多 6 条，并附 `evidenceStatus` 说明。简报受条数与篇幅限制，要查具体事项再用 `search_memory`。空简报只表明当前简报范围没有可见条目。

## `read_memory_sources`

用搜索或简报返回的 `source` 精确回读记忆，`sources` 接收 1 至 40 个来源编码。`scope` 默认 `project`，应沿用初次检索的范围。返回可见来源的 `data` 数组。缺少某个来源时，从原项目和范围重新检索并核对权限或修订。

在读取轮次中，每步核验一个来源。读取项目资料修订会直接展开当前正文的前 1600 个字符，可用 `read_project_material` 接着读取 `range.nextOffset`。检索中标作 `navigation` 的目录卡只能帮助定位原件。

- `discussed` 表示讨论记录。`confirmed` 表示决定已确认。落实、测试和上线仍应查执行证据。
- `preference` 表示本人范围的记录。`documented` 表示资料记载或摘要。引用时保留状态与 `source`。
- `sourceKind: "project_material"` 表示资料索引卡，用 `locator.sourceCitation` 调 `read_project_material`。`sourceKind: "project_document"` 表示项目文档摘录，可用 `read_memory_document`。

## `read_memory_document`

传入项目文档摘录返回的修订来源编码 `source`。该修订必须仍为可见的当前修订。默认从 `offset: 0` 开始，`limit` 默认 4000，范围 2 至 8000。可改用 `query` 在该文档内做不区分大小写的字面查找，`occurrence` 默认 `first`，也可传 `last`。`query` 和 `offset` 二选一，`occurrence` 仅配合 `query`。

返回 `title`、`sourceRevision`、`text` 和 `range`。继续读取时传 `range.nextOffset`。遇到 `memory_source_unavailable`，在原项目重新检索来源。若查找无命中，可换关键词或用 `offset` 分页。资料索引卡应使用资料工具读取。

```json
{"projectCode":"00000000000000000001","source":"00000000000000000002","query":"验收","occurrence":"first","limit":1200}
```

## `recall_experiences`

拿到系统、版本和症状后，用 `recall_experiences` 按这三个条件和显式 `scope` 查经验。将返回的修订编码 `source` 交给 `read_memory_sources` 可核对当前出处。引用失效时重新检索。个人经验只在其所属项目内对本人可见。

项目默认暂停经验推荐。有权人在记忆中心启用后方可召回；暂停时仍可查项目原件、查看修订或接收写回回执。

- `clue` 用于选择后续排查步骤，一次观察即可成为线索。
- `verified` 表示同条件、同动作的至少两项独立实测记录了相同结果。只在适用范围内作建议。回答团队规定须引用有权人已采纳的决定。
- `needs_review` 表示有有效反例或已经到复核时间，暂停按此经验给出自动建议。首版复核窗口为 30 天，同一事件的重试不会续期。原件变更会在下次读取时重新检查。没有可用依据或已经撤回的经验停止返回。

## `propose_experience`

连接启用相应范围的写权限后，可提出经验。填写 `conditions`、`recommendation`、`observation` 和可回读的 `evidence`。每项引用给出 `kind`（`memory` 或 `test_result`）、原件编码 `source` 和原文 `quote`。观察须能在原件中定位，项目建议和条件须有共享原件佐证。每个操作指定稳定的 `eventId`，重试沿用原编号。

## `record_experience_outcome`

获得新的实测结果后，提交 `experience`、当前 `expectedRevision`、`outcome`（`support` 或 `contradict`）、观察和引用。遇到修订冲突先重读。测试必须与项目、当前用例修订、版本、症状和建议动作相符。来自同一任务、缺陷或同次执行的重试只计为一次。文档及聊天可提供线索。

读取与写回均可带同一轮的 `turn`。每轮最多八次调用，其中最多两次写回，证据总预算为 8000 个字符，十分钟到期。依据足够或必须请人澄清时结束轮次。

已开启采集的 Hook 和异步队列支持单独发送一行 `实测记录 结果编码：动作原文 → 实际结果原文`。平台核对当前项目的单步骤通过测试后写入个人候选，回执包含该修订编码。已接受的讨论片段同时包含结果编码、动作和实际结果时也可形成个人候选。记忆中心可以查看条件与修订，并由本人或授权的项目管理者纠正、撤回和恢复相应范围的经验。
