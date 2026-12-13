# Team Synergy 运维与恢复

## 范围与目标

源码在 `F:\workspace\team-synergy`；service 为运行副本，user-space 为成员工作区，禁止覆盖 user-space。凭据从受控环境注入，不写入命令历史、日志或版本库。

目标：RPO ≤ 24 小时（每天备份，部署前另备份）；RTO ≤ 30 分钟（恢复、版本切换与验证）。本地演练不能代表生产容量，数据增长后重新演练。备份包含项目数据与凭据哈希，目录仅允许运维账号访问，另存加密离机副本；本机默认保留最近 7 份。

## 部署前强制备份

通过受控环境设置 PGHOST、PGPORT、PGUSER、PGPASSWORD、PGDATABASE，以及指向同一个数据库的 TSP_DATABASE_URL，再从源码根目录执行：

```powershell
.\scripts\backup-database.ps1 -BackupDirectory F:\workspace\team-synergy-runtime\backups -Keep 7
.\scripts\deploy-runtime.ps1
```

部署入口先备份成功，再同步/构建/重启并检查 ready 与 Web。脚本使用 PG 环境变量，不在进程参数传递口令。pg_dump 和归档检查成功才清理旧备份。失败必须停止部署，禁止直接绕过备份运行 runtime 同步脚本。

## 容器与迁移

1. 设置 URL 安全的随机 POSTGRES_PASSWORD；存量库先完成备份。
2. `docker compose build`，记录新旧镜像不可变 digest。
3. `docker compose up -d`：migrate 一次性 job 成功后才启动 API；API 设置 `TSP_AUTO_MIGRATE=false`。
4. 检查 `docker compose ps -a`、migrate 退出码与 `/ready`、`/api/ready`；`/health` 仅证明进程存活。
5. 再部署时先停止 API，执行 `docker compose run --rm migrate`，成功后才 `docker compose up -d api web`，禁止多实例自行迁移。

本机可执行 `tsp db:migrate`（源码安装需含 persistence 包与迁移目录），或 `node apps/core-api/dist/migrate.js`；二者复用 persistence 路径规则。首次管理员密码只在 stderr 显示一次，应当场录入秘密管理器。

镜像不含 Codex 程序；系统 Agent 需另行受控安装配置，未配置时报告不可用。认证配置：TSP_AUTH_FAILURE_LIMIT 默认 5，TSP_AUTH_LOCK_SECONDS 默认 900。

## 恢复到空库

停止写入并保留故障库取证。使用上述 PG 环境变量，将 PGDATABASE 指向新建恢复库，不覆盖运行库：

```powershell
createdb team_synergy_restore
$env:PGDATABASE = 'team_synergy_restore'
pg_restore --exit-on-error --no-owner --no-privileges --dbname $env:PGDATABASE <已验证的.dump文件>
```

核对所有 public 表行数、迁移 head/hash、关键审计/项目/任务记录。以备份对应的旧版服务连接恢复库，检查 readiness、登录、任务、文档、CLI；通过后切换入口。成功前不删除原库和原始备份。

## 迁移失败与回滚

migrate 非 0、readiness 失败、迁移 head/hash 不匹配或关键业务失败时，立即停止发布及写入。不重复执行破坏性 DDL，不伪造迁移记录。

- 未提交事务：确认 schema/head 仍兼容旧版后，恢复上一镜像 digest。
- 已提交 DDL 或兼容性未知：将部署前备份恢复到新库，运行对应旧版并验证后切换入口。镜像回滚无法撤销已提交 DDL。
- 新迁移采用 expand/contract：可空扩展、回填、兼容窗口后再收紧或删除；旧实例仍运行时不得删除其依赖列。

## 恢复演练

实际耗时与对账证据记录在 docs/53-remediation-execution.md；必须使用隔离库。


## 批次 D：运维指标与审计出口

`GET /metrics` 返回 Prometheus 文本，必须携带当前有效系统管理员会话（Bearer 或已验证的浏览器 Cookie）。请为采集器使用受控的管理员 Bearer 设备凭据，通过秘密文件注入，不把令牌写进抓取 URL、命令历史或日志。未认证为 401，普通成员为 403。指标标签只含方法、路由模板、状态码和固定状态枚举，不含账号、项目编码、请求参数或 SQL。

指标包括 `tsp_http_requests_total`、`tsp_http_request_duration_seconds`、`tsp_tasks`、`tsp_system_agent_jobs`、`tsp_system_agent_generation_success_ratio`。查询超过 500ms 时日志只包含时长、route/method/request_id，不记录 SQL、参数或数据库异常。`TSP_DB_STATEMENT_TIMEOUT_MS` 默认 30000。0 仅用于受控长迁移或 DDL，不建议关闭在线 API 超时。没有请求上下文的后台查询仅记录时长。

