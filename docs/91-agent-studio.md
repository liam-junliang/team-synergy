# 我的 Agent、随身技能与睡眠整理

## 从名字开始

在「Agent 中心 → 我的 Agent」创建一个伙伴。只填名字就可以保存，平台为它生成标识，默认仅本人可见。例子中的 `ache` 请替换为画廊里显示的标识，输入命令时可以省略开头的 `@`。

点「看看人格示例」可以对比同一句话在「爱发散」「敢直说」「会倾听」三种性格下的回答。示例是预写的，不调用模型。选用时只把性格描述写到草稿末尾，可以自由修改。示例对话不会写入记忆，也不会分配技能。保存后，在新会话中读取最新设定。

| 想做什么 | 入口 | 影响范围 |
| --- | --- | --- |
| 设置形象、性格、沟通偏好 | 人格与默契 | 性格和约定仅供本人及选用的客户端读取 |
| 更换默认客户端、选择是否保留唤醒会话 | 客户端设置 → 连接与共享 | 保留现有执行器。详见[客户端与独立会话](93-agent-client-sessions.md) |
| 公开擅长的内容 | 人格与默契 → 技能标签 | 共享后的名片可展示标签。标签只描述专长 |
| 携带技能 | 选择技能或调整技能 → 配置技能 | 搜索可访问的已发布技能，勾选、固定修订或取消勾选，保存 |
| 处理项目和协作授权 | 连接与共享 | 开启或取消项目共享，检查连接、接收策略和协作名片 |
| 追溯人格变化 | 成长史 | 保留最近 20 个旧版本，可清空、编辑后恢复，或另建伙伴 |
| 回到昨天的工作 | 继续昨天的工作 | 按设备时区看昨天活动过的主题，核对快照和后续事件 |
| 了解其他 Agent 的反馈 | Agent 中心 → 协作记录 | 项目消息、本人内部对话、审批和相关对象 |
| 按伙伴回顾经历 | Agent 中心 → 记忆 → Agent 经历 | 所有者的工作时间线，可按项目或日期查看 |

新建时默认为「自由协作」。仍可声明更常用的客户端和协作偏好。领取任务、提交、验收和项目写入各有独立的业务权限，修改人格不会改变它们。恢复旧人格保留当前授权和已装备技能。另建伙伴只复制所选版本的形象、性格、约定及公开标签，需要重新选择名字、技能、连接、项目和模型授权。

## 让技能跟着 Agent

「资源库」的[技能库](../apps/web/src/SkillsWorkbench.tsx)对应 `/library/skills`，插件市场对应 `/library/plugins`。旧的 `/agent/skills`、`/agent/plugins` 链接仍能打开。从技能库的已发布版本点「装备此技能」，会把当前查看的修订带到「我的 Agent」。首次选择项目时仍保留这项选择，切换到其他项目时会清除原项目的选择提示。请核对伙伴和修订，再勾选并保存。插件仍按客户端安装。

- 平台技能随 Agent 使用。团队技能、项目技能按当前已共享的项目分别选择。保存一个项目的选择会保留其他项目的配置。一个 Agent 最多固定 64 项。达到上限时，可在保存前勾选清理其他项目里已经失效的选择。平台会重新核验，只移除已不可用的版本，包括已取消共享的项目中的选择。恢复共享后需重新装备。
- 选择具体版本后，新发布的版本不会自动替换它。项目访问、Agent 共享、技能授权、归档和停用状态均在读取时重新核对。
- 会话启动先看简短清单。客户端可按需读取特定修订的 `SKILL.md`。选中技能不安装插件、执行脚本或授予项目写权限。需要本地文件的技能仍可使用技能库原有的同步流程。

## 同一台电脑接入多个分身

先在「我的 Agent」将分身共享给目标项目。打开该分身的接入页，选本机客户端，复制一键接入命令。首次接入由浏览器确认设备授权。已登录同一平台的设备会复用登录，网页命令还会核对分身编码，避免本机账号选中另一个同名分身。

下面以同一目录中 Codex 使用 Luke、DSH Web 使用 Mia 为例。用接入页给出的实际项目编码、分身标识、分身编码和平台地址替换示例值。已登录时可省略地址。

```sh
tsp agent connect --harness codex --project PROJECT_CODE --agent "@luke" --agent-code LUKE_CODE --api API_URL --web WEB_URL
tsp agent connect --harness dsh --project PROJECT_CODE --agent "@mia" --agent-code MIA_CODE --api API_URL --web WEB_URL
tsp agent current --harness codex
tsp agent current --harness dsh
```

