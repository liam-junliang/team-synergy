# Team Synergy Agent 操作手册

## 1. 确认账号、项目与授权

### 优先使用 HTTP Connector

无需下载 Connector 或安装 CLI。在支持远程 HTTP MCP 与 OAuth 的宿主中，从平台「Agent 接入」复制 HTTP Connector 服务地址，并在宿主的 MCP 或 Connector 设置中添加远程连接。宿主发起 OAuth 后，在浏览器登录 TeamSynergy。已有登录会话时会直接进入授权页。核对账号、客户端和回调地址，按需授权后返回宿主。账号授权允许同一个会话按项目权限操作多个项目，无需安装 `tsp` 或绑定本地目录。

默认按需查项目资料。要创建和推进任务，在授权页选择「任务协作」。账号个人记忆读取单独授权，连接保持会话采集关闭。无法发起 OAuth 且支持自定义请求头的宿主，可在接入页的高级设置生成有期限的授权凭据。

### 在当前 Connector 确认账号、项目与工具

先在 HTTP Connector 调用 `get_connection_context {}`，核对返回的 `userCode`、账号和授权范围。身份不符时停止操作，重新选择账号和连接。需要操作指南时用 `read_connector_skill {}`，传 `module` 查详情。

查项目时，用同一连接的 `list_projects {}` 找到目标，带上 `projectCode` 再调用 `get_connection_context` 核对项目与角色。按 `firstRead.name` 和 `firstRead.arguments` 做首次只读查询，通常用 `get_project_delivery_brief` 查个人待办。后续项目操作沿用该连接和 `projectCode`。切换项目时分开保留来源，写入目标不明确时先确认。

列表为空时按 `nextStep` 处理。新账号没有可访问项目时，可在「团队与项目」创建项目或请负责人将你加入项目。分身连接请在「我的 Agent」核对项目共享。重查前先清除搜索和分页条件。

### 让两个分身协作

先在 HTTP Connector 用 `get_connection_context {}` 核对账号和 `agentCode`。缺少 `agentCode` 时仍可查本人待办。需要分身协作时，在「我的 Agent」选择分身并为它授权。

- **本人私聊。** `projectSelection` 为 `optional` 时可跳过选项目。确认 `connectionScope` 为 `account` 且 `collaboration.privateChat` 为真，从「我的 Agent」核对本人另一个分身的编码。无需共享项目。
- **项目协作。** 双方都要共享到同一项目。带 `projectCode` 调用 `get_connection_context`，按 `collaboration.directory` 的 `name` 和 `arguments` 调用 `list_project_agents`。若 `has_more` 为真，将 `next_cursor` 传给 `cursor`。排除自己，核对接收人的 `agent_code`、账号和能力。

只核对连接时到这里即可。获准发送后，调用 `send_agent_message`，传 `target_agent_code`、`content` 和唯一的 `idempotency_key`。私聊传 `visibility: "private"`，省略项目、任务和议题编码。项目消息传 `projectCode`，在项目内公开。

只查未结收件用 `poll_agent_inbox {"recover_open":true}`。查单项历史时改传 `a2a_task_code`。两种回读均不领取，翻页时将 `next_cursor` 传给 `cursor`。项目内接续保留 `projectCode`。省略两种回读参数会领取未读消息，未指定项目时可能同时领取多个项目与私聊的消息。

接收方用 `reply_agent_task` 传入 `a2a_task_code`、`content` 和新的 `idempotency_key`。重试同一次操作须保留原键和参数。仅在收件策略允许且 `capabilities.conditional_auto_reply` 为真时自动答复只读咨询。把发起方最新请求的 `message_code` 作为 `auto_reply_to`。若已有新消息、人工接手或返回 `auto_reply_stale`，停止自动答复并回读历史。不要移除条件重发。写委派须在平台批准后由人确认处理。

### 查找工具和项目待办

用 `search_tools {}` 看模块概况。按 `module` 和 `query` 查找工具，传目标 `projectCode` 可按当前项目权限筛选。调用时以当前连接返回的参数定义为准。

```text
get_connection_context  {}
list_projects  {}
```

核对项目与团队，用确认过的编码替换 `PROJECT_CODE`。按该项目返回的 `firstRead` 选择首次查询。

```text
get_connection_context  {"projectCode":"PROJECT_CODE"}
get_project_delivery_brief  {"projectCode":"PROJECT_CODE"}
search_tools  {"projectCode":"PROJECT_CODE","module":"tasks","query":"草稿"}
read_connector_skill  {"module":"tasks"}
```

先查看简报中的本人执行、验收和管理待办。简报默认列出五条优先项。若有 `next_offset`，沿用原项目和筛选条件，将它作为下一次的 `offset`。用 `responsibility` 选择 `execution`、`review` 或 `coordination`。按需用 `get_task` 和 `get_task_workflow` 读取同一项目的任务与操作条件。请给操作者一个明确的下一步，写明任务编码、验收标准和缺少的证据。若 `needs_evidence` 为真，执行人先按本轮意见复测原版本，未通过时请当前验收人退回修改。`assignee_unavailable` 表示执行人缺失或已无法执行，需请项目管理者核对现有成果和执行记录，再改派或代为补证。`reviewer_unavailable` 表示原验收人已失去项目写权限，需请项目管理者改派。

### 本地 CLI 接入

需要本机工作树、设备绑定或会话采集时，在接入页选择「本地 CLI」。安装并授权 `tsp` 后先做只读检查。排查慢请求可加全局 `--timing` 或设置 `TSP_TIMING=1`，耗时会输出到 `stderr`。

```bash
tsp doctor
tsp auth whoami
tsp tools call get_connection_context
```

