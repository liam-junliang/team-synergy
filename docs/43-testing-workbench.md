# 测试工作台

进入项目后打开「测试」（`/projects/:project_code/testing`）。测试人员、Agent 或 CI 完成测试后，可通过网页、HTTP API 或 `tsp test` 保存结果。

## 选取用例和资料版本

| 页签 | 在这里做什么 |
| --- | --- |
| 测试用例 | 维护前置条件、操作步骤和预期结果，关联模块、需求和测试资料。可按标题、套件或标签定位用例。套件是用例上的分组名，如 `smoke`。 |
| 测试资料 | 按用途选测试说明、脚本、数据、环境或报告。来源可选 Markdown、文件、URL 链接或 Git 仓库。 |
| 执行记录 | 查本次环境、被测版本、执行人和来源，核对各项实际结果、证据及当时使用的版本。 |

在用例或资料中打开「版本记录」。选中历史版本后，测试页地址会保留版本号，刷新或分享链接可打开同一版。窄屏选中后收起侧栏，宽屏可并排对照。版本不存在时选「返回当前版本」，再核对版本记录。要修订，先回到当前版本，选择「编辑当前版本」并填写修改说明。

**用例只关联资料编号，执行记录才固定实际使用的版本。** 复查某次执行时，在「本次使用的资料版本」中展开资料，点「打开资料 r…」。结果卡里的「打开用例 r…」指向实测版本。「查看执行时的用例」可就地核对步骤和预期。用例更新后，旧结果保留原快照并提示已有新版。

「文档」里的「测试资料」系统文件夹只自动收录测试说明（`guide`）和环境资料（`environment`），与测试页共用修订历史。脚本（`script`）、数据（`data`）和报告（`report`）可在「测试资料」查找。任务交付物指向测试资料版本或执行记录时，可从任务详情选择「查看交付原件」。

## 记录一次执行

1. 在用例正文点「记录此版结果」，会带入正在查看的版本，初始结果为「未执行」。要一次记录多个用例，也可从「执行记录」点「记录测试执行」，勾选用例并逐项核对「执行的用例版本」。
2. 填写执行标题、实际测试环境和被测版本或 Build。可关联当前项目的任务。逐项选择未执行、通过、失败、阻塞或已跳过，补充实际结果、备注和报告链接。
3. 在「本次使用的测试资料与报告」勾选实际用过的资料和报告，逐份选择版本。标有「用例所需」的资料必须指定版本。点「选择资料版本」可定位到首个缺项。切换版本或取消用例后，手动选择的资料仍会保留，保存前请去掉本轮没用过的项。
4. 核对后点「保存执行记录」。每次可记录 1 至 500 条用例结果，最多关联 100 份资料。同一次执行中，同一用例和同一资料各只能出现一次。测试执行人由登录会话确定，`source` 表示手工、Agent 或 CI 来源。

**保存后无法改写原始结果。** 复测请新增执行记录。记录通过不会验收或关闭任务，也不会改变缺陷状态。

### 链接和文件

- 资料 URL 和报告链接须为不含账号和密码的 HTTP 或 HTTPS 地址。资料链接最多 4096 个字符。每项结果的报告或截图链接每行一个，最多 30 个，每个不超过 512 个字符。操作栏的「检查资料链接」或「检查报告链接」可定位错误。
- 单个附件上限为 6 MiB。可预览常见位图和部分文本文件。平台保存文件名、媒体类型、大小和 SHA-256，不运行上传的脚本。执行快照只保存文件信息，「下载执行时的文件」会核对对应资料版本和摘要，无法核实时会提示错误，不会下载最新版。

### Git 资料与仓库

新建或编辑测试资料时，选择「Git 仓库」，核对本项目的仓库名和归档标记。「目录或文件」填写仓库内相对路径，如 `tests/e2e`。可附分支或 Tag、运行命令和准备说明。保存资料不会检出代码或执行命令。

