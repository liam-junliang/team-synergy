# Team Synergy 本轮改动与验收入口

从一个团队的第一次交付开始验收。准备两名不同的成员，一位执行，另一位验收。先按[实际操作步骤](platform-workflows.md)用网页走通任务，再用 Agent 的只读查询核对同一个项目。项目资料、账号偏好和本机工作目录分别保留各自的权限与范围。

## 按使用场景查看

| 改动 | 用户可直接核对的结果 | 主要代码 |
| --- | --- | --- |
| 1. 进入项目 | 新用户建团队后可接着建项目。已有成员优先看到自己的执行、验收、管理待办和能做的下一步。 | [团队入口](../../apps/web/src/TeamsWorkspace.tsx) · [项目待办](../../apps/web/src/ProjectDeliveryPanel.tsx) |
| 2. 接入 Agent | 根据使用场景选择 HTTP Connector 或本机 CLI。可复制带项目上下文的只读指令，按提示核对 MCP 工具、账号和设备登录状态，再回到原工作。 | [接入页](../../apps/web/src/AgentWorkspace.tsx) · [指令](../../apps/web/src/AgentStarter.tsx) · [工具使用](platform-tools.md) |
| 3. 从需求到验收 | 需求可关联设计、功能和计划，拆成多来源任务。区分执行、补证、退回修改、改派验收和关闭。同一份任务草稿可从网页交给 Bash、PowerShell 或 Connector。超过 Connector 的大小限制时，页面提示改用网页或本机命令。重复提交同一草稿只创建一次。 | [任务交接](../../apps/web/src/TaskDraftHandoff.tsx) · [工作流](../../packages/application/src/task-web-workflow.ts) · [CLI 恢复](../../apps/cli/src/task-recovery.ts) |
| 4. 测试与缺陷 | 以明确的用例、资料和代码版本登记实测。失败记录能关联缺陷，从缺陷能回查原结果。通过的单步结果满足条件时可整理为项目经验。 | [测试工作台](../43-testing-workbench.md) · [执行记录](../../apps/web/src/TestExecutions.tsx) · [数据核对](../../packages/application/src/testing-use-cases.ts) |
| 5. 记忆与证据 | 项目知识和个人记忆分开。来源可追溯，已过期或不可读时提醒复核。对照现有经验再补证，保留历史修订，暂停推荐不影响人工查阅。 | [图谱](../../packages/application/src/project-wiki-graph.ts) · [经验核对](../../packages/application/src/memory-experiences.ts) · [原件入口](../../apps/web/src/ExperienceWorkbench.tsx) |
| 6. 多 Agent 协作 | 浏览、领取、审批和答复分开。断线可接续，重复答复和过期委派有明确处理。私聊发布前确认目标，公开记录只包含确认过的摘录。 | [协作说明](platform-a2a.md) · [消息](../../apps/core-api/src/a2a-messaging.ts) · [采纳](../../apps/core-api/src/agent-collab-governance.ts) |
| 7. 统一交互 | 手机和桌面共用导航与页面地址。统一双语操作、抽屉、键盘焦点、离开确认和版本冲突处理，保留未保存输入并提示重试或核对。 | [导航](../../apps/web/src/WorkspaceNavLinks.tsx) · [对话框](../../apps/web/src/WorkspaceDialog.tsx) · [草稿比较](../../apps/web/src/DraftChanges.tsx) · [语言](../../apps/web/src/i18n.ts) |
| 8. 并发与响应 | 继续使用 TypeScript、Fastify 和 PostgreSQL。批量读取成员和来源，按需加载历史正文，在单个实例内合并相近的空闲检查。 | [决策和复评条件](../adr/0018-control-plane-concurrency.md) · [同机压测](platform-verification.md) · [收件箱事件流](../../apps/core-api/src/routes/agent-inbox-events.ts) |

## 上线前核对

- 按[数据库隔离说明](../testing-database-isolation.md)准备测试环境。命令见[重跑步骤](platform-workflows.md#重跑)。Web、API、CLI 与技能包按同一版本构建，站点安装包需要[单独发布](../45-cli-distribution-device-sessions.md#构建和部署)。
- 按[运维手册](../ops/runbook.md)演练备份、迁移和回退。0079 与 0081 建索引时可能阻塞相关表写入。0080 保留新记录的需求标题，界面不会虚构旧版本缺失的标题。
- 在预发布环境用实际代理、多个实例、实际的 Agent 宿主和项目规模，复测授权、撤销、断线恢复、峰值延迟和数据库排队。隔离测试结果只说明对应样本的行为。