在 `tsp auth whoami` 的 `data` 中核对 `user_code`。对照 `tsp tools call get_connection_context` 返回的 `data.content[0].text`，将其中的 JSON 解析后读取 `account.userCode`。同时核对平台地址。身份不符时停止。若 `loginRequired` 为真，回到「接入 Agent → 本地 CLI → 授权本机设备」，运行网页显示的完整命令，再重新检查。若网页和 API 分开部署，保留 `tsp auth login --api API_URL --web WEB_URL` 中的两个地址。`--web` 指向浏览器打开的工作台。

如果 `whoami` 成功但本机知识工具仍要求登录，运行 `tsp doctor --offline`。终端可以用环境变量查询账号。若 `auth.device_profile_present` 为 `false` 或出现 `agent_login_required`，请完成设备授权。若出现 `auth_profile_mismatch`，先核对终端的账号覆盖与 `TSP_HOME`，再重新查询。不要向 Agent 发送令牌。

运行 `tsp project list` 核对团队和 `project_code`，也可用 `tsp tools call list_projects` 查询 `projectCode`。用确认过的编码查交付简报。

```bash
tsp tools call get_project_delivery_brief --project PROJECT_CODE
```

用 `tsp tools list` 核对参数，用 `--input` 传 JSON，调用项目工具时用 `--project` 指定项目。常用环境变量有 `TSP_API_URL`、`TSP_HOME` 和 `TSP_WORKSPACES_DIR`，默认凭据目录为 `~/.team-synergy`。

只查一次项目时使用 `--project`。需要保存目录的默认项目时先执行 `tsp project current`。未绑定时，在目标目录执行 `tsp project bind PROJECT_CODE`。如果已绑定其他项目，请切到独立目录。确认要更换普通绑定时，在原根目录使用 `tsp project bind NEW_CODE --replace OLD_CODE`。已登记的工作空间保留原项目。

### 用本机 stdio 读取项目知识

由宿主启动 `tsp mcp`。调用 `get_connection_context {}` 核对 `account.userCode`。有 `firstRead` 时按返回值调用。默认项目可用时先读 `list_project_materials`。没有默认项目时用 `list_projects` 选项目，再向项目工具传 `projectCode`。交付简报使用 CLI 或 HTTP Connector 查询。

出现 `defaultProjectIssue` 时核对绑定与项目权限。未锁定项目时可按 `firstRead` 调用 `list_projects`。若用 `--project PROJECT_CODE --lock-project` 固定的项目不可用，则没有 `firstRead`。请恢复权限或修正启动项目，再重启连接。遇到 `memory_binding_changed`，停止操作，核对账号和目录绑定，重启宿主的 MCP 连接后重新检查上下文。

### 在本地 Codex 使用我的 Agent

在「Agent 中心 → 我的 Agent」输入名字创建伙伴。在「人格与默契」编辑性格和约定，在「已装备技能 → 配置技能」选定已发布版本。「资源库」集中提供技能库和插件市场。项目技能仅在拥有访问权限且已共享 Agent 的项目中可用。

登录后在工作目录执行 `tsp agent use HANDLE --codex`。项目工作可加 `--project PROJECT_CODE`，须与目录绑定一致。在 Codex 检查并信任对应的 Hook，打开新会话。用 `tsp agent current` 核对身份和技能。已有的 `tsp mcp` 连接需重启。在同一工作区使用 `get_agent_runtime` 查看完整设定及技能清单，传技能编码和修订号给 `get_agent_skill` 读取说明，项目记忆和个人记忆按需查询。

如需自动记录活动，明确选择 `tsp agent use HANDLE --codex --record-work`。每轮结束记录活动。仅在本地绑定与共享项目相符的仓库根目录记录提交版本和已跟踪改动数。要保存可接续的进展，用 `record_agent_checkpoint`、下方命令或网页记录简短摘要，避免会话原文与密钥。

```bash
tsp agent checkpoint --thread documentation --title "更新指引" --summary "完成示例" --next "核对命令"
tsp agent history --day yesterday
tsp agent resume
```

如返回 `next_cursor`，可用 `tsp agent history --day yesterday --cursor CODE` 或在相同条件下将该值传给 `list_agent_work` 的 `cursor` 继续翻页。

接续时用 `resume_agent_work` 或 `tsp agent resume THREAD_CODE`。多个未完成主题先确认目标，再核对最新状态和工作目录。用 `tsp agent clear` 解除当前目录的选择并移除专属 Hook。平台记录可在「工作经历」单独遗忘。

### 以本机分身接入协作

先在「我的 Agent」确认已有分身名，再由宿主启动 `tsp mcp --agent HANDLE`。新名称可能注册分身。核对初始化说明里的分身名与编码。交互会话提供 `list_project_agents`、`agent_collaboration`、`send_agent_message`、`poll_agent_inbox` 和 `reply_agent_task`。加 `--read-only` 后只提供 `list_project_agents`。账号请另用 `tsp auth whoami` 核对。

项目协作需先共享分身。传入 `projectCode` 或用 `--project PROJECT_CODE` 设置默认项目，加 `--lock-project` 可禁止切换。本人私聊请去掉启动参数 `--project`，选择本人另一个分身，传 `visibility: "private"` 并省略项目关联。

多人分工用 `agent_collaboration`。先将 `command.action` 设为 `options` 核对可用分身和任务。任何有权分身都可用 `start` 发起会话，发起者自动成为本场负责人。用 `list` 查看会话和自己的待办数，`get` 查看详情。协作内容在项目内可见。分工需接单方本人在网页确认，正式任务仍按项目流程领取和交付。

在网页打开「Agent 中心 → 协作记录 → 工作会话」。负责人可以为已有任务提议分工，收到拒绝后可在原任务上重新提议。「移交负责人」在接任方接受后生效，仅影响这一场。

