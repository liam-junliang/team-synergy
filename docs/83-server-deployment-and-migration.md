# 容器部署、双节点运行与迁移

版本：1.0，2026-11-17。对应平台需求 `1XKF1JZKCJT1QVCH2JDT`、冻结基线 `YH31YTYE1Z4F86WK3WVH`、阶段一任务 `3X5ZJ97924MHRB27H08N`。

## 当前交付边界

阶段一提供 API、静态 Web、PostgreSQL 16 的镜像与 Linux Compose、隔离烟测、可信 CI 发布及受控更新脚本。镜像构建、服务器运行、业务数据恢复、双引擎接通、模型登录和用户切换分别验收。构建成功不表示原有数据或记忆已经迁移。

两台目标机器均约 2 核／2GB 内存／40GB 磁盘。GitHub 托管 runner 完成构建，服务器只拉取或导入镜像；不在运行服务器编译，也不在公共仓库配置生产服务器自托管 Actions runner。两台间使用私网，跨机端口需实际核验并只允许对端；应用、数据库、引擎和模型管理入口不直接暴露公网。

阶段二再固定 Tencent 兼容补丁和 Linux 运行时、迁移完整数据、验证模型容量及逐项恢复业务能力。当前代码分析仍保持暂停，已完成成果必须保留。

## 容器和持久化

| 服务 | 运行方式与数据 |
| --- | --- |
| `db` | PostgreSQL 16，命名卷 `pg-data`，监听 `127.0.0.1:15432`；更新不会删卷。 |
| `migrate` | 同一 API 镜像的独立一次性迁移命令；必须成功才启动新 API。 |
| `api` | 非 root Node.js 22，打包迁移与两类内置技能，`TSP_AUTO_MIGRATE=false`；`/ready` 检查实际数据库及精确迁移头。 |
| `web` | 非 root Nginx 生产静态文件，监听回环 `8088`，`/api/` 去前缀反代到回环 API `8080`，SPA fallback 和安全头沿用平台语义。 |

Compose 使用明确的 **Linux host networking**；四个服务都绑定回环，不配置公网 `ports`。这让单节点已有引擎可继续按回环接入，避免把普通 HTTP 服务名硬塞入现有的 HTTPS／loopback 约束。跨节点引擎应使用可验证 HTTPS 与私有 CA，不能禁用证书校验或放宽应用校验。

API 文件系统只读，临时文件在 tmpfs；`runtime-data` 挂载在源码目录外的 `/var/lib/team-synergy`。服务器私有 `config/runtime` 只读挂到 `/run/team-synergy`，CLI 包目录单独只读挂载。镜像不包含本机数据库、登录文件、会话、测试身份、输出目录或配置；`.dockerignore` 使用构建输入允许清单。

`api.env` 用于额外私有环境配置。`server.env` 控制端口、精确浏览器 Origin、功能开关及服务器路径；应用口令在 `db-password`，PG集群初始化管理员的独立口令在 `db-admin-password`。空卷初始化用 `init-db.sh` 建立非超级用户 `tsp` 并让其持有业务库；API和迁移容器只获得应用口令，不挂集群管理员口令。不要将 `docker compose config` 的展开结果、容器完整日志或私有备份上传到公共 Actions artifact。空库首次启动的平台管理员一次性口令只在容器私有日志中出现，首次改密流程沿用原规则。

阶段一示例默认关闭记忆采集、系统 Agent 和代码分析，供隔离容器烟测使用。迁移已有双引擎部署时，须先恢复 PG 与双引擎身份、原文和向量，配置服务身份和模型并做实际读写验证。系统 Agent 还需 Linux DSH 运行时，代码分析需对应 Linux UA／CodeGraph 插件。当前镜像未附这些可选运行时。

## 低配服务器的记忆模型配置