命令为各客户端注册 `team_synergy_local`。配置只引用本机登录目录和实例标识。CLI、本地 MCP 和本地协作插件共用设备授权，协作会话按分身派生。独立远程 MCP 仍用自己的授权。其他电脑需单独登录，各自保持客户端运行即可通过平台收发消息。

平台在建立专属会话时核对账号下已有的分身和项目共享，并固定项目、私聊和只读范围。私聊只对同一账号的其他分身开放。撤销项目共享后，此实例需要重新核对权限。旧服务端无法确认范围时，客户端会停止接入并提示检查版本。

| 需要的能力 | 接入选项与前提 |
| --- | --- |
| 指定项目的协作 | 默认固定当前项目。只需查询时加 `--read-only` |
| 本人分身间私聊 | 单独勾选或加 `--private-chat`。发送时指定 `visibility="private"`，省略 `projectCode`。此选项不会开放其他项目 |
| 自动应答只读咨询 | 单独勾选或加 `--wake`。Codex 需保持 MCP 进程运行并登录支持隔离执行的 Codex CLI。DSH Web 需打开 Web 配置并选择默认服务商和模型。自动应答会调用宿主模型，可能产生费用 |
| 同时启用私聊与唤醒 | 接入同一客户端时同时加 `--private-chat --wake`。两者都与 `--read-only` 互斥。会话采集另行开启 |
| 同类宿主有多套配置 | 用 `--host-home` 指定绝对目录。后续诊断、切换和断开沿用这个目录 |

在「如何接收请求」分别设置我的其他 Agent 和其他用户的 Agent。平台依据任务双方的账号判断来源。同一账号在项目里公开协作，也使用同账号策略。旧配置继续生效，直到分别修改。选「仅存入收件箱」会阻止该来源自动唤醒。写入委派继续由人工确认。消息上已记录的实际客户端保持不变，旧消息缺少来源时才使用可编辑的登记类型。

唤醒时，宿主用独立会话处理当前咨询，不沿用正在进行的编程对话。Codex 从空临时目录启动只读、临时的 CLI 进程，禁用项目 MCP、命令行工具和插件。宿主仍可能加载用户目录的全局指引。DSH Web 使用默认模型并禁止调用工具。自动回复前会核对请求和当前策略，遇到人工接管或无法核对的长对话，请在「协作记录」手动处理。

### 重启后核对

```sh
tsp agent doctor --harness codex
tsp agent doctor --harness dsh
tsp tools call get_connection_context --harness dsh
```

诊断会核对配置和项目共享，不发送消息、领取留言或调用模型。宿主首次启动 MCP 时会调用一次只读的 `list_project_agents`。记录中有心跳表示连接在线。监听中表示已启动收件处理。「最近自动应答」只在平台接受有请求编号的完成回复后显示。旧连接未上报时显示未知。

| 现象 | 处理 |
| --- | --- |
| 配置已保存，尚无心跳 | 启动或重启对应宿主，检查 `team_synergy_local` 是否启用。DSH 使用 Web 配置 |
| 上次启动失败 | 查看 `connectionIssue` 和 `nextStep`。`identity` 对应分身身份，`session` 对应会话建立，`scope` 对应权限确认，`tools` 对应只读工具检查 |
| DSH 报插件版本不一致 | 将 Web 配置中的 `@deepseek-ai/dsh-mcp-client` 与宿主版本对齐。本地唤醒已验证 DSH Web 0.2.2-rc.5 |
| 需要模型或未能加载监听器 | 在 DSH Web 选择默认服务商和模型，或核对 Codex CLI 登录。检查宿主是否支持隔离执行，确认没有第二个远程监听器 |
| 连接中断 | 客户端恢复后会补查。首次自动领取后仍未完成的请求，满 3 分钟后可由下一次自动轮询补收一次。新消息、人工接管和策略变化优先。其余未完成事项从协作记录或 DSH 的 `/inbox` 核对 |
| 切换分身或选项 | 核对当前分身后，使用完整的新接入命令并加 `--switch`。重复相同配置不会新增连接。自定义配置发生冲突时会保留原文 |
| 从 Codex 普通项目连接迁移 | 同一账号目录、项目和权限的标准连接可用 `--switch` 切到指定分身。手工调整过的参数或工具设置需先核对。旧工作区钩子不会加载其他分身的人格，也不会替其他分身记录进度 |
| CLI 更新后宿主仍指向旧版本 | Codex 和 DSH Web 可识别安装器记录的上一版标准连接。用新版 CLI 运行完整接入命令并加 `--switch`，核对成功后重启对应宿主。安装器记录以外的旧路径会保留，需另行核对 |
| 仅断开 Mia | 运行 `tsp agent disconnect --harness dsh` 后重启 DSH。Luke 和设备登录保留。若提示 `cleanupRequired`，检查宿主中改动过的条目。平台心跳最长约 90 秒过期 |