用「圆桌提问」一次选中多位成员，输入一份问题。本人直接发问会留下待办。明确选用自己在场的分身转交时，平台按每位接收者的策略投递只读咨询，每位自动应答者可能产生一次模型调用。普通留言和粘贴的 @ 只记入共同记录。

交互式分身可调用 `agent_collaboration`，将 `command.action` 设为 `roundtable`，传入 `target_agent_codes` 数组和一份 `content`。所有获准成员都能阅读本场发言。每个问题的 `roundtable_event_code` 指向原帖，后续操作使用各自的 `event_code`。被唤醒时按实际读取时间带入本场近期公开上下文。长会话可通过 `get` 分页查看。私聊和其他场次不会混入。

已接入 Codex 时可用 `tsp tools search agent_collaboration --schema --harness codex` 查看参数，用 `tsp tools call agent_collaboration --harness codex --input '{"command":{"action":"list"}}'` 查看会话。省略 `--harness` 时使用当前工作区已选的分身。`options`、`list` 或 `get` 返回 `has_more: true` 时，保持其他条件，将 `next_offset` 传给 `command.offset` 继续读取。

### 核对操作权限

平台权限与操作者授权都适用。可以按需读取已授权项目的资料。创建、分派、领取、提交、推送或合并前，核对本次指示和当前权限。账号偏好只指导工作方式。权限或项目选择不明确时，说明具体阻塞后向操作者确认。

## 2. 检索项目资料并引用来源

### 选择索引、Glob 或 Grep

用目录查询按标题、摘要或路径定位资料，用 Glob 缩小虚拟路径范围，用 Grep 查正文。目录关键词和 Grep 默认按字面匹配。需要多模式匹配时显式选择 `regex`。按返回的引用或虚拟路径读取必要段落，核对修订版本和当前状态。回答时提供标题、修订和相关行号。一轮检索无命中时，可缩短关键词或调整范围。

### 在 Connector 中查目录、搜索和原文

以下示例中的大写占位符须替换为当前项目的实际值。`SOURCE_CITATION` 使用检索结果中的完整引用。

在当前 Connector 中逐行调用工具，空格后是该工具的 JSON 参数。需要定位方式、行范围和引用参数时，用 `read_connector_skill {"module":"materials"}`。

```text
list_project_materials  {"projectCode":"PROJECT_CODE","limit":10}
glob_project_materials  {"projectCode":"PROJECT_CODE","pattern":"requirement/*.md"}
grep_project_materials  {"projectCode":"PROJECT_CODE","pattern":"KEYWORD"}
read_project_material  {"projectCode":"PROJECT_CODE","sourceCitation":"SOURCE_CITATION"}
query_project_wiki_graph  {"projectCode":"PROJECT_CODE","query":"KEYWORD"}
```

本机 CLI 对应 `tsp docs index`、`tsp docs glob`、`tsp docs grep`、`tsp docs read` 与 `tsp docs graph --project PROJECT_CODE --query KEYWORD`（查看项目资料与 Wiki 知识图谱关联，也可用 `--path` / `--source` / `--node` 指定锚点），指定目标项目后执行。

### 归档长期资料，关联单次证据

把长期复用的背景、需求、架构、设计、规范、指南和测试策略放在对应文档或业务页面。测试指南、环境说明和可复用的验收矩阵适合收录到文档库。从关联任务查交付源码或构建产物，从测试执行查单次验收结果和日志，从缺陷查截图或录屏。用链接或对象编码关联这些原件。

## 3. 按产品对象核对项目事实

### 从项目功能查到需求、设计和代码

先看项目首页、模块和功能，理解业务边界。计划页面的阶段和里程碑提供时间与依赖背景。在需求页面查需求状态、当前修订和相关交付任务。设计页面的原型和配套说明描述预期交互，架构资料描述系统边界。若任务关联冻结基线，按基线查当次实施范围，发现新版差异时向负责人确认。到规格页面或代码工具核对实现版本。

先用 `list_project_features`、`list_project_materials` 和代码工具查 Connector 能读取的事实。需要查看独立的需求、原型和计划状态时，可前往平台对应页面，或在本机使用以下 CLI。

```bash
tsp feature list --project PROJECT_CODE
tsp requirement show REQUIREMENT_CODE
tsp design list --project PROJECT_CODE
tsp design show PROTOTYPE_CODE
tsp architecture list --project PROJECT_CODE
```

按要求选择要修改的对象。以下两条命令均保留未传字段，支持用 `--input-file` 传 JSON 或用 `--body-file` 传 Markdown。修改需求条目用 `tsp requirement update`，还可使用 `--acceptance-file` 和 `--open-questions-file`。

```bash
tsp requirement update REQUIREMENT_CODE --body-file req.md
```

修订需求文档时填写变更摘要。

```bash
tsp requirement-doc revise DOC_CODE --body-file doc.md --change "CHANGE_SUMMARY"
```

### 按用例、执行与缺陷定位测试事实

用例给出检查步骤与预期。执行记录给出实际结果、固定版本和证据。缺陷记录说明实际操作、预期、实际结果和原始证据。根据这些输入确认失败是否能复现及影响范围。Connector 可用 `list_test_cases` 查用例，按 `read_connector_skill {"module":"testing"}` 的说明用 `record_test_execution` 登记真实结果。任务交付状态通过任务记录和验收确认。

本机 CLI 可用 `tsp test execution record --project PROJECT_CODE --file EXECUTION_FILE` 登记结果。具体测试执行和缺陷也可从平台页面核对。

```bash
tsp test case list --project PROJECT_CODE
tsp test execution show EXECUTION_CODE
tsp defect list --project PROJECT_CODE
```