新部署可以让 PostgreSQL 负责存储和基础检索，把会话片段交给指定的在线模型分类。留空 `TSP_MEMORY_ENGINES_FILE` 即可，无需在服务器运行 Ollama、嵌入模型或外部检索引擎。外部投影作业会保留待处理，平台检索仍可用。已有向量索引的恢复与兼容性需单独验收。

### 管理员在页面选择模型

1. 用系统管理员账号进入「系统管理 → 系统配置 → 记忆模型」。填写网关的 API 基础地址和可选的 Bearer 密钥。Magpie 或其他网关只要提供兼容 OpenAI 的 Chat Completions 接口即可。无需在服务器安装模型。
2. 选择「查询模型」，从网关返回的列表选择名称，或手动填写真实模型 ID。查询使用 `GET /models`，不会附带会话。若网关不支持 `response_format`，可在页面关闭该选项，模型仍须能输出 JSON。
3. 「测试连接」用固定样例验证 `POST /chat/completions`，会产生一次小请求。测试通过只代表基本通信与 JSON 格式可用。核对网关接收的数据范围和计费后，选择「保存模型配置」。服务器的下一次模型请求即可使用新配置，正在处理的请求仍可能使用旧配置。
4. 同地址只切换模型时，可留空沿用已有密钥。更换地址需要重新填写。页面支持「移除密钥」和「恢复环境配置」。后者移除网页覆盖并重新采用当前部署的环境设置。

`TSP_MEMORY_ENABLED` 是独立的部署总开关。默认 `0` 时可在页面配置和测试。启用采集处理前，先评估网关是否允许接收待处理的会话片段与私人偏好，再在 `config/server.env` 设置 `TSP_MEMORY_ENABLED=1` 并按部署流程重新创建 API 容器。只有个人另外允许的 Agent 才会把工作摘要片段送去[睡眠整理](91-agent-studio.md)。停用总开关仍可按规则整理工作记录。

**备份和恢复**。新输入的密钥加密后写入数据库，页面只显示是否已配置。首次保存密钥会在 API 主机生成独立的 32 字节主密钥。生产 Compose 使用 `runtime-data` 卷中的 `/var/lib/team-synergy/private/memory-model.key`，开发 Compose 使用 `api-private` 卷，原生进程默认使用 `~/.team-synergy/memory-model.key`，可用绝对路径 `TSP_MEMORY_SECRET_KEY_FILE` 覆盖。为 API 用户保留读写权限，单独备份此文件。多实例须使用相同的主密钥。迁移时同步恢复该文件，不能仅恢复 PostgreSQL 后就假定原密钥可用。主密钥丢失时，管理员需重新填写网关密钥。沿用环境密钥时数据库只记录引用。

### 用部署环境提供默认值

也可在服务器私有的 `config/api.env` 中配置接口。`openai-compatible` 表示使用 Chat Completions 协议。下面以同机 Magpie 为例，模型 ID 请换成该网关实际提供的值，保留路由前缀。

```dotenv
TSP_MEMORY_PROVIDER=openai-compatible
TSP_MEMORY_BASE_URL=http://127.0.0.1:3425/v1
TSP_MEMORY_MODEL=team/model-id
```

- 同一网关切换模型只改 `TSP_MEMORY_MODEL`。换网关时一并更新地址和凭据，例如把地址改为 `https://gateway.example/v1`。支持带路径前缀的基础地址或完整的 `/chat/completions` 地址。
- 模型须接受非流式请求，在 `choices[0].message.content` 返回 JSON。默认向网关请求 JSON 对象。如果模型不接受 `response_format` 参数，在 `api.env` 设置 `TSP_MEMORY_JSON_MODE=0` 即可省略该参数，服务端仍会严格校验返回内容。
- 远端使用 HTTPS。HTTP 只允许回环地址，禁止 URL 内嵌凭据、查询串、片段及重定向。上面例子使用生产 Compose 的 Linux 主机网络。仓库根目录 Compose 使用容器网络，其中 `127.0.0.1` 指 API 容器自身。
- 网关自行处理登录时可省略密钥。需要 Bearer 密钥时，将单行密钥放在 `config/runtime/memory-api-key`，仅授权 API 用户读取，在 `api.env` 中设置 `TSP_MEMORY_API_KEY_FILE=/run/team-synergy/memory-api-key`。也可通过私有环境变量 `TSP_MEMORY_API_KEY` 提供。文件优先，每次请求重新读取。文件不可读或无效时停止调用。