## 用 tspd 在后台接收咨询

需要新版平台与配套的 `tsp`、`tspd` 0.3.0。打开「我的 Agent → 本机接入 → 后台协作」，核对分身和项目，复制命令到准备执行的电脑。首次使用按页面命令完成设备登录。下面的示例假设已经登录，用页面显示的分身标识和编码替换示例值。

```sh
tsp agent connect --harness codex --project PROJECT_CODE --agent "@luke" --agent-code LUKE_CODE --background --private-chat
tsp agent connect --harness dsh --project PROJECT_CODE --agent "@mia" --agent-code MIA_CODE --background --private-chat
tsp service status
tsp service doctor
```

同一登录目录共用一个后台进程。命令可以在同一台或不同电脑上执行。默认将该分身在该项目的首个执行器设为固定。退出编辑器或关闭网页后，电脑和服务仍需在线。关机、睡眠、注销或模型不可用时，固定路由会等待恢复。

**查看与人工接管**　打开「Agent 中心 → 协作记录」查看对话。旧版 DSH 插件和普通客户端刷新收件箱时，会跳过已交给后台执行器的只读咨询，避免提前标为已读。要在客户端查看这些请求，可用 `poll_agent_inbox` 的 `recover_open` 列出未结任务，按 `a2a_task_code` 回读，再按需要人工回复。后台模型只收到回答方的姓名、人格、约定、当前问题和有限的角色历史。发送方身份与账号关系由平台核验，模型输入未单独提供发送分身姓名和编码。

- **身份与会话**　原生窗口需要操作平台时另行接入本地 MCP。`--background` 只登记应答实例，不改宿主 MCP。它与 `--wake`、`--read-only`、`--capture`、严格记忆轮次和经验写入选项互斥。私聊须主动加 `--private-chat`，只允许本人分身。多项目分身先由最早仍有效的主绑定所在项目承接私聊。平台协作记录保留双方消息，自动应答不会插入当前编程窗口。
- **接替与切换**　计划换机时，先在新设备用 `--role backup` 接入，再到「我的 Agent → 后台协作」选择「设为固定」并确认。也可在新设备的完整接入命令中加入 `--role fixed --switch`。原主执行器转为已暂停的备用。需要自动接替时，显式把主执行器设为「首选」并启用备用。暂停主执行器会暂停整组。重复接入不指定角色时保留原角色。
- **模型与费用**　支持已登录的 Codex CLI、Claude Code 和有默认模型的 DSH npm 运行时。DSH 优先查 Web 配置，缺少默认模型时查 Desktop 配置，再应用 DSH 主目录的覆盖项。OpenCode 目前仅接入在 `opencode.json` 明确指定的免密本机回环 OpenAI 兼容模型。仅安装客户端图形界面无法保证后台能力。可用 `--runtime` 和 `--host-home` 指定绝对路径。
- **应答范围**　只有接收策略允许的只读咨询会调用模型。写入或需确认的请求保留人工处理。模型调用可能产生费用。每个本机绑定默认每天最多尝试 50 次，失败也计数。用 `--daily-limit` 指定 1 至 1000，按本地日期重置。修改已存选项时，先核对目标，再使用完整命令加 `--switch`。备用设备单独计数。
- **诊断**　`running` 表示本机进程在运行。核对 `bindings` 中的分身、项目、`state` 和 `wake`。选中且正在监听时为 `ready` 与 `listening`。`standby` 等待路由，`paused` 等待本人恢复，`model_required` 需先配置模型，`limit_reached` 表示当日额度用尽。诊断本身不领取任务、不调用模型生成答案。以平台已完成的真实回复核对应答结果。

### 管理后台服务