- 项目负责人或管理员可在资料表单点「新增代码仓库」，填写仓库名称和 Git 地址。登记成功后回到原草稿并选中新仓库。地址已登记时先查看现有仓库，包括已归档项。需要重新启用时，从「项目」的「项目代码仓库」进入「管理仓库」，选择「启用仓库」。
- 普通成员在仓库列表为空时可点「复制请求」，把含项目链接的请求发给负责人或管理员。对方完成登记后，点「刷新仓库列表」再选择。复制不会代发消息。

资料版本可以暂时只记分支或 Tag。执行记录必须能确定每份 Git 资料使用的 Commit。

| 本次所选 Git 资料 | 保存执行前的处理 |
| --- | --- |
| 每份都已填写「固定 Commit」 | 沿用各自版本里的 Commit。「实际 Commit」可空，不覆盖已固定的值。 |
| 只有一个仓库，部分或全部资料未固定 | 在执行表单填写「实际 Commit」（`commit_sha`），仅补足未固定的快照。 |
| 涉及多个仓库且有资料未固定 | 点「查看未固定的资料」，改选已固定的版本。必要时先为各仓库的资料保存新版本，再记录执行。 |

「固定 Commit」和「实际 Commit」只接受完整的 40 或 64 位十六进制值。操作栏的「检查 Commit」可定位格式错误。执行快照还保存当时登记的仓库地址，之后修改地址不改变历史执行。

## 失败后创建或关联缺陷

在尚未关联的失败结果下点「创建或关联缺陷」。**每条失败结果只能关联一个缺陷，保存后不能更换。**

- **创建缺陷**时核对标题、严重程度和当前项目中未归档的功能。复现步骤、预期、实际结果、被测版本和证据来自这次执行。没有可用功能时，负责人或管理员可点「添加功能并继续」，创建后会带回该功能并保留缺陷草稿。普通成员可「复制请求」发给负责人，待添加后点「刷新功能列表」。
- **关联已有缺陷**时核对编号、状态和发现版本或环境。同名缺陷请按编号区分。选择「已关闭」或「不处理」时，网页要求勾选确认，仅补充历史记录，不会重新打开缺陷。状态已变化时重新选择并确认。功能归档后仍可关联该功能下的已有缺陷。

保存后点结果中的「关联缺陷」查看详情。缺陷页的「关联的测试结果」最多列出最近 10 条失败结果，默认展示最新一条，其余可展开。点一条即定位到原执行的相应用例，并保留整次执行供核对。若指定结果不存在，页面会提示并展示整次执行。旧记录若只在补充说明中写了执行编号，仍需手动查找执行记录。

## 把通过结果整理为项目经验

当前账号有项目写权限且服务已开启经验写入时，打开「执行记录」中的通过结果。只有用例仍为当前版本、恰好一步、实际结果完整且各字段可原样保存时，才会显示「整理为项目经验」。例如，实际结果超过引文上限 600 个字符时，页面不会截取一段替代原文。

1. 点「整理为项目经验」，核对目标项目和结果编号。系统、版本、症状分别取自测试环境、被测版本和用例标题，建议取自操作步骤，观察与原文引用取自实际结果。确认适合项目成员共享后，点「保存到项目经验库」。
2. 如果已有相同条件和建议，且本次证据尚未收录，先对照旧观察与本次提交，再点「确认追加证据」。修订变化时点「核对最新修订」。若条件或建议已变，点「返回草稿」重新核对。
3. 查看回执上的状态、修订号和独立支持证据数。点「查看这条项目经验」可直达对应记录，再点 Agent 中心的「返回项目」可回到本次测试结果。
4. 在当前经验或「历史修订」中点某条证据的「查看测试结果」。页面将定位到那次执行的具体结果。用「查看编号」区分长期不变的经验编号与该次修订编号。个人经验、没有执行编号的旧记录和当前不可核实的来源没有原件链接。

测试和协作采纳的回执都按项目与经验编号定位，即使该条不在列表首页也能打开。链接无效或记录不可读时不会改选第一条，可点「返回经验列表」重新选择。切换项目或转到个人经验时会清除原选择。

