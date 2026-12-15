# tsp CLI

在 Agent 中心选择后台协作，使用 `tsp agent connect --background` 接入指定分身和执行器。服务由同版本的 `tspd` 运行。用 `tsp service status` 查看本机绑定，用 `tsp service doctor` 检查可用性。详见[接入、切换与断开说明](../../docs/91-agent-studio.md#用-tspd-在后台接收咨询)和[后台协作方案](../../docs/92-agent-background-collaboration.md)。

## 记忆读取轮次

同一问题需要多步取证时，可以用 `goal` 开始读取轮次。`tsp tools call` 和 stdio MCP 接受相同的工具名称和 JSON 参数。普通常识和算术可直接回答。单次读取可省略轮次参数，原有调用可沿用 `context_receipt`。

首次操作传入 `goal`，可选 `diagnosis`（诊断）、`release`（发布）、`format`（格式）、`context`（背景）或 `general`（一般）。`search_memory`、`read_memory_brief` 和 `read_memory_source` 在轮次中需要明确 `scope`，可选 `project` 或 `personal`。查询本人的常用格式可直接调用 `list_personal_memories`。

以下 PowerShell 示例使用已绑定的项目。也可以向每次调用传同一个 `--project` 编号。

```powershell
$first = tsp tools call search_memory --input '{"query":"支付回调重试","scope":"project","goal":"diagnosis"}' | ConvertFrom-Json
$turn = $first.data.content[0].text | ConvertFrom-Json
$turn
```

按返回的 `evidence`、`gaps` 和 `remaining` 确定下一步，将 `$turn.receipt` 作为 `receipt` 传入，并沿用原来的 `goal`。后续也可以换一个 CLI 进程或通过 stdio MCP 继续，同一轮次需沿用同一项目和登录会话。`gap` 可说明还缺哪项依据。`goal`、`receipt`、`gap` 可放在顶层，也可统一放进 `turn`。每次使用一种形式，旧 `context_receipt` 用于独立的非轮次读取。

要查项目资料原文，把项目资料证据条目的 `source` 作为精确修订编号传给 `read_project_material` 的 `sourceCitation`。可用 `offset` 和 `limit` 分页，单位为从零开始的 UTF-16 字符偏移和字符数。目录路径、管理编号和行范围仍可通过省略 `turn` 的独立资料读取调用使用。项目权限及修订是否当前有效由服务端核验。

依据充分时，使用最新回执结束轮次。还需澄清时，将 `reason` 改为 `clarify`，可用 `gap` 写明缺失的证据。

```powershell
$inputJson = @{ reason = 'sufficient'; goal = 'diagnosis'; receipt = $turn.receipt } | ConvertTo-Json -Compress
tsp tools call finish_memory_read --input $inputJson
```

为 Agent 连接启用严格轮次可设置 `TSP_MEMORY_REQUIRE_TURN=1`，也可在 `tsp mcp` 启动或 `tsp agent connect` 安装时加 `--require-memory-turn`。严格连接要求记忆读写传顶层 `goal`，结束时还要传 `receipt`。查询本人的偏好用 `read_memory_brief` 或 `search_memory`，并设置 `scope` 为 `personal`。项目资料的目录、grep 和其它独立业务工具可继续使用。

宿主为每道题单独启动本机 MCP 时，可以在严格模式下传 `--memory-task-id <id>` 或设置 `TSP_MEMORY_TASK_ID`。同一道题沿用同一进程和 `goal`，回执由宿主代续，`finish_memory_read` 只需 `goal` 和 `reason`。正常关闭进程时，宿主会尝试用 `clarify` 结束仍开启的轮次。并发题目各自启动进程。任务 ID 无法跨进程取回回执，共享会话和远程连接仍使用显式回执。

如果用户同时要求核对项目原文和本人格式，宿主可以把从本题识别的证据要求作为 `--memory-task-needs project_original,personal_preference` 传给单题进程。也可在普通轮次的首次调用传 `needs` 数组。Agent 自选检索范围和顺序，每步从工具结果的 `proof.missing` 查看缺项。服务端在结束前核对原件和偏好的当前修订，`proof.citations` 给出可以引用的修订编号。拿不到必要依据时用 `reason=clarify` 并告知缺项。

单题宿主可将回执中的 `nextTools` 与 MCP 的可用工具目录取交集，让模型从这些工具中选择下一步并填写参数。待补项保存在 `proof.missing`，可用动作在 `proof.available`。如需用户澄清，使用 `reason=clarify` 和 `gap` 写明原因。轮次结束后再生成自然语言答复。宿主能看到答复草稿时，可对照最近一次成功的工具结果，把遗漏的修订引用反馈给模型一次；独立 MCP 进程看不到最终答复。[本机宿主示例](../../scripts/verify-memory-mixed-task.mjs)

宿主可以调用 `@team-synergy/contracts` 的 `memoryTaskAnswerContext(toolResults)` 组装作答依据。`toolResults` 保存同一轮真实工具响应，并以终态回执收尾。返回值只包含终态引用仍有效的原文和偏好以及缺项；宿主把这些片段交给模型组织答案。

连续两次重复取证会以 `clarify` 收口，返回新证据可重置计数。缓存命中和重放已用回执都不扣取证预算；实际读到相同正文仍占用一次调用。

## 读取和记录经验

项目的 Agent 经验推荐默认暂停。项目管理员可在“记忆中心 → 经验”选择项目后启用或暂停。暂停立即停止该项目内个人和项目经验的自动召回、按旧引用展开和建议交付。普通原件检索继续可用，已授权的经验写入仍会收到回执，管理界面保留记录和修订。

用 `recall_experiences` 指定 `scope`，并在 `conditions` 里提供 `system`、`version` 和 `symptom`。多步取证可传 `turn` 计入同一轮次。结果中的验证状态和原始证据用于判断经验是否适用于当前情况。

`propose_experience` 和 `record_experience_outcome` 默认关闭。要在一次 `tsp tools call`、stdio MCP 连接或 `tsp agent connect` 配置中开启，按需传 `--allow-personal-experience-write` 或 `--allow-project-experience-write`。`tsp tools list` 和 `tsp tools search` 接受相同开关，可检查该配置开放的范围。平台仍会校验账号、项目和来源权限。记录经验时也可沿用当前 `turn`，回执和预算随操作更新。经验的纠正、撤回、恢复与历史修订在记忆中心处理。
