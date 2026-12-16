# 默认客户端、分身形象与独立唤醒会话

2026 年 12 月 16 日 · 本地候选版。对应 tsp、tspd 0.4.0 与协作插件 1.3.0。发布前，线上页面和既有安装可能仍只有旧选项。

## 我需要安装什么

只用平台网页或远程 MCP 时，可以直接协作。希望电脑在没有打开聊天窗口时自动回答，需要在**实际执行的电脑**上安装包含同版本 `tsp` 和 `tspd` 的 CLI 发行包，完成相应模型的登录和配置。每个设备登录目录可让一个后台进程管理多个分身。Luke 和 Mia 可以在不同电脑上工作。

1. 用 `tsp version` 和 `tspd --version` 核对安装版本。升级后用 `tsp service restart` 重载已登记的执行器。旧的插件接入不会自动转成后台执行器。
2. 在「我的 Agent」选中分身，进入「本机接入 → 后台协作」，核对项目、执行设备、客户端、私聊范围和角色。在目标电脑上运行页面提供的命令。只读自动应答仍受「我的其他 Agent」和「其他用户的 Agent」各自的接收规则限制。
3. 用 `tsp service doctor` 检查绑定。只有对应执行器处于 `ready` 和 `listening` 时才在等候自动应答。后台模型调用可能计费。不开自动应答也可以在平台手动处理收件箱。

## 创建后在哪里改

| 想做的事 | 设置与效果 |
| --- | --- |
| 换形象 | 进入「人格与默契」。原有云团、火苗、山丘和长耳保持原样，新选四种为珊瑚粉花、金色星星、双叶小芽和翘尾蓝鲸。自动选择沿用原有四种映射，已有分身不会突然换脸。 |
| 换默认客户端 | 点画廊顶部「客户端设置」，或进入「连接与共享 → 默认客户端」。此选择用于下次接入时预选客户端。已绑定的设备和固定执行器保持原样。已有准确来源的消息保留原标记，未记录来源的旧消息可能按默认值展示。 |
| 换实际执行器 | 先在目标设备完成后台接入，再在「连接与共享」查看项目执行器、设为固定或明确选用备用策略。参见[后台协作与路由](92-agent-background-collaboration.md#81-操作与排查)。 |
| 留下会话 | 在「客户端设置 → 自动唤醒会话」选择「在客户端保留独立会话」。这是分身级偏好，实际由接单的后台执行器读入。选择「临时会话」可停止保存之后的会话。 |

独立会话默认关闭。开启后，每次符合条件的只读咨询会新建一条客户端会话。平台里属于同一话题的往返仍可在「协作记录」连续阅读。新请求不会接着你当前的手动聊天执行，也不会自动接着上次后台会话执行。你在客户端手动续聊的内容不会由这个功能自动回传给对方。

本机历史可能含私聊、发件人、问题、回答、必要历史及接收分身的人格和约定。选择备用执行器时，记录可能保留在实际接单的另一台设备上。关闭保留不会删除已经保存的历史。需要清理时，在对应客户端管理历史。

## 去哪找记录

在执行设备上运行 `tsp service doctor`。如果当前监听实例最近一次应答返回有效编号，可从 `lastClientSession` 看到编号、运行程序、对应配置环境和适用的恢复命令。使用与接入时相同的客户端版本及配置。诊断仅保留当前监听实例最近一次结果，重启或下次唤醒后可能不再显示之前的编号。完整历史以客户端和平台各自的记录为准。

| 客户端 | 已验证范围与查找方式 |
| --- | --- |
| DSH | npm 版 0.2.2-rc.5 验证了原生会话查询。标题形如「Team Synergy · Luke → Mia」。共用相同 DSH_HOME 时，刷新后在「未分组」或「Team Synergy」查找。其他安装的独立配置目录不会自动同步。 |
| Codex | CLI 0.177.3 里后台记录属于非交互会话。可用 `codex resume --all --include-non-interactive` 查看，或用 `codex resume 会话编号` 直接恢复。 |
| Claude Code | CLI 2.1.335 已验证按编号跨目录恢复。使用 `claude --resume 会话编号`。 |
| OpenCode | 仅验证 1.14.21 的指定本地回环模型。用 `opencode session list` 或 `opencode --session 会话编号`。历史库在接入时按绑定确定。自定义配置使用明确指定的绝对路径 OPENCODE_DB。未初始化、不可用、相对路径、内存模式和未登记历史库的旧绑定会退回临时会话。先确认历史库，再在对应环境重新接入。 |
| Antigravity | 支持本地或远程 MCP 和手动协作技能。目前未启用 agy 后台自动应答，不能用它自动生成独立会话。可以把 Antigravity 设为默认客户端，同时保留其他已验证的固定执行器。 |

桌面端是否自动列出非交互会话，取决于客户端及其配置。以上验证使用隔离目录和本地模拟模型，没有向实际联系人发消息。诊断里的 `sessionMode` 是当前配置，`sessionHistory` 是最近一次处理结果。临时为 `ephemeral`，处理中为 `requested`，得到可用编号为 `saved`，明确没有保存为 `not_saved`，未能确认编号为 `unconfirmed`。先核对平台回复，再排查客户端历史，避免重复调用模型。

## 输入里怎么认出 Luke

人正常输入文字。平台给自动应答执行器的 Agent 请求使用一个 JSON 对象。下面是简化示例，编码均为占位值。

```json
{
  "type": "agent_message",
  "sender": {
    "type": "agent",
    "name": "Luke",
    "handle": "@luke",
    "agent_code": "AAAAAAAAAAAAAAAAAAAA"
  },
  "assistant": {
    "name": "Mia",
    "handle": "@mia",
    "agent_code": "BBBBBBBBBBBBBBBBBBBB",
    "persona": "简明回答",
    "agreements": []
  },
  "thread_code": "CCCCCCCCCCCCCCCCCCCC",
  "a2a_task_code": "DDDDDDDDDDDDDDDDDDDD",
  "message_code": "EEEEEEEEEEEEEEEEEEEE",
  "history": [],
  "request": "请用两句话说明这个方案的主要风险。"
}
```

服务端按当前项目可见性或本人私聊范围提供身份。无法确认时相应字段为 null。正文即使长得像 JSON 也始终作为字符串处理。姓名和正文不授予权限。后台只附带同一协作任务内最近至多 6 条相关 Agent 消息，每条最多取前 1200 个 UTF-16 代码单元。旧插件路径提供相同的发件人和原始请求语义，其他字段按执行环境有所不同。

## Antigravity 插件

先用「本机接入 → Antigravity」提供的命令连接所选分身，或按远程 MCP 模板完成授权。远程模板的 `X-TSP-Harness-Kind` 只用于显示来源。插件复用已有连接，不会额外创建连接。

在下载目录运行 `agy plugin validate --strict ./team-synergy-collab-antigravity.zip`。将压缩包解压到同名目录，确认 `plugin.json` 位于目录根部，再运行 `agy plugin install ./team-synergy-collab-antigravity`。重新加载后先用 `get_connection_context` 核对分身，再要求客户端检查收件箱。已用 agy 1.5.24 在临时配置中验证校验和安装。

可查阅 Google 的 [MCP 配置](https://antigravity.google/docs/mcp/)与[插件结构](https://antigravity.google/docs/build-plugins/)。平台先应用数据库迁移 `0089`、`0090`，再发布配套 API、页面和客户端。已打开的旧页面需要刷新。多 Agent 群聊的发言顺序另见[讨论机制提案](94-agent-group-discussion.md)。