未关联任务的通过结果可作为线索，同一任务的多次执行最多算一份独立支持。经验在复核期内获得至少两份独立支持且无待复核问题时，才会标为「已验证经验」。出现分歧、反证或超过复核期时需复核。

暂停经验推荐期间，成员仍可查看已保存记录。推荐开启时，下一位 Agent 可用 `recall_experiences`，指定当前项目、`scope=project` 和相同的系统、版本、症状，核对状态和原始证据后再使用。

## 权限和并发修改

有项目读取权限的成员可查历史，Viewer 只读。Member、Admin、Owner 可创建用例、资料和执行记录，处理失败结果。已有用例和资料由仍有写权限的作者或项目负责人、管理员修订。项目归档后禁止写入。详见[团队与项目权限](42-team-project-permissions.md)。

编辑用例、资料或仓库时，若已有他人保存的新版，网页会保留当前草稿。按提示重新同步、核对差异并合并后再保存。失去写权限时表单会关闭。测试说明中只写配置与凭据的获取方式，避免提交密码、令牌或生产数据。

## CLI 工作流

先登录并确认当前目录绑定的项目。创建、列表、搜索和记录执行也可用 `--project PROJECT_CODE` 指定项目。把示例中的大写占位符和版本号替换为真实值。命令成功时从 `data` 取值，失败时查看 `error.code` 和 `error.message`。

### 查找与读取

```sh
tsp test case list --suite login-regression --method manual
tsp test case search "登录" --requirement REQUIREMENT_CODE
tsp test case show CASE_CODE --revision 1
tsp test asset list --purpose script --kind git
tsp test asset search "登录"
tsp test asset show ASSET_CODE --revision 2
tsp test execution list --query "build-42"
tsp test execution show EXECUTION_CODE
```

用例和资料的 `show` 省略 `--revision` 时读取当前版本。`tsp docs show ASSET_CODE` 的 `testing_asset` 包含资料详情，`--output` 仅导出当前 Markdown 说明。要下载历史附件或 Markdown 正文，使用下面的命令。

```sh
tsp test asset download ASSET_CODE --revision 2 --output ./fixtures.json
```

附件下载前校验大小和 SHA-256。默认拒绝覆盖已有文件，确认覆盖普通文件时加 `--force`。Git 和 URL 来源请用 `show` 查阅。

### 保存资料和用例

创建资料时，`--file`、`--url`、`--git-file` 三选一。`--input asset.json` 可提供其他字段，命令行参数优先。`.md` 和 `.markdown` 默认作为正文，其他文件默认作为附件。可用 `--kind file` 把 Markdown 作为附件，`--mime` 指定媒体类型。

```sh
tsp test asset create --title "登录测试数据" --purpose data --file fixtures.json
```

记下返回的资料编号 `code`。更新这份资料前，用 `show` 核对 `current_revision`。

```sh
tsp test asset revise ASSET_CODE --base-revision 1 --change "更新测试数据" --file fixtures-v2.json
```

将用例写入 `login-case.json`。用刚才的资料编号替换 `asset_codes` 中的 `ASSET_CODE`，无关联资料时用空数组。

```json
{
  "title": "错误密码登录提示",
  "priority": "high",
  "method": "manual",
  "suite": "login-regression",
  "tags": ["login", "smoke"],
  "preconditions": "隔离测试账号已创建，浏览器已退出登录",
  "steps": [
    { "action": "输入测试账号和错误密码并提交", "expected": "显示登录失败提示，保留账号输入" }
  ],
  "asset_codes": ["ASSET_CODE"]
}
```

```sh
tsp test case create --file login-case.json --project PROJECT_CODE
```

修订时把修改字段写入 `case-patch.json`，数组要提供完整新值。`--notes-file notes.md` 可导入 Markdown 说明。

```sh
tsp test case revise CASE_CODE --file case-patch.json --base-revision 1 --change "补充前置条件"
```

### 引用 Git 资料

若要登记 Git 来源，可将下列字段写入 `git-source.json`。示例未固定 Commit，记录执行时按上文的仓库规则补齐。