按 API 实例分别抓取 `tsp_db_pool_connections`。`state="total"` 是池内连接总数，`idle` 是空闲数，`active` 是两者之差，`waiting` 是排队等候连接的请求数。`tsp_db_pool_max_connections` 是该池的配置上限。采集这些值直接读取进程内状态，无需额外 SQL。端点的管理员鉴权和业务统计仍需访问数据库，因此数据库饱和时还要检查抓取失败和超时。若等待持续出现，先排查慢查询、长事务和连接归还，再评估是否增加容量。

`TSP_DB_POOL_MAX` 默认为 10，接受无前导零的十进制正整数，配置无效会阻止启动。容器部署可在私有 `api.env` 中设置并重建 API 容器。部署前将峰值同时运行的各 API 实例连接池上限相加，计入滚动发布期间的新旧实例，并为其他进程、迁移和运维预留连接。随附 Compose 中 PostgreSQL 的 `max_connections` 为 40，三个默认实例最多已占 30 个连接。

以已登录的系统管理员在 CLI 执行：

```powershell
tsp audit:export --since 2026-10-23T00:00:00Z > audit.ndjson
```

输出每行一个事件，不混入进度或 envelope；按包含起点的时间过滤，使用固定高水位 ID、升序游标分页，高水位限制新分配 ID，不将跨页读取宣称为数据库事务快照；增量采集应重叠时间窗并按事件 code 去重，以覆盖并发事务的延迟提交。导出返回非 0 表示文件可能不完整，不可当作成功归档。新审计入库及历史事件导出均做凭据字段、Bearer、私钥和带口令 URL 脱敏；未结构化的历史坏 payload 以脱敏占位符表示。导出文件仍含业务审计信息，限制访问与保留期限。可选 webhook 和 OTel 未启用。

## 系统 Agent 临时目录

`TSP_SYSTEM_AGENT_WORKSPACE_ROOT` 必须是独立绝对目录，不能位于源码/服务工作目录内，不能为链接或经过链接祖先。成功、失败、取消与超时均回收子进程并删除工作文件；启动时清理超过 24 小时的已识别目录，跳过仍有活动父/子进程的目录、陌生目录和符号链接。

`TSP_SYSTEM_AGENT_RETAIN_FAILED_RUNS` 为 0..20，默认 0。非 0 时仅保留最近 N 次失败的固定格式 failure.json（失败码和时间），不会保留 prompt、stderr、session、home、workspace 或凭据。关闭 Agent 后仍进行安全的启动清理。

## 管理员初始口令过期后的本机恢复

`TSP_BOOTSTRAP_TTL_MINUTES` 默认 30，范围 1..1440，控制 bootstrap 与本机恢复口令的过期时间；普通新用户的一次性密码策略保持原样。

仅服务器安装提供该命令，需要应用与 persistence 模块及数据库凭据，不经过 HTTP。通过受控环境设置显式 `TSP_DATABASE_URL`，并临时启用 `TSP_ALLOW_LOCAL_ADMIN_RESET=1`：

```powershell
$env:TSP_ALLOW_LOCAL_ADMIN_RESET = '1'
tsp admin:reset-password --account <管理员账号>
Remove-Item Env:TSP_ALLOW_LOCAL_ADMIN_RESET
```

默认仅向真实终端展示随机临时密码一次；重定向日志的自动化必须添加 `--password-stdin`，从秘密管理器的安全管道传入一行 8..128 字符的口令，不能在命令行参数或历史中写口令。stdout 只输出账号、到期时间等非秘密元数据。没有 HTTP 重置入口，也不能用此命令将普通成员提升为管理员。

恢复操作强制下次登录改密，清除账号登录锁和绑定口令，吊销待处理及已批准但未兑换的授权，以及全部设备/会话/租约，并写 `admin.password_reset`。审计明确标明本机数据库操作者、主机和 actor_authenticated=false，不伪装成用户会话操作。恢复过程不需要重启 API；IP 限额仍有效，可等待限额窗口结束后登录。禁止为了演练重置实际运行库账号。

## 迁移准入与手工 DDL

执行 `pnpm migration:check`；CI 同步检查。现有 46 个迁移以 LF 规范化 SHA-256 固化为历史基线，不追溯改写旧 SQL。新增迁移必须登记且时间戳单调递增；禁止同一迁移添加 NOT NULL 列并执行 DROP，禁止事务迁移中使用 CONCURRENTLY。

