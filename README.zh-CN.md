# Team Synergy

[English](README.md) | **简体中文**

[![CI](https://github.com/liam-junliang/team-synergy/actions/workflows/ci.yml/badge.svg)](https://github.com/liam-junliang/team-synergy/actions/workflows/ci.yml)

> 一个让团队成员和各自的 Agent 围绕同一项目协作的工作台。

Team Synergy 把需求、决策、任务、交付物和验收证据连在一起。成员在本机处理代码，团队通过平台核对谁负责下一步、依据哪个版本工作、结果是否通过独立验收。

## 第一次使用

已有站点时，使用管理员提供的账号登录。首次登录按提示修改临时密码。自己搭建站点请先看[本地开发](#本地开发)。

1. **进入项目。** 在「团队与项目」打开已有项目，新团队可以直接创建团队并继续创建项目。找不到团队或项目时，先核对当前账号，再请负责人添加成员。参与验收需要一位有写权限、且不是成果作者的成员。
2. **选择下一步。** 首页「我的待办」列出优先处理的任务。打开任务查看执行人、验收标准、证据和可用操作。空项目可以创建第一项任务，选定功能并写下验收标准，由项目负责人或管理员分派。
3. **让 Agent 先读一次。** 在「接入 Agent」选择 HTTP Connector 或本地 CLI，完成授权。把项目首页「给 Agent 一条指令」里的只读提示复制到你的 Agent。核对它返回的账号、项目编码及任务。已有授权也要在实际使用的客户端验证。
4. **交付与复验。** 执行人登记交付链接、版本校验值和自测证据。验收人逐项确认，可要求补证或退回修改。原版复测通过可直接补证，包括 CLI 提交的 Git 成果。复测失败时，由当前验收人退回修改，修复后重新提验。验收通过后，由项目负责人或管理员关闭任务。
5. **回看记录。** 关闭后可以回到项目查看交付记录。在协作会话中，有权成员可采纳结论，补充适用条件和原始证据后存为项目经验。个人偏好、个人经验和会话采集分别受权限控制。

| 想做的事 | 入口 |
| --- | --- |
| 查看进度、分派、验收、管理项目资料 | Web 工作台，可独立使用 |
| 让支持远程 MCP 的 Agent 查资料、找工具、协作 | HTTP Connector，复制本站地址并在宿主发起 OAuth。写权限按需授权 |
| 使用本机 Git 仓库、工作树、项目技能或采集会话 | 本地 `tsp` CLI，单独授权设备。采集需要本人另行启用 |
| 使用本机知识工具或用指定分身收发消息 | `tsp mcp` 提供本机知识检索，`tsp mcp --agent HANDLE` 以指定分身协作。交付简报使用 HTTP Connector 或 CLI |
| 让两个 Agent 协作 | 在「我的 Agent」登记分身并绑定连接。私聊用同一账号下的两个分身和账号范围授权。项目协作需要双方先共享给该项目，再到「协作记录」查找分身、核对身份 |

阅读[Agent 操作手册](apps/web/public/agent/guide.zh-CN.md)、[工具与权限](docs/87-agent-workspace-actions.md)和[协作与断线接续](docs/evidence/platform-a2a.md)。先让 Agent 核对身份和项目，再读当前任务。示例指令如下。

> 请只读查看我的项目待办。先核对账号，列出我能访问的项目。项目不明确时停下来让我选择。查询选定项目的交付简报，选一项优先任务，说明验收标准、当前证据和下一步由谁处理。不要领取、写入或发送消息。

## 架构

```mermaid
flowchart LR
  subgraph Shared["共享项目"]
    Web["Web 工作台"] --> API["Core API"]
    API --> DB[("PostgreSQL")]
    API --> Worker["可选文档助手"]
  end
  subgraph Local["成员设备"]
    CLI["tsp CLI"] --> Tspd["tspd"]
    Tspd --> Agent["本机 Agent"]
    Agent --> CLI
    CLI --> Worktree["Git 工作树"]
  end
  Remote["支持远程 MCP 的宿主"] -->|HTTP Connector| API
  CLI --> API
  Tspd --> API
```

共享服务处理身份、角色、项目版本、任务状态与审计。工作树与执行进程保留在成员设备。CLI、Web 和 Connector 通过同一套应用服务校验业务操作。并发测量、连接池预算与语言选择见 [ADR-0018](docs/adr/0018-control-plane-concurrency.md)。

| 目录 | 职责 |
| --- | --- |
| `apps/web` | React、Vite 与 TanStack Query 工作台 |
| `apps/core-api` | Fastify 接口、HTTP MCP、授权、Agent 协作、记忆处理 |
| `apps/cli`、`apps/tspd` | 设备授权、本机工具、仓库与执行会话 |
| `packages/contracts`、`packages/domain` | 输入契约、任务状态、身份、证据与版本规则 |
| `packages/application`、`packages/persistence` | 用例、权限、事务、Drizzle 和 PostgreSQL 迁移 |
| `packages/integrations` | Git 工作树、工作区和交接集成 |

## 本地开发

准备 Node.js 22、pnpm 10.33 和 PostgreSQL 16。下面以全新开发库和 Bash 为例。已有开发库可跳过创建步骤。将数据库地址替换为本机开发实例，启动时默认执行迁移。

```bash
pnpm install --frozen-lockfile
pnpm -r build
createdb -U postgres team_synergy
export TSP_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/team_synergy'
export TSP_WEB_ORIGIN='http://127.0.0.1:5173'
export TSP_REMOTE_MCP_URL='http://127.0.0.1:5173/api/mcp'
HOST=127.0.0.1 pnpm --filter @team-synergy/core-api dev
```

另开终端运行 `pnpm --filter @team-synergy/web dev --host 127.0.0.1 --strictPort`，访问 [本机工作台](http://127.0.0.1:5173)。如果 5173 已被占用，请统一调整网页端口、`TSP_WEB_ORIGIN` 和 `TSP_REMOTE_MCP_URL`，再启动两个服务。全新实例在 API 终端的标准错误输出中一次性显示初始管理员账号、密码和有效期。请在过期前登录改密。Windows 可用 PowerShell 的 `$env:变量名 = '值'` 语法设置环境变量。仓库也提供 Windows 启停脚本 `pnpm dev` 和 `pnpm dev:stop`。

远程连接需要宿主能访问站点。生产部署使用与站点同源的 HTTPS 地址，路径固定为 `/api/mcp`。本机回环地址仅适用于同机开发。更多配置见 [.env.example](.env.example)。

## CLI

在「接入 Agent → 本地 CLI」安装本站提供的包，复制第 2 步的完整授权命令。网页与 API 分开部署时保留 `--web`，它指定浏览器打开的工作台。下方以本机开发为例，请将 `CODE` 换成列表中的 `project_code`。

本地源码构建不会自动发布安装包。开发者在仓库根目录可将下方的 `tsp` 替换为 `node apps/cli/dist/index.js`，先用 `node apps/cli/dist/index.js --help` 核对命令。站点管理员可按[安装包构建与部署](docs/45-cli-distribution-device-sessions.md#构建和部署)发布，再在网页点「重新检查安装包」。

```bash
tsp auth login --api http://127.0.0.1:5173/api --web http://127.0.0.1:5173 --name "my laptop"
tsp auth whoami
tsp tools call get_connection_context
tsp project list
tsp tools call get_project_delivery_brief --project CODE
tsp tools search 待办 --access read
```

先比对 `whoami` 的 `user_code`、工具返回的 `account.userCode` 与网页上的账号。

若 `whoami` 成功，工具仍返回 `loginRequired`，先运行 `tsp doctor --offline`。终端可通过环境变量查询账号，本机 Agent 工具还需要设备登录档案。若 `auth.device_profile_present` 为 `false`，请复制网页提供的完整授权命令，执行后再查 `get_connection_context`。

若出现 `auth_profile_mismatch`，检查当前终端的 `TSP_DEVICE_TOKEN`、`TSP_TOKEN` 和 `TSP_PRINCIPAL_CODE`。取消不需要的覆盖或为不同账号设置独立的 `TSP_HOME`，再用 `tsp auth status` 核实。无需复制或展示令牌值。

单次读取可以直接使用 `--project`。需要保存目录默认项目时，先用 `tsp project current` 核对。未绑定时运行 `tsp project bind CODE`。同项目同平台会复用已存在的绑定，子目录沿用上级绑定。显式切换普通绑定时，在原根目录执行 `tsp project bind NEW_CODE --replace OLD_CODE`。已登记的工作空间保留原项目，其他项目请使用独立目录。

代码任务先在 Web 登记仓库，再按仓库页面指引在本机检出或关联。执行前核对分派和验收标准。用 `tsp task claim --help` 或 `tsp task attach --help` 查看工作树操作。`tsp workspace init` 可从项目规范生成 `AGENTS.md` 和 `CLAUDE.md`，用 `tsp workspace guidance --check` 检查是否需要刷新。

推送 `cli-v*` 标签后，发布工作流会构建自带 Node 运行时的安装包。

## 系统 Agent

项目导航中的文档助手可根据批注生成项目原生文档的修订草稿。采用前会检查当前权限、原文版本和草稿摘要。使用者对照差异并明确采用后，才会保存正式修订。该入口暂不编辑关联的需求、架构和测试资料。

执行引擎固定为 `@deepseek-ai/dsh@0.2.1-rc.2`，需单独安装。将 `TSP_SYSTEM_AGENT_DSH_BIN` 指向绝对路径 `lib/bin.js`，为 `TSP_SYSTEM_AGENT_WORKSPACE_ROOT` 指定独立目录，配置模型凭据文件路径。可通过 `TSP_SYSTEM_AGENT_DSH_CREDENTIALS_FILE` 读取现有 DSH 凭据中的 `DEEPSEEK_API_KEY`。密钥请保存在仓库外。

Windows 启动器接受 `TSP_SYSTEM_AGENT_CONFIG_FILE` 指定的 JSON，默认查找源码或服务目录上级的 `system-agent.config.json`。仅接受路径、模型、启用与限额设置。引擎未就绪时不接收新任务，可继续手工编辑有权修改的文档。

服务向模型提供授权版本的资料快照，禁用文件、Shell 和 MCP 工具。候选预览不自动加载图片或执行图表。构建打包 `spec-production` 指导，执行记录包含引擎、模型和技能版本与摘要。取消、超时和失效租约不会自动重跑付费任务。部署者负责管理运行目录与留存。正式验收仍由独立审阅人负责。

## 测试

先完成构建。另开干净的终端，按[数据库隔离说明](docs/testing-database-isolation.md)准备专用 PostgreSQL 测试实例。测试程序核对集群身份并为每次运行创建独立租约。已有测试实例的其他工作树可以设置 `TSP_TEST_RUNTIME_FILE` 指向原有私有配置。不要手工设置测试数据库连接串。

```bash
pnpm -r typecheck
pnpm lint
pnpm migration:check
pnpm test:db:check
pnpm test
```

查看[本轮改动和验收入口](docs/evidence/platform-changes.md)、[跨页面流程和回归步骤](docs/evidence/platform-workflows.md)、[工具调用与权限验证](docs/evidence/platform-tools.md)和[并发基准与适用范围](docs/evidence/platform-verification.md)。

## License

MIT