```json
{
  "repository_code": "REPOSITORY_CODE",
  "path": "tests/e2e",
  "ref": "main",
  "commit": "",
  "command": "pnpm test:e2e",
  "setup": "按环境说明准备隔离测试账号"
}
```

```sh
tsp test asset create --title "Web E2E 仓库入口" --purpose script --git-file git-source.json
```

### 记录执行与关联缺陷

将本轮实测写入 `execution.json`。示例使用第 1 版用例和第 2 版测试数据。`asset_refs` 须覆盖所选用例版本引用的全部资料。`source` 可选 `manual`、`agent`、`ci`，逐项结果可选 `not_run`、`pass`、`fail`、`blocked`、`skipped`。

```json
{
  "title": "登录回归 · build-42",
  "environment": "staging / Chrome / 隔离测试数据集",
  "tested_version": "build-42",
  "source": "manual",
  "asset_refs": [{ "asset_code": "ASSET_CODE", "revision": 2 }],
  "results": [{
    "case_code": "CASE_CODE",
    "case_revision": 1,
    "result": "fail",
    "actual_result": "错误密码返回 500，页面没有反馈",
    "notes": "相同输入复现两次",
    "report_urls": ["https://ci.example.com/build/42/report"]
  }]
}
```

```sh
tsp test execution record --file execution.json
```

从返回值取执行编号 `code` 和失败项的 `results[].result_code`。**同一结果只选下面一种操作。**

新建缺陷时指定功能、标题和严重程度（`critical`、`high`、`medium` 或 `low`）。

```sh
tsp test execution defect EXECUTION_CODE RESULT_CODE --feature FEATURE_CODE --title "错误密码触发 500" --severity high
```

关联已有缺陷时，先核对目标状态与发现版本。当前 CLI 仅提交缺陷编码。若要让服务端同时检查所选状态，请用网页或 HTTP 接口。

```sh
tsp test execution defect EXECUTION_CODE RESULT_CODE --defect DEFECT_CODE
```

## HTTP 接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET/POST /projects/:project_code/test-cases` | 搜索用例 / 创建用例 |
| `GET/PATCH /test-cases/:code` | 读取版本 / 修订用例 |
| `GET/POST /projects/:project_code/test-assets` | 搜索资料 / 创建资料 |
| `GET/PATCH /test-assets/:code` | 读取版本 / 修订资料 |
| `GET/POST /projects/:project_code/test-executions` | 执行索引 / 记录执行 |
| `GET /test-executions/:code` | 读取固定快照、结果和证据 |
| `POST /test-executions/:code/results/:result_code/defect` | 从失败结果创建或关联缺陷 |
| `GET /projects/:project_code/defects/:defect_code/test-results` | 读取最近的关联结果，`has_more` 表示还有更早的记录 |
| `GET/POST /projects/:project_code/repositories` | 查询 / 登记项目仓库 |
| `PATCH /repositories/:repository_code` | 修改、归档或启用仓库 |

### 遇到冲突时

- **修订用例或资料**时，将读取到的 `current_revision` 作为 `base_revision`，附上 `change_summary`。收到 `409 testing_revision_conflict` 后重新读取当前版本，合并再提交。
- **关联已有缺陷**时，建议传入选中时的状态，例如 `{"defect_code":"DEFECT_CODE","expected_defect_status":"closed"}`。服务端先核对同一项目，再检查状态。状态已变返回 `409 testing_defect_changed`。旧客户端可省略 `expected_defect_status`，新建缺陷时不能传。重复关联同一缺陷返回已保存的结果，改绑返回 `409 testing_defect_conflict`。若新建时收到 `409 defect_feature_archived`，请重选未归档的功能。
- **登记项目仓库**时，同一项目重复登记相同地址会返回 `repository_remote_duplicate`。修改、归档或启用时，仅发送变更字段，并将读取到的 `updated_at` 原样传为 `expected_updated_at`。省略该可选字段时不校验版本，未提交的字段保留服务端当前值。收到 `409 repository_revision_conflict` 后刷新列表，核对地址、分支和归档状态再提交。