expand/contract：先新增可空列，分批回填并部署兼容双读/双写，记录验证窗口，再用后续迁移收紧约束，最后独立迁移删除旧列。不可通过更新历史摘要或注释豁免违规新 SQL。

### 从 25a49e5 升级到本轮协作与测试流程

在已有环境执行下列步骤之前，用备份恢复出的隔离库演练迁移与旧版恢复。记录数据库体量、索引耗时、锁等待和可接受的停写窗口。按本手册的部署流程停写并完成备份，再按序使用仓库迁移入口，不要另在运行库手工执行 SQL。

| 迁移 | 兼容范围与复核 |
| --- | --- |
| [0079](../../packages/persistence/drizzle/0079_task_requirement_documents.sql) | 为任务的每项需求增加可空来源版本和部分索引。旧主需求仍可使用任务保存的版本。无法核实的历史附加来源保持为空，不用今天的版本填补。 |
| [0080](../../packages/persistence/drizzle/0080_requirement_revision_titles.sql) | 允许保存各版需求标题。已知的旧当前版在下一次编辑时保留标题。未知历史继续标明缺失。核对一次改名后新旧版本以及已引用版本的展示。 |
| [0081](../../packages/persistence/drizzle/0081_test_result_defect_lookup.sql) | 为有缺陷编号的测试结果建立局部哈希索引。用于按编号等值查询，保留历史长值。核对历史缺陷的关联结果、执行环境和用例版本。 |

0079 与 0081 在事务内正常建索引，建索引期间可能阻塞相关表写入。迁移完成后再启用新版 API、Web 和工具。确认新旧客户端均能读取任务，验证测试结果回链和重复提交处理，再恢复流量。若需回退，先停写并保留失败现场，按上文「迁移失败与回滚」处理。不要直接删除列、重写历史或假定旧写入端也会保存新增字段。

大表索引采用 `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY`；大表重建使用 `REINDEX ... CONCURRENTLY`。这些命令必须放在独立手工 DDL 文件，禁止写入 Drizzle journal（迁移器包事务）。上线前备份，记录数据库/版本、DDL 文件摘要、开始/结束时间、锁/耗时、实际索引状态；在维护窗口单独 psql 自动提交执行，不开启 BEGIN。查询 pg_index 确认 indisvalid/indisready；失败的 INVALID 索引应确认依赖后单独 DROP INDEX CONCURRENTLY，再按运行记录重试。不要伪造 __drizzle_migrations 来标记手工 DDL。

大表 SET NOT NULL、类型转换、表重写或大批 UPDATE 应先做容量和锁时间评估；回填分批提交，使用 NOT VALID/VALIDATE 的适用约束或兼容窗口，statement_timeout 与 lock_timeout 明确设置，超时/异常立即停止发布，按前文恢复流程处置。
## 批次 B：浏览器会话和登录安全

Web 的会话与安装 proof 改放 HttpOnly Cookie，升级后原 localStorage 凭据直接删除，需要重新登录一次。生产使用 `__Host-` Cookie（Secure、SameSite=Lax、Path=/、无 Domain）；开发只允许 Host 和直连客户端均为回环时使用 HTTP。平台不接受从 forwarded 头推导的降级。部署在 HTTPS 网关后时设置 API 的 `TSP_WEB_ORIGIN=https://实际平台域名`（包含非默认端口），保留原始 Host；网关本身设置 HSTS。普通公网 HTTP 不属于支持的浏览器部署方式。

CLI 继续使用 Bearer。浏览器的 CSRF 只存内存，刷新时从 `/auth/web/session` 恢复；跨站 Origin、缺失/伪造/跨会话 CSRF 均拒绝。退出只有服务端吊销并清 Cookie 成功后才切换到登录页；网络失败保留登录界面并提示重试。安装 proof Cookie 退出后保留，以便下次口令登录仍对应同一浏览器设备。

`user.login_failed`、`user.locked`、`user.unlocked` 可通过原审计出口获取。未知账号只进入 `auth_security_events`，不伪造用户主体。锁到期的解锁在下一次密码尝试时懒记录；改密和本机恢复在真实清锁时记录。指标 `login_failures_total{reason="invalid_credentials|locked|rate_limited"}` 是数据库持久观察总量，抓取不会重复累加；不要与“用户输入错误密码次数”混为一谈。