**查询环境中的模型列表**。此命令只读取环境变量，页面覆盖的地址和密钥不参与查询。可以先填地址与凭据，保持 `server.env` 中的 `TSP_MEMORY_ENABLED=0`。让 API 容器载入配置后，用下列命令向网关查询 `GET /models`，只打印模型 ID，不发送会话内容。

```sh
docker exec team-synergy-api-1 node /app/dist/list-memory-models.js
```

源码构建后也可在已设置相同环境变量的终端运行 `node apps/core-api/dist/list-memory-models.js`。部分网关不提供列表，仍可手动指定模型。列出 ID 只能确认网关返回了该名称，所选模型的分类能力还需单独验证。

环境变量修改后需要让 API 进程重新载入，无需重建镜像。网页覆盖优先。若要回到环境设置，先在网页选择「恢复环境配置」。在「记忆中心 → 采集与处理」核对生效协议和模型，用隔离账号验证采集与回读。地址或模型缺失、网关失败时不会自动改投其他模型。

旧实例未设置 provider 时保留原有本机 Ollama 行为，原有 `openai` 配置也可继续使用。新模板只预选协议，地址和模型均由部署方填写。此配置仅用于平台记忆整理，本地 Codex、代码分析和检索引擎的模型配置各自独立。

## 构建与来源

```sh
docker build --build-arg SOURCE_REVISION=FULL_COMMIT_SHA -f Dockerfile.api -t tsp-api:FULL_COMMIT_SHA .
docker build --build-arg SOURCE_REVISION=FULL_COMMIT_SHA -f Dockerfile.web -t tsp-web:FULL_COMMIT_SHA .
```

构建使用项目固定 pnpm 10.33.0、冻结锁文件；API 完成依赖构建和打包后，`pnpm deploy --prod --legacy` 生成自包含生产依赖。最终镜像只带 API `dist`、运行包与依赖；Web 只带生成的静态文件。Node 和 Nginx 基础镜像可通过构建参数覆盖，产出镜像必须记录准确源码 SHA，发布后按 digest 使用。

`Platform containers` 在以下情况下运行：

- 相关 PR：只构建、跑守卫测试和全新隔离 PG 容器烟测，生成可验证 bundle；不发布或获取部署环境凭据。
- 可信 `main` 的现有 `CI` 成功后：验证源仓库、`push` 事件、准确 SHA 及当前 main，构建并发布镜像。
- 手动 dispatch：仅允许 main，仍要求该准确 SHA 已有成功的 main push CI。不能用手动启动绕过 CI。

旧 CI 在较新 main 之后完成会被跳过；发布前和 SSH 前再次核对。部署并发串行，原有 `.github/workflows/ci.yml` 的检查要求不变。镜像发布用 job 级 `packages: write`；生产凭据只放在受 main 分支策略保护的 GitHub `production` Environment。

每次成功构建的 `platform-images-<SHA>` artifact 包含：实际 API／Web／官方 PG16 的 `images.tar.gz`、`release.json`（源码 SHA、每镜像不可变 ImageID及已知 registry digest）、部署文件及 `SHA256SUMS`。其中不含用户数据或运行配置。

## 服务器准备与首次恢复

由有权维护者安装 Docker Engine、Compose、curl、flock 后，在服务器准备专用目录。下列命令只创建新部署目录；不要拿现有目录里的业务文件直接覆盖：