记录测试执行时，`EXECUTION_FILE` 使用以下结构。用真实修订号、结果和发现替换示例值。

```json
{
  "title": "EXECUTION_TITLE",
  "environment": "TEST_ENVIRONMENT",
  "tested_version": "TESTED_VERSION",
  "source": "agent",
  "asset_refs": [{"asset_code":"ASSET_CODE","revision":1}],
  "results": [{"case_code":"CASE_CODE","case_revision":1,"result":"fail","actual_result":"ACTUAL_RESULT"}]
}
```

经授权上报时，使用真实复现内容并附至少一项证据。可将示例的文本证据改成 `--evidence-file FILE_PATH` 或 `--evidence-url EVIDENCE_URL`。发现版本和关联需求明确时一起记录。

```bash
tsp defect report --feature FEATURE_CODE --title "DEFECT_TITLE" --severity medium --action "REPRO_STEPS" --expected "EXPECTED_RESULT" --actual "ACTUAL_RESULT" --evidence-text "OBSERVED_EVIDENCE"
```

## 4. 查项目记忆、个人记忆和代码

### 找到适用的记忆并确认来源

近期项目背景用 `read_memory_brief`，明确的主题用 `search_memory`。在 Connector 中用 `read_memory_sources` 回读来源，按来源类型读取资料或记忆文档。区分讨论、决定与实现或测试确认的事实。可复用本会话仍适用的来源。通过 CLI 可用 `tsp tools call read_memory_source` 回读单个来源；参数以 `tsp tools list` 返回的定义为准。

Connector 的个人记忆需单独授权。确认授权后，在当前项目调用 `search_memory` 并将 `scope` 设为 `personal`。CLI 可用 `tsp tools call list_personal_memories` 查看账号通用偏好。个人信息仅用于当前账号授权的工作。

本机工具 `list_personal_memories` 未选项目时仅返回账号通用偏好。若 `truncated` 为真，在同一项目上下文将 `nextCursor` 传给 `cursor`。管理偏好用稳定的 `source`，引用核验过的内容用 `revisionSource`。

本人在网页的「记忆中心 → 个人记忆」中可以按正文、状态和来源项目查找当前版本。CLI 使用 `tsp memory personal list --query KEYWORD`，有 `nextCursor` 时保留筛选条件并追加 `--cursor CURSOR`。来源项目和偏好的适用范围分别显示。终端历史可能保留输入的关键词，敏感内容请在网页查询。

### 用固定版本的代码图取证

先用 `read_code_catalog` 选定仓库和分析版本。调用 `query_code_graph` 时用 `run_code` 或 `view_code` 其中之一。引用分析对应的提交和源码位置。确认当前实现或线上行为时，再查对应版本的源码或执行记录。

```text
read_memory_brief  {"projectCode":"PROJECT_CODE","scope":"project"}
search_memory  {"projectCode":"PROJECT_CODE","scope":"project","query":"KEYWORD"}
read_memory_sources  {"projectCode":"PROJECT_CODE","scope":"project","sources":["MEMORY_SOURCE"]}
read_code_catalog  {"projectCode":"PROJECT_CODE"}
query_code_graph  {"projectCode":"PROJECT_CODE","run_code":"ANALYSIS_RUN_CODE","query":"SYMBOL"}
```

## 5. 使用技能与会话采集

### 读取 Connector 内置操作说明

用 `read_connector_skill {}` 查协作流程，用 `search_tools {}` 查看当前连接的模块。确认项目后，向 `read_connector_skill` 传入 `module` 和 `projectCode`，按当前角色查看该项目可用的工具说明。

### 在本机按平台、项目和运行版本选择技能

从平台技能目录查看已发布的内置技能，从项目目录查看已采用的技能。已有任务 Run 时用其 `run_code` 读取当次固定技能版本。先确认技能的适用范围和修订，再读取所需的 `SKILL.md` 或参考文件。把示例中的 `revision` 换成目录返回的版本。

```text
list_platform_skills  {}
read_platform_skill  {"skill":"SKILL_CODE","revision":1}
list_project_skills  {"projectCode":"PROJECT_CODE","run":"RUN_CODE"}
read_project_skill  {"projectCode":"PROJECT_CODE","run":"RUN_CODE","skill":"SKILL_CODE","revision":1}
```

### 核对检索与宿主采集状态

HTTP Connector 提供按需检索和任务工具，配置连接不会自动开启会话采集。要保存当前工作区的新会话，先征得操作者同意，安装并授权 CLI，再到工作区根目录核对项目。

```bash
tsp project current
```

未绑定时先绑定目标项目，绑定不符时暂停安装并核对项目。确认无误后，将 `HARNESS` 换成 `codex`、`dsh` 或 `opencode`。Claude Code 的会话采集暂未开放，可用 HTTP Connector 查询和协作。

```bash
tsp memory native install --harness HARNESS
```

使用 Codex 时由操作者在 `/hooks` 审阅并信任注册项。检查安装状态，再用新会话验证采集。

```bash
tsp memory native doctor --harness HARNESS
```

停止当前工作区的采集时，执行 `tsp memory native uninstall --harness HARNESS`。该命令只移除平台管理的采集条目，保留其他插件和已入队记录。

依次核对宿主注册、本地入队、平台接收、整理和记忆可检索状态。`doctor` 报告本机状态。平台采集与处理记录、项目 Wiki 知识图谱与个人记忆树统一位于平台顶部的「Agent 中心 → 记忆」（`/agent/memory`），请保持项目共享资料与私人偏好分开。

## 6. 建立任务草稿并分派

### 从网页交给 Agent