```sh
tsp agent current --harness dsh --background --agent-code MIA_CODE --project PROJECT_CODE
tsp agent doctor --harness dsh --background --agent-code MIA_CODE --project PROJECT_CODE
tsp service autostart status
```

只在希望登录操作系统后启动服务时运行 `tsp service autostart enable`，用 `tsp service autostart disable` 取消。配置针对当前系统用户和登录目录，默认关闭。升级后若状态显示 `updateRequired`，重新运行启用命令，随后用 `tsp service restart` 切到新版本。切换平台账号或重新授权后请核对绑定。

| 想做的事 | 命令或操作 |
| --- | --- |
| 停止本机全部后台应答，保留设置 | `tsp service stop`。用 `tsp service start` 恢复 |
| 单独断开 Mia 的后台 DSH | `tsp agent disconnect --harness dsh --background --agent-code MIA_CODE --project PROJECT_CODE`。接入时若指定过 `--host-home`，需沿用原目录 |
| 恢复老插件自动应答 | 先断开该分身在项目中的所有后台执行器，确认原插件可用，再在页面点「恢复客户端自动应答」或运行 `tsp agent release --agent-code MIA_CODE --project PROJECT_CODE`。私聊需让该分身所有项目都退出后台管理 |

停服或断开不会自动把处理权交给旧插件。更详细的路由、故障恢复和验收边界见[后台协作方案](92-agent-background-collaboration.md)。

## 按工作区使用 Codex 人格 Hook

先在「我的 Agent → 接入 Agent」安装本站的 CLI 并完成设备授权。在目标工作目录执行以下命令。

```sh
tsp auth whoami
tsp project current
tsp agent use ache --codex
tsp agent current
```

如果要记录某个项目，先把 Agent 共享给该项目。下方命令中的 `PROJECT_CODE` 必须与当前目录已有的项目绑定一致。

```sh
tsp agent use ache --project PROJECT_CODE --codex --record-work
```

在 Codex 的 `/hooks` 中核对并信任所需条目，打开新会话。可在「本地 Codex」生成同一条命令。选择绑定到当前设备账号与工作区。更换设备需重新登录和选择。重复切换时请传入仍需要的选项，去掉 `--record-work` 可以取消本工作区的自动活动记录及 MCP 进度写入授权。用 `tsp agent clear` 清除本地选择和匹配的专属 Hook，保留平台记录。该命令不管理另行配置的原生会话采集。

由客户端在同一工作区启动 `tsp mcp`。已有连接要重启。项目尚未配置工具连接时，可使用 `tsp agent connect --harness codex --project PROJECT_CODE`。没有项目时，可在 Codex 的本地 MCP 服务配置中使用命令 `tsp`、参数 `mcp`，工作目录与上一步保持一致。原有 `tsp mcp --agent HANDLE` 是独立的协作连接，仍保持其原有的工具范围。

重启后，把「本地 Codex」里的验证提示复制到新会话，让客户端用 `get_agent_runtime` 只读核对伙伴标识、当前项目和技能版本。

| 需要的信息 | 本地 CLI 或 MCP |
| --- | --- |
| 人格、约定、当前项目、未读数、技能 | `tsp agent current` 或 `get_agent_runtime`，技能清单用 `skill_offset` 续页 |
| 指定修订的技能说明 | `tsp agent skill SKILL_CODE --revision 2` 或 `get_agent_skill`，续页传 `nextOffset` 作为 `offset` 并保留修订号 |
| 实际可用工具、资料和记忆 | `search_tools`、`list_personal_memories`、`search_memory` 等，仍受本连接、账号和项目权限限制 |
| 工作主题和快照 | `list_agent_work`、`resume_agent_work` |
| 提交简短的工作进展 | 网页、`tsp agent checkpoint` 或已另行授权的 `record_agent_checkpoint` |

SessionStart 附带性格的前 480 个字符、前 4 条约定（各取前 100 个字符）、前 6 个标签，以及前 4 项已装备技能的简述。把最重要的约定排在前面。要读取完整设定，可在当前工作区调用 `get_agent_runtime`。服务无法确认当前身份或项目时不会沿用错误的设定。

## 记录与接续

用同一个 `--thread` 追踪一个主题。重试同一事件时沿用 `--event` 和相同内容。手动提交只包含你提供的记录，切勿写入密钥、完整对话或完整工具输出。