```sh
install -d -m 0700 /opt/team-synergy/{config,config/runtime,deploy,backups,releases,cli-distribution}
install -m 0600 deploy/containers/server.env.example /opt/team-synergy/config/server.env
install -m 0600 deploy/containers/api.env.example /opt/team-synergy/config/api.env
openssl rand -hex 32 > /opt/team-synergy/config/db-password
openssl rand -hex 32 > /opt/team-synergy/config/db-admin-password
chown 999:1000 /opt/team-synergy/config/db-password
chown 1000:1000 /opt/team-synergy/config/runtime /opt/team-synergy/cli-distribution
chmod 0440 /opt/team-synergy/config/db-password
chmod 0400 /opt/team-synergy/config/db-admin-password
install -m 0644 deploy/containers/compose.yaml /opt/team-synergy/deploy/compose.yaml
install -m 0644 deploy/containers/init-db.sh /opt/team-synergy/deploy/init-db.sh
install -o root -g root -m 0755 scripts/deploy-linux.sh /usr/local/sbin/tsp-deploy
```

将 `server.env` 的 `TSP_IMAGE_PREFIX` 改为允许的实际小写 GHCR 仓库前缀，路径指向本目录；选定端口、浏览器 Origin 和明确的功能开关。应用密码文件以官方PG bookworm UID999为所有者、Node GID1000为只读组，父配置目录仍仅root可遍历；更换PG发行版须重新核UID。私有运行文件需要被 API UID 1000 读取，目录及文件权限应单独设置，不能通过公开配置目录解决权限问题。CLI 分发依 [CLI 分发规范](45-cli-distribution-device-sessions.md)放入实际安装包与 manifest，静态包文件应可由API读取，空目录不代表已经发布。

迁移现有用户时先恢复到**新的目标库**并校验，再启动 API；不要走空库 bootstrap 后覆盖用户。恢复对象和停止写入点见下一节。`tsp-deploy` 只做当前目标库的部署前备份和受控版本更新，不替代首次完整恢复，也不应在本机业务库执行。

## 在线与离线镜像

本节命令使用首次恢复时安装的 `scripts/deploy-linux.sh`。使用现有独立业务库的生产服务器采用下文的受限 SSH 发布入口。

在线路径为：

```sh
sudo /usr/local/sbin/tsp-deploy deploy FULL_COMMIT_SHA \
  ghcr.io/owner/team-synergy-api@sha256:API_REGISTRY_DIGEST \
  ghcr.io/owner/team-synergy-web@sha256:WEB_REGISTRY_DIGEST \
  ghcr.io/owner/team-synergy-postgres@sha256:PG_REGISTRY_DIGEST
```

服务器须实测能拉取这些层，私包还需服务器专用只读 registry 凭据；入口 `401` 可达不等于层下载可用。部署脚本只接受服务器配置的 namespace、角色和完整 digest，并核对 API／Web 源码标签及 PG16 版本。

若服务器 registry 访问慢，维护者可通过已认证 GitHub CLI 下载**可信 main 准确 SHA** 的构建 artifact，再经 SSH 传入服务器。先核对构建来源、源码 SHA 和所有校验和，再导入：

```sh
cd /private/path/to/verified-bundle
sha256sum --check SHA256SUMS
docker load --input images.tar.gz
docker image inspect sha256:API_IMAGE_ID --format '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
sudo /usr/local/sbin/tsp-deploy deploy-loaded FULL_COMMIT_SHA \
  sha256:API_IMAGE_ID sha256:WEB_IMAGE_ID sha256:PG_IMAGE_ID
```

这里使用 `release.json` 中的 **ImageID**，不是自行 retag 得到的 registry digest。`docker save/load` 不保证保留 `RepoDigests`。离线模式明确不拉镜像，逐项核对本地 ImageID、源码标签和 PG 版本，Compose 固定 `pull_policy: never`。它与在线 registry manifest digest 是两种来源证明，不能互相冒充。首次部署仍须记录实际 smoke，不能只凭 manifest 宣布容器已启动。

## 自动 SSH 部署的配置