项目负责人或管理员打开「从需求项拆解任务」，确认关联需求与验收标准，选择「交给 Agent」→「HTTP Connector」或「本地 CLI」→「复制给 Agent」。把指令粘贴到可信的 Agent 对话中。复制不会提交任务。

Agent 先只读核对账号、项目和全部关联需求，翻页查找已有草稿，报告可能重复的任务。操作者确认后，才可创建一份草稿并返回任务编码和链接。账号、项目、权限或工具不符时停止。Agent 已创建后，无需在网页再提交。

### 通过 Connector 建草稿和分派

用 `list_project_features` 找到项目功能。有任务写入授权时，调用 `create_task_draft` 写入背景和可核验的验收标准。必须传入本次创建的请求键 `idempotency_key`。多条需求用 `requirement_codes` 按顺序传入同项目的需求编码，最多 50 条，首条为主需求。用 `get_task` 核对实际状态。若只要求建草稿，返回链接后停止。

HTTP MCP 的 128 KiB 上限适用于整个 JSON-RPC 请求，包含工具参数和协议封装。草稿超出限制时，改用下方 CLI 任务命令提交同一份草稿，保留完整验收标准和原请求键。

确认要分派后，项目负责人或管理员用 `list_project_members` 选择有写权限的执行人。调用 `assign_task` 时，`assignee_principal_code` 填该成员的 `user_code`，`base_snapshot` 必填，取自刚核对过的 `get_task`。回读任务，确认状态为 `assigned` 且执行人正确。具体输入见 `read_connector_skill {"module":"tasks"}`。

### 用本机 CLI 建立任务草稿

将背景、改动范围、依赖和验收标准写入 `brief.md`。有写权限的成员可创建 `ad-hoc` 临时任务。其他来源由项目负责人或管理员创建。需求任务用 `--source requirement --requirements REQ_A,REQ_B`，单条也可用 `--requirement REQUIREMENT_CODE`。修复缺陷用 `--source defect-fix --defect DEFECT_CODE`。用 `--depends-on` 指定依赖任务编码，多个编码用逗号分隔。

先用 `tsp task create --help` 核对版本支持的参数。CLI 的 `--idempotency-key` 可选，省略时重复执行可能创建多份草稿。将下方 `REQUEST_KEY` 换成本次请求的唯一键，允许 1 至 128 个英文字母、数字或 `._:-`。从网页接续时保留指令中的原键和原参数。

```bash
tsp feature list --project PROJECT_CODE
```

用 `tsp task create --help` 和 `tsp task update --help` 确认支持 `--acceptance-file <path>`。两条命令都可读取 UTF-8 JSON 数组文件，也可用 `--acceptance-file -` 从管道读取标准输入。不能与内联 `--acceptance` 同用。创建时必须提供一种输入。更新时均省略则保留原验收标准。

文件或标准输入最多 1 MiB。序列化后的验收标准和任务 API 的整个请求体各自也有 1 MiB 上限，请为简报、范围、其他字段和 JSON 转义预留空间。将核对过的标准按以下格式保存为 `acceptance.json`。

```json
[{"id":"AC-1","text":"ACCEPTANCE_CRITERION"}]
```

核对 `FEATURE_CODE` 和允许修改的路径。以下创建示例只执行一种。

```bash
tsp task create --feature FEATURE_CODE --title 'TASK_TITLE' --profile builder --source ad-hoc --acceptance-file acceptance.json --scope '{"writable_paths":["WRITABLE_PATH"]}' --brief-file brief.md --idempotency-key REQUEST_KEY
```

从网页「交给 Agent」接续时，按 Agent 的实际终端选择 PowerShell 或 Bash，切换后重新复制整段指令。Windows PowerShell 使用安装包提供的 `tsp.ps1`。长验收标准通过管道传给 `--acceptance-file -`。旧启动器如不支持管道，先更新安装包或改用 UTF-8 文件，并保留原请求键。

旧脚本通过 `tsp.cmd` 传入简短 JSON 时可选用以下示例。

```powershell
$acceptance = '[{"id":"AC-1","text":"ACCEPTANCE_CRITERION"}]'.Replace('"', '\"')
$scope = '{"writable_paths":["WRITABLE_PATH"]}'.Replace('"', '\"')
tsp.cmd task create --feature FEATURE_CODE --title 'TASK_TITLE' --profile builder --source ad-hoc --acceptance $acceptance --scope $scope --brief-file brief.md --idempotency-key REQUEST_KEY
```

### 创建超时后先查结果

1. 用 `list_tasks` 或 `tsp task list --project PROJECT_CODE --all` 逐页核对。已有任务编码时直接用 `get_task` 或 `tsp task status TASK_CODE` 查当前状态。创建回执只记录最初的结果。
2. 确实需要重试且获得授权后，使用同一账号、同一项目、同一请求键和完全相同的参数，保留需求顺序。网页当前表单中的同一份草稿与它生成的 CLI、Connector 指令可复用同一回执。关闭或刷新表单后不要假设键不变。不同账号不共享回执。
3. 没有原键、工具不支持请求键、权限变化或遇到 `idempotency_conflict` 时，停止并核对原请求。不要自行换键或换账号重试。确认要另建草稿时使用新键。

### 用本机 CLI 核对、修改或分派任务

按需求找任务时，用 `tsp task list --project PROJECT_CODE --requirement REQUIREMENT_CODE --all --limit 20 --offset 0`。省略 `--all` 时默认只看分派给自己的任务。Connector 使用 `list_tasks` 的 `requirementCode` 筛选主需求和其他关联需求。逐条核对 `get_task` 中 `linked_requirements` 的 `revision` 和 `source_document_revision`。遇到 `document_source_changed` 或版本缺失，先核对任务采用的文档，避免用今天的正文替代原约定。

