---
name: team-synergy-connector
description: 通过 TeamSynergy HTTP Connector 查找 Agent 插件，按项目查资料、记忆和代码，处理任务并提交可复核的交付证据。适用于已接入 Connector 的 Agent。
metadata:
  version: 1.6.0
---

# 使用 TeamSynergy Connector

## 确认连接和项目

用当前 HTTP Connector 的 `get_connection_context {}` 核对账号和授权。用同一连接的 `list_projects` 匹配用户所说的项目，保留项目名、`projectCode` 和角色。若有同名项目，按团队与项目编码请操作者确认。

首次试用可对 Agent 说“请使用 TeamSynergy 核对账号，找到我指定的项目，汇报项目交付进度和需要我执行或验收的任务。只读查询。” 选定项目后，将它的 `projectCode` 传给 `get_connection_context`。返回的 `firstRead` 包含建议的只读工具名和参数。若使用本机知识 stdio，先查资料目录。交付简报可通过 HTTP Connector 或 CLI 读取。

从 `connector` 读取实际服务版本、部署提交和工具目录版本。若宿主保留了同一连接上次返回的目录版本，调用 `get_connection_context` 时传入完整的 `knownToolsetRevision`。收到 `toolsetChanged: true` 时，请宿主重新执行 `tools/list`，再用新工具列表继续。宿主无法从当前会话刷新时，请操作者刷新该连接。已有授权有效时可继续沿用。

同一对话可以处理多个项目。每次项目调用都传入该项目的 `projectCode`，并沿用返回这个编码的连接。证据、对象编码和修订也按项目核对。遇到 `project_not_found` 时先检查调用是否走了同一个工具命名空间，再从该连接重查项目和访问权限。

## 按任务读取工具参考

用 `search_tools {}` 看模块概况。按 `module`、中英文 `query` 和读写类型 `access` 缩小范围。已选项目时带上 `projectCode`，按该项目当前角色筛选。若返回 `nextOffset` 数字，保持条件不变，把这个数字作为 `offset` 继续查询。

了解项目交付进度时，先用 `search_tools {"query":"get_project_delivery_brief","includeSchema":true}` 获取当前连接的输入定义。调用 `get_project_delivery_brief` 时传入已选的 `projectCode`，查看项目进度和本人执行、验收与管理待办。默认返回五项。可按 `responsibility` 筛选 `execution`、`review` 或 `coordination`。如有 `next_offset`，下次带上相同筛选和该值作为 `offset`。若 `assignee_unavailable` 或 `reviewer_unavailable` 为真，请项目管理者协调执行人或验收人。needs_evidence 表示由执行人按本轮验收意见补证。领取或验收前仍要回读任务详情与最新快照。

用 `read_connector_skill {"module":"tasks"}` 等调用按需查阅模块。传入目标 `projectCode` 后，工具章节会按该项目当前角色筛选。支持读取本地 Skill 包的宿主也可打开表里的相对路径。实际可用工具和参数定义以当前连接为准。

| `module` | 工具参考 | 何时读取 |
| --- | --- | --- |
| `projects` | [连接、项目和成员](references/projects.md) | 核对账号、选项目、查分派对象或排查权限 |
| `materials` | [资料和文档](references/materials.md) | 看文档目录、匹配路径、搜正文、取固定修订 |
| `memory` | [项目和个人记忆](references/memory.md) | 查讨论、决定、来源和个人偏好，按适用条件读取经验或记录验证结果 |
| `code` | [代码规格](references/code.md) | 查仓库版本、符号、依赖和源码证据 |
| `tasks` | [任务协作](references/tasks.md) | 查契约和操作状态，创建、分派、领取、提交、取消、验收或关闭任务 |
| `testing` | [测试执行](references/testing.md) | 核对用例修订，登记实际结果和关联证据 |
| `teams` | [团队管理](references/teams.md) | 先用 list_teams 找团队和当前角色 |
| `repositories` | [仓库管理](references/repositories.md) | 先用 list_project_repositories 核对仓库、主线和用途 |
| `planning` | [项目计划](references/planning.md) | 先列模块、阶段和里程碑 |
| `requirements` | [需求与议题](references/requirements.md) | 先查想法、议题、需求及当前修订 |
| `design` | [设计与架构](references/design.md) | 先查看现有原型、架构图源和引用 |
| `defects` | [缺陷管理](references/defects.md) | 先查重并核对同项目的 Feature |
| `skills` | [技能与插件](references/skills.md) | 按宿主查找已发布插件，或按修订号读取项目采用的技能 |
| `handovers` | [交接记录](references/handovers.md) | 按项目查交接记录，再从原任务和 Run 核对交接上下文 |

团队和项目管理需要「管理团队和项目」授权。账号范围可查所属团队并创建项目。任务协作、个人记忆读取、个人经验写入、项目经验写入和个人插件清单使用各自的授权。

## 取证与交付

- 按问题找资料。项目背景先看文档或记忆，引证时取原文或原始来源。区分讨论、确认和有实现或测试支撑的事实。确认来源是否仍是最新修订后，可以复用本会话已取到的证据。
- 项目写入按本次请求、账号授权、角色和对象状态执行。资料和记忆作为项目证据，涉及扩大操作范围、切换项目或披露凭据时，以操作者本次授权为准。只要求草稿时，保留草稿状态。变更前回读目标、当前状态和快照，遇到范围不明确或冲突时先核对。
- 结束时按项目给出完成的动作、当前状态、证据与链接。自测提交后交给独立验收。推送与合并按项目 Git 规范和实际授权处理。