初期默认 `TSP_DEPLOY_ENABLED` 未启用：CI 成功只生成／发布镜像并明确报告没有部署服务器。准备完成后，在 `production` Environment 设置专用 `TSP_DEPLOY_HOST/PORT/USER/KEY/KNOWN_HOSTS`，并把 repository variable `TSP_DEPLOY_ENABLED` 设为 `true`。

`TSP_DEPLOY_USER` 使用专用非 root 用户，不能加入 docker 组；不能上传操作者的 root 私钥。仅为这条流水线创建独立密钥，服务器 `authorized_keys` 使用 `restrict,command="sudo -n /usr/local/sbin/tsp-deploy"`。以 `visudo` 校验并安装 `deploy/containers/sudoers.example`，仅保留 `SSH_ORIGINAL_COMMAND`，只允许无额外参数的 root-owned 固定入口。入口再将请求按普通字段解析，拒绝命令注入、错误角色、非允许镜像、错误源码和路径链接；不 `eval` 或 source 远端输入。

`KNOWN_HOSTS` 必须来自已验证的服务器 host key，不能在部署时盲目信任 `ssh-keyscan`，也不能关闭 StrictHostKeyChecking。GitHub Environment 仅允许 main，并按项目制度设置审批。专用密钥仍是部署权限，保存和撤销均应可审计。

### 通过 GitHub Actions 发布到 SWR

本地发布入口使用已登录的 GitHub CLI 和 Node.js 22。它读取远端 `main`，等待同一提交的成功 CI，触发一次 SWR 运行并等待最终结果。

```sh
node scripts/release-production.mjs --preflight
node scripts/release-production.mjs
```

预检会发布并验证 API 与 Web 镜像，再由受限 SSH 账号在生产服务器拉取镜像并检查迁移。生产命令使用同一流程，收到准确提交的预检回执后才切换。SWR 镜像按完整 SHA 打标签，部署参数使用验证过的镜像摘要，业务 PostgreSQL 沿用现有实例。

#### 配置 GitHub 和镜像仓库

1. 设置 repository variable `TSP_SWR_IMAGE_PREFIX`，格式为 `swr.<region>.myhuaweicloud.com/<organization>/<repository-prefix>`。该值必须与服务器私有配置 `swr_image_prefix` 完全一致。发布会分别追加 `-api` 和 `-web`。
2. 在 GitHub Actions 的 secrets 配置 `TSP_SWR_USERNAME` 和 `TSP_SWR_PASSWORD`，仅授权推送上述两个镜像仓库。生产服务器的 SWR 拉取身份保存在本机。
3. 在 `production` Environment 的 secrets 配置 `TSP_SWR_DEPLOY_USER` 和 `TSP_SWR_DEPLOY_KEY`。沿用 `TSP_DEPLOY_HOST`、`TSP_DEPLOY_PORT`、`TSP_DEPLOY_KNOWN_HOSTS`。在专用账号的 `authorized_keys` 中为 SWR 公钥指定 `restrict,command="sudo -n /usr/local/sbin/tsp-deploy codearts-swr"`。按 `deploy/containers/sudoers.example` 授权该账号执行这个固定命令。
4. 安装下文的生产入口后，先执行 `node scripts/release-production.mjs --preflight`。推送、服务器拉取和迁移预演通过后，再将 repository variables `TSP_CONTAINER_REGISTRY` 设为 `swr`、`TSP_DEPLOY_ENABLED` 设为 `true`。选择 SWR 后，本地发布命令触发生产发布，主线 CI 继续自动运行。

#### 在 Linux 服务器安装生产入口

部署入口和迁移工具随 Git 提交版本化。生产机器的容器、Compose、数据库、对外地址、镜像前缀和私有文件路径由 `/etc/team-synergy/production-release.json` 指定。以 `production-release.json.example` 为起点，填写当前生产运行值，保持 `lock_file`、`release_directory` 与现有生产发布入口一致。数据库口令和 SWR 拉取凭据通过 `database_password_file`、`swr_docker_config` 引用，生产 JSON、凭据文件和历史账本映射均留在服务器私有目录。