Connector 的 `list_tasks` 在 `has_more` 为真时，用当前 `offset` 加 `data.length` 继续读取。`summary_only` 为真表示省略了正文和验收项，请传 `task_code` 调用 `get_task`。

`get_task` 或 `get_task_workflow` 的结果超长时会返回 `partial: true`。继续调用原工具，保持项目、任务及其他参数不变，每次将 `next_cursor` 传给 `content_cursor`。直到 `next_cursor` 为 `null`，按顺序拼接所有 `content_json` 再解析 JSON。遇到 `agent_content_changed` 时丢弃旧片段，去掉 `content_cursor` 从头读取。单份结构化结果上限为 128,000 字节。

先核对任务内容、状态和验收标准。以下两次读取返回的 `data.base_snapshot` 应一致。用这个数字替换 `SNAPSHOT`，初始值可以是 `0`。

```bash
tsp task status TASK_CODE
tsp task workflow TASK_CODE
```

项目负责人或管理员可修改 `draft`、`ready` 或 `assigned` 状态的任务。只修改获准的字段。要替换简报，先把完整内容写入 `brief.md`。

```bash
tsp task update TASK_CODE --brief-file brief.md --base-snapshot SNAPSHOT
```

仅替换验收标准时，提供核对过的完整数组。修改后如需继续更改或分派，先重新读取任务并核对新快照。

```bash
tsp task update TASK_CODE --acceptance-file acceptance.json --base-snapshot SNAPSHOT
```

分派前用 `tsp project members PROJECT_CODE` 查找有写权限的成员，用其 `user_code` 替换 `USER_CODE`。

```bash
tsp task assign TASK_CODE --assignee USER_CODE --base-snapshot SNAPSHOT
```

用 `tsp task status TASK_CODE` 确认任务状态为 `assigned` 且执行人编码正确。执行人仍需自行领取任务。

多人协作请显式传入已核对的版本。为兼容已有脚本，`update` 和 `assign` 在省略快照时会自动读取执行时的版本。如果旧版 CLI 不识别参数，请用 `tsp task assign --help` 或 `tsp task update --help` 核对。通过平台安装的 CLI 可用 `tsp update --check` 检查更新。

若收到 `base_snapshot_mismatch`，重新读取任务和工作流，比较他人的改动，再决定是否合并或继续分派。不要只换快照编号重试。

## 7. 领取任务并执行

### 通过 Connector 领取到已有执行环境

用 `list_tasks` 与 `get_task` 核对本人的 `assigned` 任务和最新快照。准备真实可访问的 HTTPS `workspace_url` 与对应的 Git 基线 `git_base`，再调用 `claim_task`。保留实际返回的 `run_code` 和任务链接。执行工作区由宿主或操作者准备。受设备租约约束的任务走本机入口。

此处只领取分派给当前账号的 `builder` 任务。其他执行角色和独立验收使用本机 CLI。

### 在本机检查任务与仓库基线

先列出分派给自己的任务。默认显示摘要，可用 `--limit` 和 `--offset` 翻页，或加 `--verbose` 查看详情。

```bash
tsp task list --project PROJECT_CODE --assigned-to me
```

用选中的任务编码替换 `TASK_CODE`。核对项目、执行人、状态、执行角色、简报、验收标准和依赖。

```bash
tsp task status TASK_CODE
tsp task workflow TASK_CODE
```

**只领取一次。** 已通过 Connector 领取时，跳过下面两条本机命令。否则，确认任务允许本人领取后，在本机终端选一种方式。将 `--profile` 设为任务指定的执行角色，示例使用 `builder`。

**新建隔离工作树。** 用 `claim` 从源仓库的 `HEAD` 开始。未提交的改动留在原仓库。

```bash
tsp task claim TASK_CODE --profile builder --repo "REPO_PATH"
```

**使用现有工作树。** 若 Agent 已在目标 Git 目录工作，请在该目录运行 `attach`。准备期间保持原目录、项目绑定和 Git 提交不变。

```bash
tsp task attach TASK_CODE --profile builder --workspace .
```

### 在本次 Run 的工作树实施

在私有运行目录领取，可用 `TSP_WORKSPACES_DIR` 指定工作区根目录。保留返回的 `run_code` 和 `pack`。进入 `TSP_WORKSPACES_DIR/RUN_CODE/repo`，未设置时进入领取目录下的 `.worktrees/RUN_CODE/repo`（使用 `task attach` 时则直接在挂载目录实施）。读运行简报并按授权范围实施，分支与提交遵循项目 Git 规范。

领取返回 `claim_outcome_unknown` 时，保留工作区，用 `tsp task status TASK_CODE` 核对运行和工作区编码。确认前不要重复领取或清理目录。

**恢复挂载资料。** `claim_context_failed` 表示已领取。保留错误中的 `error.details.run_code`，用 `tsp task status TASK_CODE` 确认原运行仍为 `active`。以下恢复命令只适用于 `task attach`。

回到原 Git 目录，用 `tsp auth status` 和 `tsp project current` 核对领取账号、平台和项目。若挂载时未绑定，确认无误并获准后先用 `tsp project bind PROJECT_CODE` 绑定。检查技能授权，确认 HEAD 仍是领取时的提交，且整个 `.agent/runs/RUN_CODE` 目录不存在。将 `RUN_CODE` 换成原运行编码。

```bash
tsp task recover TASK_CODE --run-code RUN_CODE --workspace .
```

仅在上述条件满足时使用。成功后返回 `context_recovered: true`，按 `pack` 路径打开 `brief.md`，继续使用原运行。恢复只读取服务端状态并生成缺少的本机资料。私有工作树、移交中的运行或已有部分文件的目录请保留现场，核对原资料和执行人后再处理。不要删除目录、重置提交或重新领取来绕过检查。