系统管理员可查询 `GET /admin/security/login-events?group_by=ip&since=2026-10-23T00:00:00Z&limit=50`。也支持 group_by=account、until、offset、account_hash/ip_hash；默认最近一天，最大 31 天，limit 1..200、offset 0..100000。返回哈希分组的失败/锁定/解锁数。原 IP/账号不写安全观察表，哈希仍可关联且可能被字典推断，查询权限和导出保留策略应等同安全审计。该接口没有关闭认证、解锁账号或删除安全事实的能力。

## CSP 报告窗口与安全响应头

API 使用 Helmet；Vite dev/preview 和 nginx Web 入口独立设置 nosniff、DENY、no-referrer。HTTP 不发送 HSTS；真正面向用户的 HTTPS 终止层必须发送 `Strict-Transport-Security: max-age=31536000`，不能相信客户端自带的 X-Forwarded-Proto。上线后分别检查页面与 `/api/ready` 的最终外部 HTTPS 响应头。

本批于 2026-10-23 开始报告模式，最早在 2026-10-30 根据真实使用报告复核切换，不自动切换或创建定时任务。基础 `frame-ancestors 'none'; object-src 'none'; base-uri 'none'` 在 Web 立即强制。完整策略的 `Content-Security-Policy-Report-Only` 包含 `/api/security/csp-report`；浏览器原生报告无需 CSRF。服务端每分钟最多记录 120 条固定白名单 directive，不记录 blocked/document URL、源码片段或 Cookie。检测日志 `CSP policy violation`，联系实际流程重新复现，不能把没有日志直接当作全部功能通过。

报告窗口覆盖登录/刷新/改密/退出、任务看板、文档 Markdown/图片、Mermaid/draw.io 编辑与预览、HTML 原型及受沙箱限制的外部 URL 预览，并观察浏览器控制台。真实长期使用无新增违规且关键流程复测通过后，API/Vite 设置 `TSP_CSP_MODE=enforce` 并重启；nginx 将完整策略的响应头名从 Report-Only 改为 Content-Security-Policy，执行 nginx -t 后发布。若强制后出现新违规，回到报告模式定位，保留基础禁止被嵌入的策略。

当前生产 Web 策略保留 unsafe-inline（既有沙箱 HTML 原型需要）以及 HTTPS 外部预览 frame-src，未声称严格 CSP 已完成；后续收紧必须保持 S-08 并重新验证原型。draw.io 仍固定指向 embed.diagrams.net 的独立 origin，不能未经复核改成同源载体。图源会发送到该第三方服务；本批没有改成离线编辑器。

请求体默认 1 MiB，认证 POST 16 KiB，普通交接/需求文档显式 8 MiB，架构文档 24 MiB，原型 30 MiB；既有 intake/testing/skills 的独立限制保留。解析超限统一 HTTP 413 和 request_body_too_large envelope，具体内容验证仍可在更小的领域限制处拒绝。

## 批次 C：只读一致性检查

服务器本机配置显式 TSP_DATABASE_URL 后运行 `tsp db:check-orphans > integrity.json`。命令不通过 HTTP，不自动迁移，也不依赖个人 CLI Bearer。正常 stdout 为 JSON（ok/data），包括 checked_at、duration_ms、relations 和 total_orphans；有违反、连接失败或超时均以非零退出。错误只给稳定码，不输出连接秘密或坏行内容。total_orphans 为规则违反次数，一行可能违反多个规则，不能解释为去重行数。

当前固定关系目录覆盖 bigint 实体父引用、多态审计/所有权/技能作用域，以及跨项目/团队结构一致性；空弱引用允许，项目外部成员与既有技能共享继续按原权限规则。文本 code、不可变 JSON 快照和 manifest 不猜测成 FK；未知非空审计 entity_type 会使巡检失败，先补真实、已核实的类型映射或调查历史记录，不能静默忽略。

在部署前、恢复演练后和日常维护中保存 JSON 并检查退出码；可以交给现有调度/告警系统处理，本批未创建定时任务或向外发送通知。CI 使用有真实关系与任务的专用新库运行正向门禁，并注入真实孤儿验证非零退出，不以空库检查代替。

## 核心外键与时间迁移

0048 先检查存量核心孤儿并添加 NOT VALID 外键，0049 再验证。五条关系为 tasks→features、members→projects、features→projects、runs→tasks、device_sessions→devices，删除均为 RESTRICT。失败后停止部署、核对原始数据；不得为迁移通过删除子项、关闭约束或补造业务父记录。SQL 可幂等重跑并检查约束形状；已有软关系还要继续巡检与应用鉴权。