维护者在服务器上从已核验提交的 root-owned 源码目录执行以下命令。源码目录及其父目录须由 root 管理，且禁止组和其他用户写入。

```sh
sudo mkdir -p -m 0700 /etc/team-synergy
sudo install -o root -g root -m 0600 \
  deploy/containers/production-release.json.example /etc/team-synergy/production-release.next.json
sudoedit /etc/team-synergy/production-release.next.json
sudo install -o root -g root -m 0600 \
  /private/path/to/verified/migration-ledger-exceptions.json /etc/team-synergy/migration-ledger-exceptions.next.json

sudo bash deploy/containers/install-production-release.sh --check \
  /etc/team-synergy/production-release.next.json \
  /etc/team-synergy/migration-ledger-exceptions.next.json
```

历史映射需先与已运行镜像和生产迁移账本核对。确认生产历史没有例外时，映射文件内容可用 `[]`。`--check` 检查配置、文件权限、脚本和待恢复发布状态，无写入操作。用 `sudo sha256sum /usr/local/sbin/tsp-deploy` 核对现有入口的哈希与运维记录一致后，再显式安装。

```sh
expected_sha256='<已核验的原入口 SHA-256>'
sudo bash deploy/containers/install-production-release.sh --install \
  /etc/team-synergy/production-release.next.json \
  /etc/team-synergy/migration-ledger-exceptions.next.json \
  "$expected_sha256"
```

首次安装且入口不存在时，预期哈希参数填写 `absent`。安装复用生产发布锁，有待恢复的发布时停止。成功后保留 root 专用的原文件备份并输出路径。安装操作只更新入口、工具和私有配置。容器切换和数据库迁移由后续发布命令执行。

服务器比对运行镜像、候选镜像和生产账本。候选迁移只能在原历史末尾追加。迁移在恢复到独立容器的数据库中预演，核对预期账本、旧列数据和候选 API 就绪。生产切换先排空在途 Run，再做独立备份，并执行迁移和数据检查。对回填等业务规则，在 `packages/persistence/drizzle/meta/deployment-checks/` 加入与迁移同名的 SQL。检查使用单条只读查询，并应在结果不符合预期时返回 SQL 错误。涉及已有列或数据的重写需要单独评审。

镜像已经发布、SSH 预检或切换失败时，可用 `node scripts/release-production.mjs --resume <run-id>` 续跑原流水线的失败作业，沿用原镜像摘要。服务器有待恢复的迁移时，仅接受同一版本及原备份、镜像和账本。若远端 `main` 已前进，由维护者先核对服务器保留的阶段记录和数据库账本。

## 更新、备份与失败

脚本先拿独占锁、拉取／检查镜像，再停止 API/Web 写入入口，启动健康 PG，生成私有 custom-format dump 及 SHA256，运行独立 migration，再启动新 API/Web，并检查真实 `/api/ready` 与静态入口。成功后才原子更新活动版本。原 API 初始化口令和完整日志不输出到公开 CI。

失败保留日志、备份与阶段记录；有前一版本时只尝试恢复应用镜像，并记录是否健康，仍返回失败。**不会自动恢复数据库。** 新 schema 可能使旧 API 的精确迁移头检查失败，需人工选择已验证的前向修复或停写后恢复备份；不能删除卷、降低 readiness 或把旧镜像启动当作 DB 已回退。回收备份和卷另行管理，更新脚本不自动清理它们。

## HTTP Connector 发布核对

Connector 服务版本来自 API 包，部署提交来自 API 镜像的 `SOURCE_REVISION`。上线后可用已有授权调用 `get_connection_context` 核对服务版本、部署提交和工具目录指纹。跨版本比对时传入 `knownToolsetRevision`，把目录变化与仅更换部署提交区分开。宿主缓存目录时，从宿主重新读取工具列表。

