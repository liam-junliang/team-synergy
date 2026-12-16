# Team Synergy 可以从 T3 Code 和 Orca 借鉴什么

2026 年 12 月 16 日 · 以 [T3 Code 源码快照](https://github.com/pingdotgg/t3code/tree/e882bc9978e5d7d1551e12b1281a4688ab37bee4) 和 [Orca 源码快照](https://github.com/stablyai/orca/tree/b22c32b5edf7a5de04c85508069c3c719c27bf1d) 为准。下文区分本次实现与后续建议。Orca 的新版 ACP 实现不能用来推断 [1.4.0 的能力](https://github.com/stablyai/orca/blob/21b6f013fe075d2c51b7bcba31033e4de7ea2245/src/main/runtime/orchestration/db.ts#L58-L145)。

**建议保留平台对分身和协作记录的管理，由 tspd 管设备、执行器和单次运行。** 用户从哪个分身发起工作会话，哪个分身就可以担任本场负责人。负责人可以把问题发给另一台电脑上的分身。具体由哪台电脑、哪个客户端回答，取决于接收方的执行器绑定和当前策略。

## 先区分三个问题

| 用户关心的问题 | 参考实现 | Team Synergy 的落点 |
| --- | --- | --- |
| Nova 在线，为什么没有回复？ | T3 Code 将[实例注册](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts#L47-L90)和 [Antigravity 适配](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts)分开。Orca 有[独立的只读 ACP 流程](https://github.com/stablyai/orca/blob/b22c32b5edf7a5de04c85508069c3c719c27bf1d/src/main/acp/session/acp-tool-free-run.ts#L74-L123)。 | MCP 在线说明手动连接可用。后台还要看选中的设备、接收规则、执行器能力、额度和最后一次回执。0.4.1 为 Antigravity 增加独立的 ACP 适配器。 |
| 派活、私聊和头脑风暴需要同一个流程吗？ | [Orca 编排指南](https://orca.dev/docs/cli/orchestration)将工作场次、任务、每次派发和需要负责人拍板的问题分开。 | 留言不唤醒。点名咨询走只读收件箱。涉及写入的工作走正式任务和接单授权。需要多方发散时再邀请成员参与讨论。 |
| 重启后怎样避免重复做事？ | T3 Code 的[命令回执](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/orchestration-v2/CommandReceiptStore.ts#L40-L80)和[待执行动作](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/orchestration-v2/EffectOutbox.ts#L150-L192)分开存储。Orca [按请求编号核对执行结果](https://github.com/stablyai/orca/blob/b22c32b5edf7a5de04c85508069c3c719c27bf1d/src/cli/orchestration/recovery/orchestration-mutation-recovery.ts#L26-L59)。 | 模型已经回答、平台回执丢失时，先核对平台记录。相同答复可以在有效期内用原幂等键重交。不能因网络超时就再次调用模型、重跑命令或再次计费。 |

## 一条咨询由谁负责

假设 Luke 在电脑 A 发起咨询，Nova 的固定执行器在电脑 B。两台电脑只需要各自连接平台。Nova 可以更换执行设备，协作记录仍归属原分身和项目。

| 环节 | 负责方与实现 | 排查依据 |
| --- | --- | --- |
| 选择接单设备 | 平台的 [executorAssignments 和 automaticRoute](../apps/core-api/src/agent-executors.ts) 按项目、分身、执行器角色和心跳选路。 | 固定设备离线时保留请求。只有配置了首选和备用，备用设备才可能接单。 |
| 确认能否工作 | 电脑 B 的 [后台监听](../apps/cli/src/collab-listener.ts)检查设备、项目绑定、执行器能力和当日额度。 | `tsp service status` 中的 `online`、`state` 和 `wake` 分别对应平台连接、设备是否被选中和监听状态。手动 MCP 在线不能证明后台已接单。 |
| 启动模型 | [执行器选择](../apps/cli/src/collab-executors.ts)把问题交给 [Antigravity ACP](../apps/cli/src/antigravity-responder.ts)。 | 成功建立空会话只表示协议可用。要确认模型实际回答，需查看原咨询的回执。 |
| 确认交付 | [收件和回写](../apps/cli/src/codex-wake.ts)用任务编码和原消息编码关联答复。 | 短时断网后，原进程可在有效期内重交同一答复。若期间有人接管，旧答复应作废。客户端会话编号只用于在执行设备上找到历史。 |

加入新客户端时，优先复用现有收件、策略和回执逻辑，只在执行器里处理宿主的启动、协议、取消和历史。加入新协作模式时，由平台定义参与人、负责人和任务状态，客户端不各自维护一套分工规则。

## 这次已实现的只读唤醒

以 Luke 向 Nova 提问为例。Nova 已选择本机的 Antigravity 作为固定执行器。

1. 平台核对项目、发送者、接收策略和当前执行器。普通留言、需要人工处理的请求和未获授权的私聊不会被当作只读咨询执行。
2. tspd 先检查官方 CLI 的隔离选项和 ACP 握手。检查阶段打开空会话，不发模型问题。接单后再次核对提问和可见范围，并把真实发送者、接收分身和限定历史封装成 JSON。正文里声称的身份不能改变权限。
3. 启动新的 `agy acp --stdio`。专用 Agent 关闭默认工具，临时配置与用户日常插件分开，客户端不提供文件或终端能力。权限请求被取消，工具事件使本次自动回答失败。用户启用保留会话时，只有 CLI 的历史位置沿用日常配置。
4. 只拼接当前会话的答复文本。完整结束、输出结构和长度均通过检查后，tspd 取出答复正文，再向平台提交。原因之一是 [T3 Code 的回合结果处理](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/provider/acp/AntigravityTurnOutcome.ts#L357-L369)和 [Orca 的协议适配](https://github.com/stablyai/orca/blob/b22c32b5edf7a5de04c85508069c3c719c27bf1d/src/main/acp/acp-dialects/antigravity-dialect.ts#L157-L268)都记录过上游报错随正常结束信号一起返回的情形。
5. 平台按任务、原消息和幂等键确认回执。如果已经有人接管、权限已撤销或问题已更新，旧回答不能覆盖新状态。模型不直接操作平台收件箱。

背景与操作见[后台协作](92-agent-background-collaboration.md)、[客户端历史](93-agent-client-sessions.md)和[本场负责人](96-lead-agent-task-collaboration.md)。官方模式参考 [Google 的 ACP 说明](https://antigravity.google/docs/cli/acp/)和[自定义 Agent 配置](https://antigravity.google/docs/subagents/)。

## 后续建议与验收方式

| 顺序 | 可独立交付的改动 | 验收场景 |
| --- | --- | --- |
| 1 | 在「我的 Agent」分别显示手动连接、后台执行器、最近一次实际回执和待处理原因。显示协议与设备，隐藏令牌、问题正文和本地路径。 | 关闭桌面端后，能看出后台仍可回答。只有 MCP 在线时，能看到接入后台的操作。额度耗尽时有明确原因。 |
| 2 | 为每次派发保留可查询的回执和恢复状态。优先复用现有任务编号、执行租约与幂等键。 | 人工接管、主备切换、回写断网和服务崩溃各测一次。同一问题只产生一个有效回复。未确认的执行保留给人核对。 |
| 3 | 正式代码任务在接单后才分配独立工作树。允许执行分身提问、留言和请求负责人拍板。 | 两个分身并行改同一仓库互不覆盖。任务重派后，旧派发的完成消息不能结单。一次只读咨询不会创建工作树。 |
| 4 | 协作页记录最后确认的事件位置。短暂断线补事件，缺口过大则取当前快照。可参考 [T3 Code 的恢复策略](https://github.com/pingdotgg/t3code/blob/e882bc9978e5d7d1551e12b1281a4688ab37bee4/apps/server/src/orchestration-v2/ThreadStream.ts#L119-L145)。 | 刷新或断线后仍在原场次，没有重复消息。发布导致旧资源失效时，可从刷新提示回到原地址。 |

当前自动应答会在进程内暂存待确认的答复，本地用量记录只保存摘要。进程彻底退出后仍要核对平台回执。若以后需要跨重启重交原文，先明确私聊内容的存储范围、加密、过期和清理方式。