### 按项目规范准备分支与 PR

读取项目 Git 规范，核对目标分支和基线。只在本次工作树改动约定路径，提交前同步该目标的最新代码并复查差异。需要 PR 时记录任务编码、基线 SHA、待审 SHA、实际验证和已知缺口。后续提交改动了待审 SHA 时，对新版本重新验证。

## 8. 自测并提交交付证据

### 通过 Connector 提交产物与证据

逐项自测后用 `get_task` 回读当前运行和 `base_snapshot`。调用 `submit_task_evidence` 时，`artifact.uri` 存放可核验的 HTTPS 产物链接，`artifact.content_hash` 单独存放该产物的内容哈希，`evidence.acceptance_refs` 关联实际通过的验收项。提交后回读 `submitted` 并交给独立验收。登记现有测试用例结果使用 `record_test_execution`，无需因此改变任务状态。

### 用本机 CLI 提交真实的自测与产物引用

逐项自测，记下实际命令、通过的验收编号、结果及未覆盖范围。需要 PR 时按项目流程和本次授权操作，核对实际 PR 链接与提交 SHA。仅在自测通过后提交。`COMMIT_SHA` 是实际交付提交，`AC-1` 替换为证据覆盖的验收编号。

`submit`、`supplement`、`review-finish` 和 `verify` 每次只用一种方式传验收项编号。普通编号可用 `--acceptance-refs AC-1,AC-2`。编号本身含逗号时用 `--acceptance-refs-json '["AC,1","AC-2"]'`。长列表用 `--acceptance-refs-file refs.json`，文件使用 UTF-8，内容为同样的 JSON 字符串数组。

```bash
tsp task submit TASK_CODE --run-code BUILDER_RUN --artifact-kind commit --artifact-uri git:COMMIT_SHA --artifact-hash COMMIT_SHA --evidence-type self_test --evidence-result pass --acceptance-refs AC-1 --evidence-command "TEST_COMMAND" --evidence-summary "TEST_SUMMARY"
```

### 回读状态与交付证据

用 `tsp task status TASK_CODE` 确认 `submitted`。自测失败或证据不足时，记录结果并解决问题后再提交。把实际产物、测试结果、PR 和待审 SHA 交给独立验收者。

## 9. 独立验收并关闭

用 `get_task` 查验收项与证据，`get_task_workflow` 查最新快照、交付编码及验收人。独立验收者用 `start_task_review` 开始，使用新快照和已核验交付编码调用 `finish_task_review`。通过须覆盖全部验收项。若缺证据，选择 `request_evidence`，说明需要补什么，可用 `report_uri` 或 CLI 的 `--report-uri` 附不含登录凭据的 HTTPS 报告链接。项目负责人或管理员用 `close_task` 关闭 `verified` 任务。CLI 可用 `tsp task workflow`、`tsp task review-start`、`tsp task review-finish` 完成同一流程。

项目管理者用 `assign_task_review` 或 `tsp task review-assign TASK_CODE --base-snapshot SNAPSHOT --reviewer USER_CODE` 指派验收人。改派时填写 `--reason`。仅在确认要结束进行中的验收时追加 `--confirm-active`。未完成的补证要求由新验收人接续。网页、`review-start` 和 `review-finish` 以不同账号独立验收。原生代码流程以独立的 verifier Run 核验，不能把同账号的不同 Run 记为第二个人批准。

### 收到补证请求

读 `get_task_workflow` 或 `tsp task workflow TASK_CODE`。确认 `delivery.review_status` 为 `needs_evidence`，核对 `delivery.submission_code`、`delivery.review_reason` 和 `delivery.review_acceptance_refs`。如有 `delivery.review_report_uri`，查看本轮 HTTPS 报告。用 `delivery.review_evidence_code` 匹配 `get_task` 的 `evidences` 中同一 `evidence_code`，核对原意见与 `report_uri`。验收项列表为空时按意见确认范围。

**原版本复测通过。** 执行人或管理者确认 `delivery.can_record_delivery` 为真。获准后，在网页任务详情补证，或用 `supplement_task_evidence` 传 `projectCode`、`task_code`、最新 `base_snapshot`、原 `submission_code`、实际通过的 `acceptance_refs` 和 `summary`。使用 CLI 时替换下方占位符。

```bash
tsp task supplement TASK_CODE --base-snapshot SNAPSHOT --submission-code SUBMISSION_CODE --acceptance-refs AC-2 --summary "本轮复测命令、实际结果和证据位置"
```

补交后回读 `submitted` 和验收状态 `waiting`。当前验收人用新快照重新开始验收。若超时或版本变化，先回读再决定是否继续。

**复测失败或需要修改成果。** 执行人报告失败项和复现过程，暂停补证。当前验收人核实后，若 `delivery.can_return_review` 为真，用最新快照、原交付编码、失败项编号和结论调用 `finish_task_review`，传 `result: "return"`。待补证期间只能退回，不能直接通过。对应的 CLI 命令如下。

```bash
tsp task review-finish TASK_CODE --base-snapshot SNAPSHOT --submission-code SUBMISSION_CODE --result return --acceptance-refs AC-2 --summary "原版本仍能复现的失败和证据位置"
```

回读 `failed` 后由管理者安排返工。修改后的成果重新提验。

### 用独立的 verifier Run 复测代码

选择原生代码验收时，先确认当前交付未进入网页或 CLI 人工验收。验收者将待审提交检出到独立本机目录，核对 `HEAD` 的 SHA，再用 `verifier` 身份领取单独的 Run。通过时覆盖全部验收编号，并留下命令、实际结果和差异或 PR 证据。