0050 只扩展 projects.created_at_ts、tasks.created_at_ts、audit_events.timestamp_ts。每次旧字段写入由触发器生成类型化镜像，旧字段读写维持原样，非法日期/相对时间/无限时间/无时区时间被拒绝；纯日期明确作 UTC 零点。迁移失败全部回滚，不清洗或猜测历史时间。

发布展开版后，记录时间、应用版本、三表行数和 `shadow IS DISTINCT FROM tsp_parse_iso8601(original)` 差异数，以及隔离环境中各写入路径的回归结果。镜像列不得为空且差异必须为零；如没有真实用户新写入，明确记录，不能把隔离写入数量当作生产流量。保留备份后再发布单独的切换迁移。收缩将返回规范 UTC ISO 时间字符串；保留微秒，原始文本格式可从收缩前备份恢复。

0051 在维护窗口取得三表排他锁，5 秒内拿不到锁即失败；重查镜像、有限时间范围后才移除旧文本、把影子列切回原字段名，并设置 now()、NOT NULL 和有限时间检查。存量非空库还会核实 0050 的迁移记录来自先前已提交的事务，拒绝把两阶段压到同一事务。旧版部署必须先使用包含 0050、不包含 0051 的已验证版本执行独立迁移并运行、保存验证记录，然后再升级完整版本；不能伪造迁移表来跳过检查。空新库允许一次初始化全部迁移。

切换后检查三列物理类型为 timestamptz、影子列已删除、四项时间索引存在、五条外键仍 convalidated，再执行孤儿巡检和 /ready 检查。API 时间仍为字符串，但时区统一 UTC，至少三位小数且保留已有微秒；客户端不要依赖原始偏移量或原字符串长度。切换失败会回滚迁移事务；成功后如需恢复旧文本应用，应按备份恢复流程停机恢复收缩前备份，不能只回滚旧二进制或临时关闭约束。

本机库仅少量核心记录，事务内回填/建索引在维护窗口执行。大表先在离线副本测耗时，受控分批回填，事务外 CONCURRENTLY 建索引；确认验证窗口后再短锁切换。不要直接在大型在线库复制本机的全表更新步骤。

多客户共库隔离的已确认产品边界见 ADR-0017，表归属、角色/连接池/支持授权和后续子批次见 57 评估。当前应用权限没有变成 RLS；生产数据库层隔离须等相应实现与真实应用角色测试完成后再声明。

## C-04.1：客户映射元数据盘点

在服务器本机使用受控部署/迁移/运维连接配置显式 TSP_DATABASE_URL 后执行 `tsp db:plan-tenants > tenant-plan.json`。它不经 HTTP，不使用个人 Bearer，不自动迁移、创建客户、分配成员或确认技能接收。输出为 JSON；ok/read_complete 仅表示元数据读取成功，status 始终 pending、ownership_complete/ready_for_backfill 始终 false。正常生成待核对报告退出 0，连接、权限、schema、迁移版本、RLS、超量/超时失败退出非零，错误不输出连接串。

当前目录固定覆盖 75 张 public 业务表及审核过的列，必须拥有全表 SELECT；发现 RLS 已启用则拒绝，不读取当前客户可见的局部数据当作全库事实。此入口仅供受控迁移盘点，不是日常平台元数据角色或客户 API 的扩权方式。后续角色/RLS 上线时必须先重审盘点入口，不能给普通应用额外 BYPASSRLS、owner 或全表权限来绕过失败。

查询使用单连接 REPEATABLE READ READ ONLY、9 秒总截止时间、1 秒锁时限、固定 pg_catalog/public/pg_temp 搜索顺序；规划业务 SQL 显式 public 限定，防止同名视图/临时表遮蔽。每类实体/桥上限 5,000 行，超限失败而不截断；share 的版本字段最多读取 64 KiB，超限或非法内容列入待审，不能提升为可执行迁移。

报告不输出账号、姓名、用户 code、正文、路径、alias、凭据、manifest/回执/审计原 JSON；仅输出受限资源公开编码、计数、布尔事实、合法版本与固定原因桶。该报告仍含内部关系元数据，应按迁移材料保管；不要把完整报告发布到客户公共页面。fact_digest 只绑定这些最小事实，不是正文校验或回填批准。JSON 内容、历史回执和冻结技能来源另列 deferred，待专门审查；同团队或不同团队都不直接等于已确认的客户关系。

已确认的客户意向映射见 docs/evidence/c041-customer-mapping-intent.json，客户名“协同示范客户”由用户授权代理命名。它不是 SQL 输入，当前没有 apply 分支；不能将客户归属确认用于自动邀请成员、提升 Owner、接受技能版本或扩大平台正文权限。设计/后续依赖见 58 文档。