同批升级 API 和 CLI 时，先等待可信 main CI 完成并部署 API/Web，检查两者健康且运行同一个完整提交，核验数据库迁移和已有 OAuth 授权；再从同一个 main 提交运行 `Platform CLI distribution`。核验制品来源、清单中的源码提交，以及六个安装包的大小与 SHA-256 后再切换公开清单。发布后用旧安装目录验收登录、项目绑定、运行中 Run 和回退。

现有业务库的独立部署入口可能只允许迁移指纹相同的应用版本。首次启用 Connector 需要迁移 0065 和 0066。先在恢复的隔离库演练备份、迁移和新版本就绪检查，再安排业务库停写、备份、迁移和 API/Web 联动切换。旧版本的就绪检查绑定原迁移头，业务迁移与切换要在同一发布窗口完成。

在私有 `api.env` 设置 `TSP_REMOTE_MCP_URL=https://<平台地址>/api/mcp`，与 `TSP_WEB_ORIGIN` 同源。部署如果挂载了宿主机 Web 模板，将仓库模板的两个 `/.well-known` OAuth 发现路由合入挂载文件，并复核原有 HTTPS 和 Markdown 路由。公网入口应按验证过的连接来源限流，OAuth 相关访问日志保留路径并省略查询参数。保留应用层限流，代理链未识别真实客户端时会共用配额。

切换后依次检查 HTTPS 和 `/api/ready`、未授权 MCP 的 `401` 与发现元数据，再用测试账号走浏览器登录、同意授权、回跳换令牌、读取项目及撤销。以运行容器的提交标签和实际公网响应确认发布。

## 本次迁移清单与尚需验证事项

只读盘点约为：业务 PG 338MiB，其中代码理解历史约313MiB；Tencent持久数据20MiB；OpenViking22MiB；另有9个现存历史文件和2条本来已缺失的引用。附件、技能版本、项目/账号绑定与任务事实在PG；记忆原文、SQLite/WAL、向量、服务身份并不全在PG dump内。

需冻结写入并记录一致性时间点，使用 PG dump 与 SQLite备份／停机快照，完整迁原文、身份和关联索引；不能在线只复制 `.sqlite` 主文件。恢复后逐项核数量、来源、映射、文件 hash、中文检索和跨项目隔离。本地 Windows `file:` 历史引用必须归档并确定服务器读取方式；原本缺失的2项保留缺失事实，不伪称恢复成功。

Tencent 当前行为包含6个本地源码修改和未发布补丁，需要固定 upstream SHA并版本化审查后的输入；只拉 upstream不能复现。OpenViking源码虽干净，也需要Linux兼容运行时、持久目录与配置。测试集群、原始实验日志、临时worktree和无关模型缓存不作为业务数据迁移。

本地 7.6B Qwen 模型约 4.68GB，目标机器按上文配置在线模型即可。选用 Magpie 时由服务器独立登录并授权所需模型，避免复制本机 OAuth 文件。原有 BGE-M3 为 1024 维、约 1.16GB，恢复已有向量检索时必须保持模型兼容并验证热态内存、延迟和并发，不能静默换嵌入模型。

无域名阶段使用 `ssh -L 18080:127.0.0.1:8088 ...` 后访问 `http://localhost:18080`，`TSP_WEB_ORIGIN` 必须相同。生产 Secure／`__Host-` Cookie、CSRF 保持；用 localhost 区别于原本 `127.0.0.1` 开发站点，避免跨端口旧 Cookie 冲突。浏览器实际登录仍须验收；公网正式服务另配有效域名与 HTTPS。

任务、Run、PR及合入验收按 [任务到 PR 规范](82-agent-task-pr-workflow.md)执行。以上所有阶段边界、未恢复项和容量结果应在平台验收中如实记录。

参考：[Docker Compose 启动顺序](https://docs.docker.com/compose/how-tos/startup-order/)、[pnpm 容器打包](https://pnpm.io/docker)、[GitHub workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run)。