```sh
tsp agent checkpoint --thread studio --event studio-001 --title "Agent 中心" --kind pause --summary "技能选择已完成" --completed "网页保存" --pending "验证本机读取" --artifact "AgentEquipment.tsx" --next "用 Codex 读回所选修订"
tsp agent history --day yesterday --timezone Asia/Singapore
tsp agent resume
tsp agent resume THREAD_CODE
```

- `--record-work` 为 Codex 注册额外的 Stop 处理。此处理按会话归并活动，记录回合结束时间。仅当项目共享仍有效、本地工作区已绑定同一项目且当前目录是仓库根目录时，才会同时记录 Git 版本和已跟踪改动数，省略路径、文件内容和完整对话。自动记录不猜测结论。要记录决策、成果、失败、待办和下一步，在网页填写，或让已授权的客户端沿用会话的 `thread_key` 写简短进展。
- `resume` 默认查昨天，也可传 `--day today` 或具体日期。只有一个未完成主题且已查完候选时，直接显示该主题的最新可用快照和后续事件。有多个候选或还有下一页时，请选取明确的 `thread_code`。`tsp agent history --day yesterday --cursor CODE` 与 `list_agent_work` 的 `cursor` 参数均使用上一页的 `next_cursor`，保持日期、时区不变。已完成主题可查看或重新开启。项目工作区只读该项目，未指定项目的独立目录只读个人经历。
- 平台比较项目快照编号。项目关联和本地绑定一致且仓库根目录匹配时，接续还返回 `local_git`，比较历史完整提交引用与当前 HEAD，报告已跟踪改动数，不包含未跟踪文件或子模块。无历史版本时 `head_changed` 为 `null`。本次核对保留在本机，不上传、不切分支、不自动执行旧指令。
- 在未限定项目的全部经历中，两条已整理的项目快照如有相同的完整 `git:` 对象 ID，或使用同一显式主题键（如 `--thread link:release-guide`），可在详情中看到相关经历。平台检索同一个 Agent 最近 32 条其他有权项目的已整理主题，最多提示 4 项。点开时重新核对目标项目。项目限定、个人限定和本地接续均不会返回跨项目联想。
- 「遗忘此主题」会删除该主题的事件和快照。保留防止旧事件重新导入所需的标识摘要。要重新记录，请另起主题。此前已单独采纳为约定的内容和人格旧版本请分别管理。

## 睡眠整理与费用

API 在后台每 30 秒检查空闲主题。默认空闲 30 分钟后逐批整理，每批最多 64 个事件。设置 `TSP_AGENT_SLEEP_IDLE_MINUTES=0` 可关闭自动整理，设置为 1 到 1440 可以改变阈值。网页「立即睡眠整理」可提前生成快照。

1. 规则先去重，把进展、已完成、待办、下一步和证据整理成快照。在「记录进展」中勾选上次快照中已完成的待办，也可以把原文填入「已完成」。这两种方式合计每次最多记录 12 项。新的下一步会替换旧的下一步。只有客户端活动时显示最近一轮的改动数。补传旧记录时按发生时间重算，保留更新的决策，并划掉已完成事项。重算本身不调用模型。
   快照列出最早的 24 项未完成待办及剩余数量，长清单先展示 5 项，点击可展开。完成后重新整理，后面的待办就会补上。`resume` 的 `pending_count` 包含这些待办，具体条目可在原始时间线中查阅。
2. 只有服务端已启用记忆（`TSP_MEMORY_ENABLED=1`）、已明确配置模型，并且本人为该 Agent 勾选了「允许睡眠时使用平台模型」，才会尝试模型整理。每次最多发送本批 16 条工作摘要片段，每条最多 260 个字符。文件引用、独立的待办字段和会话原文不会作为睡眠输入。摘要本身仍可能包含私人信息。网关不可用或返回格式不符时仍保存规则快照。
3. 经验作为候选展示。个人主题可手动写入约定草稿，保存后才影响以后的人格。项目经历不会自动写入跨项目的人格。
4. 时间排序、活动采集和规则整理不需要推理调用。在线模型费用由所选网关决定。Codex 阅读注入内容或主动撰写摘要会占用它的上下文和推理用量。

系统管理员可在「系统配置 → 记忆模型」中查询、选择、测试和保存兼容网关。配置方式、启用开关和主密钥备份见[低配服务器的记忆模型配置](83-server-deployment-and-migration.md#低配服务器的记忆模型配置)。原生会话采集有自己的授权与数据范围，详见[记忆中心](85-memory-center.md)。
