# 记忆读取轮次

同一问题需要多步取证时，可以用 `turn` 追加读取。`tsp tools call` 和 stdio MCP 接受相同的工具名称和 JSON 参数。普通常识和算术可直接回答。单次读取可以省略 `turn`，原有调用仍支持 `context_receipt`。

首次操作在 `turn.goal` 选择 `diagnosis`（诊断）、`release`（发布）、`format`（格式）、`context`（背景）或 `general`（一般）。`search_memory`、`read_memory_brief` 和 `read_memory_source` 需要明确 `scope`，可选 `project` 或 `personal`。

以下 PowerShell 示例使用已绑定的项目。也可以向每次调用传同一个 `--project` 编号。

```powershell
$first = tsp tools call search_memory --input '{"query":"支付回调重试","scope":"project","turn":{"goal":"diagnosis"}}' | ConvertFrom-Json
$turn = $first.data.content[0].text | ConvertFrom-Json
$turn
```

按返回的 `evidence`、`gaps` 和 `remaining` 确定下一步，将 `$turn.receipt` 作为 `turn.receipt` 传入，并沿用原来的 `goal`。后续也可以换一个 CLI 进程或通过 stdio MCP 继续，同一轮次需沿用同一项目和登录会话。`turn.gap` 可说明还缺哪项依据。请将轮次的 `turn.receipt` 和旧读取方式的 `context_receipt` 分开使用。

要查项目资料原文，把项目资料证据条目的 `source` 作为精确修订编号传给 `read_project_material` 的 `sourceCitation`。可用 `offset` 和 `limit` 分页，单位为从零开始的 UTF-16 字符偏移和字符数。目录路径、管理编号和行范围仍可通过省略 `turn` 的独立资料读取调用使用。项目权限及修订是否当前有效由服务端核验。

依据充分时，使用最新回执结束轮次。还需澄清时，将 `reason` 改为 `clarify`，可在 `turn.gap` 写明缺失的证据。

```powershell
$inputJson = @{ reason = 'sufficient'; turn = @{ goal = 'diagnosis'; receipt = $turn.receipt } } | ConvertTo-Json -Compress
tsp tools call finish_memory_read --input $inputJson
```