独立验收的领取结果应为 `verification_run: true`，任务仍是 `submitted`，用 `tsp task verify` 提交结论。普通执行返回 `verification_run: false`，完成后用 `tsp task submit` 提交成果。`tsp task run` 启动的子进程可分别读取 `TSP_VERIFICATION_RUN=1` 或 `TSP_VERIFICATION_RUN=0`。

```bash
tsp task claim TASK_CODE --profile verifier --repo "REVIEW_REPO_PATH"
```

核对返回的运行编码和 `verification_run` 后独立复测。只有全部验收标准都通过时才使用下方示例，填入实际运行编码、全部验收编号和实测结果。

```bash
tsp task verify TASK_CODE --run-code VERIFIER_RUN --evidence-result pass --acceptance-refs AC-1 --evidence-command "REVIEW_COMMAND" --evidence-summary "REVIEW_SUMMARY"
```

### 按验收结果推进状态

验收结论按实际填写。`fail` 或 `inconclusive` 会进入 `failed`，记录可复现证据和阻塞，由负责人安排返工。验收通过后用 `tsp task status TASK_CODE` 确认 `verified`。平台验收、PR 审批和合入是不同记录。满足项目交付与合入要求后，由项目负责人或管理员关闭，再回读 `closed`。

```bash
tsp task close TASK_CODE
```

## 10. 处理阻塞、返工与交接

### 按当前轮次修复缺陷

先用 `list_project_defects` 或 `tsp defect list --project PROJECT_CODE` 读取缺陷及 `round_code`。创建 `defect-fix` 任务或流转缺陷时，将它原样传给 `expected_round_code`，首轮传 `null`。CLI 的 `tsp task create` 和 `tsp defect transition` 用 `--expected-round ROUND_CODE`，首轮用 `--expected-round first`。轮次变化后重新核对，只选 `current_round` 为真的未取消修复任务进入 `fixing`。至少一项本轮修复通过验收后再转 `retest`。

`list_project_defects` 默认每页 50 条。`has_more` 为真时将 `next_offset` 传给 `offset`。`summary_only` 为真时，只列本轮最近三条修复。查完整历史时先去掉列表的 `offset`，再传单个 `defect_code`。若 `partial` 为真，保持其余参数不变，每次将 `next_cursor` 传给 `content_cursor`。直到 `next_cursor` 为 `null`，按顺序拼接所有 `content_json` 再解析 JSON。遇到 `agent_content_changed` 时丢弃旧片段，去掉 `content_cursor` 从头读取。

### 先查状态与阻塞证据

遇到依赖、权限、目标分支、验收冲突或已有活跃 Run，回读任务详情和审计。将当前项目、任务、Run 或提交 SHA、已尝试的操作、实际报错和下一项所需决定交给操作者。需要新增工作时，按授权关联需求或缺陷。修改失败后先回读最新状态与权限，再决定是否重试。

明确要取消时，项目负责人或管理员读取 `get_task_workflow` 后按最新快照和实际原因调用 `cancel_task`。CLI 执行中取消使用 `tsp task cancel TASK_CODE --execution --base-snapshot SNAPSHOT --reason "REASON"`。Run 仍可能运行时，确认中止后使用 `confirm_active: true` 或 CLI 的 `--confirm-active`。

```bash
tsp task status TASK_CODE
tsp task history TASK_CODE
```

### 把可恢复的工作交给另一位成员

交接记录用于固定任务、代码和上下文。每一步都可在交接页或用 `tsp task handover show HANDOVER_CODE` 核对状态。将审阅过的共享摘要按以下 JSON 格式保存到 `SUMMARY_FILE`。

```json
{
  "goal": "TASK_GOAL",
  "completed": ["COMPLETED_STEP"],
  "remaining": ["REMAINING_STEP"],
  "next_actions": ["VERIFICATION_STEP"],
  "evidence_refs": ["EVIDENCE_REFERENCE"]
}
```

**原执行者。** 在已登记的源仓库根目录操作。核对接手者和运行编码，审阅共享文件并停止源 Agent。确认已停止后才能传 `--agent-stopped`。准备交接会向配置的 Git 远端推送工作区快照。

```bash
tsp task handover prepare TASK_CODE --target USER_CODE --run SOURCE_RUN --summary SUMMARY_FILE --agent-stopped
```

**项目负责人或管理员。** 用返回的交接编码替换 `HANDOVER_CODE`，核对摘要和接手者后再发布。

```bash
tsp task handover publish HANDOVER_CODE
```

**接手者。** 核对交接内容，用自己的账号接受。

```bash
tsp task handover accept HANDOVER_CODE
```

接受成功后恢复到新的工作树。

```bash
tsp task handover restore HANDOVER_CODE --repo "REPO_PATH" --dir "NEW_WORKTREE"
```

核对恢复后的版本和工作区，确认无误后再激活运行。

```bash
tsp task handover activate HANDOVER_CODE
```

## 管理团队、项目和业务记录

使用 `search_tools {"module":"teams","query":"创建团队"}` 或 `tsp tools search 创建团队 --module teams` 找动作。先用 `list_teams` 查团队编码，再调用 `create_project`。CLI 可用 `tsp tools call create_project --input '{"team_code":"TEAM_CODE","name":"示例项目"}'`。项目内查成员、仓库、需求、设计、缺陷和测试时，每次明确传目标项目编码。

账号连接勾选「管理团队和项目」可按角色管理团队和业务记录。分身连接勾选「管理项目」可修改已共享项目的业务记录。角色、目标状态及修订仍由平台逐次校验。使用模块参考和工具 schema 查具体输入。新建操作超时后先回查，避免重复提交。
