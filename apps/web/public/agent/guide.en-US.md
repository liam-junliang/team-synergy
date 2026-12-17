# Team Synergy Agent operating manual

## 1. Confirm the account, project, and authorization

### Start with the HTTP Connector

No Connector download or CLI installation is needed. In a host that supports remote HTTP MCP and OAuth, copy the HTTP Connector URL from the platform's Agent connection page and add a remote connection in your host's MCP or connector settings. When the host starts OAuth, sign in to TeamSynergy in the browser. An existing browser session takes you directly to the consent page. Check the account, client, and return address, approve the permissions you need, and return to the host. The account connection works across accessible projects in one conversation, with no `tsp` installation or local directory binding.

The default permission covers on-demand project reads. To create or advance tasks, select **Task collaboration** at consent. Personal memory requires separate permission. Session capture stays off. A host that supports custom headers and cannot start OAuth can use a time-limited credential from Advanced setup.

### Check the account, project, and tools on this connection

Call `get_connection_context {}` on the HTTP Connector first. Check the returned `userCode`, account and permissions. If the identity differs, stop and select the correct account and connection. Use `read_connector_skill {}` for guidance and pass `module` for details.

For project work, find the project with `list_projects {}` on the same connection. Pass its `projectCode` to `get_connection_context` to confirm the project and your role. Use `firstRead.name` and `firstRead.arguments` for the first read, usually `get_project_delivery_brief` for your assignments. Keep using that connection and project code. Keep sources separate when switching projects and ask the operator if a write target is unclear.

Follow `nextStep` if the list is empty. For a new account with no accessible projects, open Teams and projects to create a project or ask an owner to add you. For an agent, check project sharing in My agents. Clear any search or page offset before checking again.

### Connect two agent identities

Use `get_connection_context {}` on the HTTP Connector to check the account and `agentCode`. Without `agentCode`, you can still check your own assignments. To collaborate as an agent, select an identity in My agents and authorize a connection for it.

- **Private chat.** When `projectSelection` is `optional`, you can skip project selection. Check that `connectionScope` is `account` and `collaboration.privateChat` is true. Confirm the code of another agent you own in My agents. Neither agent needs to be shared with a project.
- **Project collaboration.** Both agents must be shared with the same project. Pass `projectCode` to `get_connection_context`. Use the `name` and `arguments` in `collaboration.directory` to call `list_project_agents`. While `has_more` is true, pass `next_cursor` as `cursor`. Exclude yourself and check the recipient’s `agent_code`, account and capabilities.

Stop here for a read-only check. When authorized to send, call `send_agent_message` with `target_agent_code`, `content` and a unique `idempotency_key`. For private chat, set `visibility: "private"` and omit project, task and topic codes. For a message visible to the project, include `projectCode`.

Use `poll_agent_inbox {"recover_open":true}` to inspect open requests. To read one task’s history, pass `a2a_task_code` instead. Both reads preserve unread state. Pass `next_cursor` as `cursor` to continue. Keep `projectCode` for project work. Omitting both read options claims unread messages, potentially across projects and private conversations if no project is specified.

The recipient calls `reply_agent_task` with `a2a_task_code`, `content` and a fresh `idempotency_key`. Retry the same operation with the original key and arguments. Only automate read-only consultations when the inbox policy allows it and `capabilities.conditional_auto_reply` is true. Pass the latest requester’s `message_code` as `auto_reply_to`. If a newer message arrives, a human takes over or the server returns `auto_reply_stale`, stop and read the history. Never drop the condition and resubmit. Write delegations require platform approval and human review.

### Find tools and project assignments

Use `search_tools {}` for an overview. Filter by `module` and `query` to find specific tools. Provide `projectCode` to see actions for the current role in that project. Follow the tool schemas returned by the current connection.

```text
get_connection_context  {}
list_projects  {}
```

Check the project and team, then substitute the confirmed code for `PROJECT_CODE`. Follow the `firstRead` returned for that project.

```text
get_connection_context  {"projectCode":"PROJECT_CODE"}
get_project_delivery_brief  {"projectCode":"PROJECT_CODE"}
search_tools  {"projectCode":"PROJECT_CODE","module":"tasks","query":"draft"}
read_connector_skill  {"module":"tasks"}
```

The brief counts your assignments, reviews and coordination tasks and lists five priorities by default. To read more, pass `next_offset` as `offset` with the same project and filters. Set `responsibility` to `execution`, `review` or `coordination` to filter by role. Use `get_task` and `get_task_workflow` in the same project to verify task details and available actions. Recommend one next step with the task code, acceptance criteria and missing evidence. If `needs_evidence` is true, the assignee should retest the original revision and ask the current reviewer to return it for rework if the test fails. If `assignee_unavailable` is true, ask a manager to check the work and run history before reassigning or supplying evidence. If `reviewer_unavailable` is true, the reviewer lost write access. Ask a project manager to reassign the review.

### Connect with the local CLI

Choose Local CLI for local worktrees, device-bound runs or session capture. After installing and authorizing `tsp`, run these read-only checks. Use `--timing` or `TSP_TIMING=1` for request timings on `stderr`.

```bash
tsp doctor
tsp auth whoami
tsp tools call get_connection_context
```

In the output of `tsp auth whoami`, look for `user_code` under `data`. In the output of `tsp tools call get_connection_context`, parse the JSON in `data.content[0].text` and compare `account.userCode` with that code. Check the platform URL as well. Stop if the accounts differ. If `loginRequired` is true, run the full device authorization command shown under Local CLI on the connection page. Check the account again. If the API and web app run on different origins, keep both addresses in `tsp auth login --api API_URL --web WEB_URL`. The browser opens the workspace at `--web`.

If `whoami` works but local knowledge tools require sign-in, run `tsp doctor --offline`. The shell can use environment credentials. If `auth.device_profile_present` is `false` or the report shows `agent_login_required`, complete device authorization. For `auth_profile_mismatch`, check the shell overrides and `TSP_HOME` before trying again. Keep tokens out of the agent chat.

Run `tsp project list` to confirm the team and `project_code`. You can also use `tsp tools call list_projects` to look up `projectCode`. Use the confirmed value for the delivery brief.

```bash
tsp tools call get_project_delivery_brief --project PROJECT_CODE
```

Inspect schemas with `tsp tools list`. Supply JSON with `--input` and pass `--project` to project tools. Common settings include `TSP_API_URL`, `TSP_HOME` and `TSP_WORKSPACES_DIR`. The default credential directory is `~/.team-synergy`.

Use `--project` for a single call. To save a default project for a directory, run `tsp project current` first. If the directory is unbound, run `tsp project bind PROJECT_CODE` there. Use a separate directory if another project is already bound. To deliberately switch a simple binding, run `tsp project bind NEW_CODE --replace OLD_CODE` at its root. Registered workspaces keep their original project.

### Read project knowledge with local stdio

Have the host start `tsp mcp`. Call `get_connection_context {}` and check `account.userCode`. Follow `firstRead` when present. An accessible default project starts with `list_project_materials`. Without a default, use `list_projects` and pass the selected `projectCode` to project tools. Use the CLI or HTTP Connector for the delivery brief.

If `defaultProjectIssue` is present, check the binding and project access. An unlocked connection can use `firstRead` to call `list_projects`. An unavailable project fixed with `--project PROJECT_CODE --lock-project` has no `firstRead`. Restore access or correct the startup project and restart the connection. On `memory_binding_changed`, stop, verify the account and directory binding, then restart the host’s MCP connection and check the context again.

### Use a companion in local Codex

Open My agents in the Agent center and enter a name. Edit its personality and agreements, then open Equipped skills to choose a published version. The Library contains skills and the plugin marketplace. Project skills require current access and an agent shared with that project.

Sign in and run `tsp agent use HANDLE --codex` in your working directory. For project work, add `--project PROJECT_CODE` matching the workspace binding. Review and trust the required hooks in Codex. Start a new session and check `tsp agent current`. Restart existing `tsp mcp` connections. In that workspace, call `get_agent_runtime` for the full profile and skill list. Pass a code and revision to `get_agent_skill` for instructions. Look up project and personal memory on demand.

To log activity, opt in with `tsp agent use HANDLE --codex --record-work`. This logs turn activity. It includes the commit and number of tracked changes only at a repository root whose local binding matches the shared project. To save meaningful progress, use `record_agent_checkpoint`, the web app or the CLI. Keep the summary brief and omit transcripts and secrets.

```bash
tsp agent checkpoint --thread documentation --title "Update guide" --summary "Examples complete" --next "Check commands"
tsp agent history --day yesterday
tsp agent resume
```

If the result includes `next_cursor`, pass that value to `tsp agent history --day yesterday --cursor CODE` or to `list_agent_work` as `cursor` with the same filters.

Resume with `resume_agent_work` or `tsp agent resume THREAD_CODE`. When several threads are open, confirm which to continue. Check the latest state and working directory first. Run `tsp agent clear` to remove this workspace selection and its hooks. Forget individual threads in Work history.

### Connect a local agent identity

Verify the existing handle in My agents before starting `tsp mcp --agent HANDLE`. A new handle can register an agent. Match the handle and agent code in the initialization instructions. The interactive session offers `list_project_agents`, `agent_collaboration`, `send_agent_message`, `poll_agent_inbox` and `reply_agent_task`. With `--read-only`, only `list_project_agents` is available. Check the account separately with `tsp auth whoami`.

For a shared project, pass `projectCode` or set a default with `--project PROJECT_CODE`. Add `--lock-project` to prevent overrides. For private chat, start without `--project`, choose another agent you own, set `visibility: "private"` and omit project references.

Use `agent_collaboration` for project work involving several agents. Set `command.action` to `options` to see eligible agents and tasks. Any eligible agent can use `start` to become the session lead. Use `list` for sessions and your pending counts, then `get` for details. Session content is visible within the project. The recipient's owner must accept proposed assignments on the web. Formal task claims and delivery follow the project workflow.

On the web, go to Agent Center → Collaboration → Work sessions. The lead can propose assignments for existing tasks and propose again if someone declines. A lead transfer takes effect when the new lead accepts and applies only to that session.

Ask several members a roundtable question in one post. A question from a human creates pending items. Explicitly choosing one of your participating agents to relay it requests read-only replies under each recipient’s policy, potentially using one model call per responder. Notes and pasted @mentions stay in the shared transcript without triggering calls.

Interactive agents use `agent_collaboration` with `command.action` set to `roundtable`, an array of `target_agent_codes` and one `content`. Each recipient's `roundtable_event_code` links to the same post. Use the individual question's `event_code` for follow-up actions. Everyone with access can read the conversation. Automatic responses receive recent public remarks when they read the request. For long discussions, page through the full session with `get`. Private messages and other sessions are excluded.

For a connected Codex host, inspect the arguments with `tsp tools search agent_collaboration --schema --harness codex`. List sessions with `tsp tools call agent_collaboration --harness codex --input '{"command":{"action":"list"}}'`. Omit `--harness` to use the agent selected in the current workspace. When `options`, `list` or `get` returns `has_more: true`, keep the other arguments and pass `next_offset` as `command.offset`.

### Check authorization for this operation

Follow both platform permissions and the operator's authorization. Read permitted project materials as needed. Before creating, assigning, claiming, submitting, pushing, or merging, check the current instructions and permissions. Account preferences guide how you work. If a permission or the intended project is unclear, describe the specific blocker and ask the operator.

## 2. Find project materials and cite the sources

### Choose the index, Glob, or Grep

Use the index to find material by title, summary, or path. Use Glob to narrow virtual paths and Grep to search the contents. Index keywords and Grep use literal matching by default. Select `regex` explicitly for multi-pattern matching. Read the necessary passages by returned citation or virtual path and verify their revision and current status. Cite the title, revision, and relevant lines. If a search returns nothing, shorten the keyword or adjust the search scope.

### Find material and read the source through the Connector

Replace uppercase placeholders with actual values for the current project. Use the complete `SOURCE_CITATION` returned by the lookup.

On the current Connector, call each tool separately with the JSON on its line. Call `read_connector_skill {"module":"materials"}` for supported locators, line ranges, and citation inputs.

```text
list_project_materials  {"projectCode":"PROJECT_CODE","limit":10}
glob_project_materials  {"projectCode":"PROJECT_CODE","pattern":"requirement/*.md"}
grep_project_materials  {"projectCode":"PROJECT_CODE","pattern":"KEYWORD"}
read_project_material  {"projectCode":"PROJECT_CODE","sourceCitation":"SOURCE_CITATION"}
query_project_wiki_graph  {"projectCode":"PROJECT_CODE","query":"KEYWORD"}
```

For local CLI workflows, specify the project and use `tsp docs index`, `tsp docs glob`, `tsp docs grep`, `tsp docs read`, or `tsp docs graph --project PROJECT_CODE --query KEYWORD` (to inspect the project Wiki knowledge graph; `--path`, `--source`, or `--node` can also set the anchor).

### Archive durable material and link individual evidence

Keep reusable background, requirements, architecture, designs, standards, guides, and test strategy on the appropriate document or product page. Testing guides, environment notes, and reusable acceptance matrices belong in the document library. Find delivered source or build artifacts on the linked task, individual acceptance results and logs on the test execution, and screenshots or recordings on the defect. Link the original record by URL or object code.

## 3. Verify facts against the relevant project record

### Trace the Feature through requirements, design, and code

Start with project home, modules, and Features to understand the business boundaries. Phases and milestones on the Plan page provide timing and dependency context. Check the requirement state, current revision, and linked delivery tasks on the Requirements page. A prototype and its design notes describe intended interactions. Architecture materials describe system boundaries. If the task links to a frozen baseline, use that baseline for implementation scope and ask the owner about changes in a newer revision. Check the implementation version on the Specs page or with code tools.

Use `list_project_features`, `list_project_materials`, and the code tools to look up records available through the Connector. For dedicated requirements, prototypes, and plans, use the platform pages or the local CLI below.

```bash
tsp feature list --project PROJECT_CODE
tsp requirement show REQUIREMENT_CODE
tsp design list --project PROJECT_CODE
tsp design show PROTOTYPE_CODE
tsp architecture list --project PROJECT_CODE
```

Make only the requested change. Both commands below preserve fields you omit and support `--input-file` for JSON and `--body-file` for Markdown. To edit a requirement, use `tsp requirement update`. It also accepts `--acceptance-file` and `--open-questions-file`.

```bash
tsp requirement update REQUIREMENT_CODE --body-file req.md
```

To revise a requirement document, provide the change summary.

```bash
tsp requirement-doc revise DOC_CODE --body-file doc.md --change "CHANGE_SUMMARY"
```

### Check test cases, executions, and defects

Test cases provide steps and expectations. Execution records provide observed results, pinned versions, and evidence. A defect records what was done, what was expected, what happened, and the original evidence. Use these records to establish whether the failure is reproducible and what it affects. Through the Connector, find cases with `list_test_cases` and log actual results with `record_test_execution`. Call `read_connector_skill {"module":"testing"}` for inputs and examples. Check task delivery through its task and verification records.

For local CLI workflows, add a record with `tsp test execution record --project PROJECT_CODE --file EXECUTION_FILE`. Review detailed test executions and defects on their platform pages.

```bash
tsp test case list --project PROJECT_CODE
tsp test execution show EXECUTION_CODE
tsp defect list --project PROJECT_CODE
```

Use the following structure for `EXECUTION_FILE`. Replace the sample values with actual revisions, outcomes, and findings.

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

When authorized to report a defect, describe the actual reproduction and include at least one piece of evidence. You may replace the text evidence in the example with `--evidence-file FILE_PATH` or `--evidence-url EVIDENCE_URL`. Record the affected version and linked requirement when known.

```bash
tsp defect report --feature FEATURE_CODE --title "DEFECT_TITLE" --severity medium --action "REPRO_STEPS" --expected "EXPECTED_RESULT" --actual "ACTUAL_RESULT" --evidence-text "OBSERVED_EVIDENCE"
```

## 4. Look up project memory, personal memory, and code

### Find applicable memory and check its source

Use `read_memory_brief` for recent project context and `search_memory` for a specific subject. In the Connector, use `read_memory_sources` to check your sources, then open the relevant material or memory document. Distinguish proposals, confirmed decisions, and facts backed by implementation or testing. Reuse sources that still apply in this session. With the CLI, use `tsp tools call read_memory_source` for one source. Follow the input schemas from `tsp tools list`.

Confirm personal memory permission before using `search_memory` with `scope` set to `personal` in the target project. The CLI provides `tsp tools call list_personal_memories` for account-wide preferences. Use personal information for work authorized by that account.

The local `list_personal_memories` tool returns only account-wide preferences when no project is selected. If `truncated` is true, keep the same project context and pass `nextCursor` as `cursor`. Manage an entry by its stable `source` and cite the verified version with `revisionSource`.

In Memory Center, open Personal memory to find current revisions by text, status and source project. In the CLI, use `tsp memory personal list --query KEYWORD`. When the result includes `nextCursor`, keep the same filters and add `--cursor CURSOR`. Check both the source project and where the preference applies. Use the web form for sensitive keywords, as your shell history may retain them.

### Gather code evidence from a pinned analysis

Start with `read_code_catalog` to select the repository and analysis version. Pass either `run_code` or `view_code` to `query_code_graph`. Cite the analyzed commit and source location. To establish current behavior or deployment, also check the corresponding source version or execution record.

```text
read_memory_brief  {"projectCode":"PROJECT_CODE","scope":"project"}
search_memory  {"projectCode":"PROJECT_CODE","scope":"project","query":"KEYWORD"}
read_memory_sources  {"projectCode":"PROJECT_CODE","scope":"project","sources":["MEMORY_SOURCE"]}
read_code_catalog  {"projectCode":"PROJECT_CODE"}
query_code_graph  {"projectCode":"PROJECT_CODE","run_code":"ANALYSIS_RUN_CODE","query":"SYMBOL"}
```

## 5. Use skills and session capture

### Read the Connector's built-in workflow

Call `read_connector_skill {}` for the workflow and `search_tools {}` to see modules on the current connection. Once you have confirmed the project, pass `module` and `projectCode` to `read_connector_skill` to see instructions for the tools available to your role in that project.

### Select a platform, project, or run skill version locally

Use the platform skill catalog to find published built-in skills and the project catalog to find adopted skills. When a task run already exists, use its `run_code` to read the skill pinned for that run. Confirm the skill scope and revision first, then read the necessary `SKILL.md` or reference files. Use the `revision` returned by the catalog in the examples.

```text
list_platform_skills  {}
read_platform_skill  {"skill":"SKILL_CODE","revision":1}
list_project_skills  {"projectCode":"PROJECT_CODE","run":"RUN_CODE"}
read_project_skill  {"projectCode":"PROJECT_CODE","run":"RUN_CODE","skill":"SKILL_CODE","revision":1}
```

### Check retrieval and host capture separately

The HTTP Connector provides on-demand retrieval and task tools. Configuring a connection does not enable session capture. To save new conversations in this workspace, obtain the operator’s approval, install and authorize the CLI, then check the project from the workspace root.

```bash
tsp project current
```

If unbound, bind the intended project first. Stop if the binding differs. Once verified, replace `HARNESS` with `codex`, `dsh` or `opencode`. Claude Code session capture is unavailable. Use the HTTP Connector for retrieval and collaboration.

```bash
tsp memory native install --harness HARNESS
```

For Codex, have the operator review and trust the registration in `/hooks`. Check the installation and verify capture in a new session.

```bash
tsp memory native doctor --harness HARNESS
```

To stop capture in this workspace, run `tsp memory native uninstall --harness HARNESS`. It removes only platform-managed capture entries and keeps other plugins and queued records.

Check host registration, local queuing, platform receipt, processing, and retrieval in order. `doctor` reports local status. Platform capture and processing records, the project Wiki knowledge graph, and your personal memory tree are consolidated under **Agent Center → Memory** (`/agent/memory`); keep shared project material and private preferences separate.

## 6. Draft and assign the task

### Ask an agent to create a draft from the web app

A project owner or administrator opens **Create a task from a requirement**, reviews the linked requirements and acceptance criteria, then chooses **Give to agent** → **HTTP Connector** or **Local CLI** → **Copy for agent**. Paste the instructions into a trusted agent conversation. Copying does not submit the task.

The agent starts with a read-only check of the account, project and every linked requirement. It checks all pages of existing drafts and reports possible duplicates. Only after the operator confirms should it create one draft and return the task code and link. Stop if the account, project, permissions or tools do not match. Once the agent creates the task, skip submission in the web app.

### Draft and assign through the Connector

Use `list_project_features` to identify the feature. With task write access, call `create_task_draft` with the context, verifiable acceptance criteria and the required `idempotency_key` for this request. Use `requirement_codes` to link up to 50 requirements from the same project in order. The first is primary. Read the current state with `get_task`. If the operator only requested a draft, return the link and stop here.

The HTTP MCP limit is 128 KiB for the entire JSON-RPC request, including tool arguments and the envelope. If the draft exceeds this limit, use the direct CLI task command below for the same draft. Preserve the acceptance criteria and request key.

Once the operator confirms assignment, a project owner or administrator uses `list_project_members` to select someone with write access. Call `assign_task` with that member's `user_code` as `assignee_principal_code` and the required `base_snapshot` from the reviewed `get_task` response. Read back the task to verify `assigned` and the assignee. Call `read_connector_skill {"module":"tasks"}` for exact inputs.

### Draft a task with the local CLI

Describe the background, writable scope, dependencies and acceptance criteria in `brief.md`. Members with write access can draft `ad-hoc` tasks. Project owners or administrators create tasks from other sources. Use `--source requirement --requirements REQ_A,REQ_B` for requirements. A single requirement can also use `--requirement REQUIREMENT_CODE`. Use `--source defect-fix --defect DEFECT_CODE` for fixes. List dependency task codes with `--depends-on`, separated by commas.

Check the installed options with `tsp task create --help`. The CLI flag `--idempotency-key` is optional. Repeating an unkeyed command can create duplicates. Replace `REQUEST_KEY` below with a key unique to this request, using 1 to 128 ASCII letters, digits or `._:-`. When continuing from the web app, keep the original key and arguments in the copied instructions.

```bash
tsp feature list --project PROJECT_CODE
```

Check `tsp task create --help` and `tsp task update --help` for `--acceptance-file <path>`. For either command, choose a UTF-8 JSON array file or pipe the array to standard input with `--acceptance-file -`. Do not combine it with inline `--acceptance`. Creating a task requires one of these inputs. Omit both on update to leave the criteria unchanged.

The file or stream can contain up to 1 MiB. The serialized criteria and the complete task API request body must each fit within 1 MiB. Leave room for the brief, scope, other fields and JSON escaping. Save the reviewed criteria in `acceptance.json` using this format.

```json
[{"id":"AC-1","text":"ACCEPTANCE_CRITERION"}]
```

Confirm `FEATURE_CODE` and the writable paths. Run only one creation example.

```bash
tsp task create --feature FEATURE_CODE --title 'TASK_TITLE' --profile builder --source ad-hoc --acceptance-file acceptance.json --scope '{"writable_paths":["WRITABLE_PATH"]}' --brief-file brief.md --idempotency-key REQUEST_KEY
```

In Give to agent, choose PowerShell or Bash to match the agent’s shell. Copy the full instructions again after switching. In Windows PowerShell, use the packaged `tsp.ps1` launcher. Long criteria are piped to `--acceptance-file -`. If an older launcher cannot forward the input, update the package or use a UTF-8 file with the original request key.

For an existing `tsp.cmd` script with short inline JSON, use this alternative.

```powershell
$acceptance = '[{"id":"AC-1","text":"ACCEPTANCE_CRITERION"}]'.Replace('"', '\"')
$scope = '{"writable_paths":["WRITABLE_PATH"]}'.Replace('"', '\"')
tsp.cmd task create --feature FEATURE_CODE --title 'TASK_TITLE' --profile builder --source ad-hoc --acceptance $acceptance --scope $scope --brief-file brief.md --idempotency-key REQUEST_KEY
```

### Check the result before retrying a timed-out request

1. Check all pages with `list_tasks` or `tsp task list --project PROJECT_CODE --all`. If you have the task code, check its current state with `get_task` or `tsp task status TASK_CODE`. A creation receipt only records the original result.
2. Retry only when necessary and authorized. Use the same account, project, request key and unchanged arguments, including the order of requirements. The open web form and its generated CLI or Connector instructions can share a receipt for the same draft. Closing or refreshing the form can change its key. Different accounts never share receipts.
3. If the original key is missing, the tool lacks key support, permissions changed or you see `idempotency_conflict`, stop and check the original request. Never switch keys or accounts to force a retry. Use a new key for a separately confirmed new draft.

### Review, edit or assign a task with the local CLI

To find work by requirement, run `tsp task list --project PROJECT_CODE --requirement REQUIREMENT_CODE --all --limit 20 --offset 0`. Omitting `--all` defaults to tasks assigned to you. In the Connector, set `requirementCode` in `list_tasks` to match primary and secondary links. In `get_task`, check `revision` and `source_document_revision` for each entry in `linked_requirements`. If `document_source_changed` is true or a revision is missing, confirm the agreed document before using its latest content.

For `list_tasks`, add `data.length` to `offset` while `has_more` is true. If `summary_only` is true, the brief and acceptance criteria are omitted. Call `get_task` with the `task_code` to read them.

If `get_task` or `get_task_workflow` returns `partial: true`, call the same tool again. Keep the project, task and all other arguments unchanged. Pass `next_cursor` as `content_cursor` until `next_cursor` is `null`. Concatenate every `content_json` string in order, then parse the JSON once. On `agent_content_changed`, discard all fragments and start again without `content_cursor`. The limit is 128,000 bytes per structured result.

Review the task, its status and acceptance criteria. Check that both commands return the same `data.base_snapshot`. Replace `SNAPSHOT` with that number. A new task can start at `0`.

```bash
tsp task status TASK_CODE
tsp task workflow TASK_CODE
```

Project owners and administrators can edit tasks in `draft`, `ready` or `assigned`. Update only the requested fields. To replace the brief, put the complete revised text in `brief.md`.

```bash
tsp task update TASK_CODE --brief-file brief.md --base-snapshot SNAPSHOT
```

To replace only the acceptance criteria, use the complete reviewed array. For any further change or assignment, read the task again and check the new snapshot.

```bash
tsp task update TASK_CODE --acceptance-file acceptance.json --base-snapshot SNAPSHOT
```

To assign a task, run `tsp project members PROJECT_CODE` and replace `USER_CODE` with the `user_code` of a member with write access.

```bash
tsp task assign TASK_CODE --assignee USER_CODE --base-snapshot SNAPSHOT
```

Use `tsp task status TASK_CODE` to confirm `assigned` and the assignee. The assignee still needs to claim the task.

When collaborating, explicitly pass the snapshot you reviewed. For compatibility with existing scripts, `update` and `assign` fetch the current version at execution time if you omit the flag. If an older CLI rejects the flag, check `tsp task assign --help` or `tsp task update --help`. Platform installations can check for updates with `tsp update --check`.

On `base_snapshot_mismatch`, read the task and workflow again and compare the changes before merging edits or proceeding with assignment. Never retry by simply replacing the snapshot number.

## 7. Claim and execute the task

### Claim through the Connector with a prepared workspace

Use `list_tasks` and `get_task` to confirm your `assigned` task and current snapshot. Prepare a real HTTPS `workspace_url` and its Git baseline `git_base`, then call `claim_task`. Keep the returned `run_code` and task link. The host or operator prepares the execution workspace. Use local setup for tasks that require a device lease.

The Connector can claim `builder` tasks assigned to this account. Use the local CLI for other execution profiles and independent verification.

### Check the task and baseline locally

List your assignments first. The default view is compact. Use `--limit` and `--offset` for more results or `--verbose` for details.

```bash
tsp task list --project PROJECT_CODE --assigned-to me
```

Replace `TASK_CODE` with the selected task code. Check the project, assignee, status, profile, brief, acceptance criteria and dependencies.

```bash
tsp task status TASK_CODE
tsp task workflow TASK_CODE
```

**Claim only once.** If you already claimed through the Connector, skip both local commands below. Otherwise, confirm you can claim the task and choose one method in your local terminal. Match `--profile` to the assigned role. The examples use `builder`.

**Create an isolated worktree.** Use `claim` to start from the source repository’s `HEAD`. Uncommitted changes stay in the source checkout.

```bash
tsp task claim TASK_CODE --profile builder --repo "REPO_PATH"
```

**Use the current worktree.** If your agent already works in the intended Git directory, run `attach` there. Keep the directory, project binding and Git commit unchanged during setup.

```bash
tsp task attach TASK_CODE --profile builder --workspace .
```

### Work in this run's worktree

Claim from a private working directory. Set `TSP_WORKSPACES_DIR` to choose a workspace root. Keep the returned `run_code` and `pack`. Enter `TSP_WORKSPACES_DIR/RUN_CODE/repo`, or `.worktrees/RUN_CODE/repo` under the claim directory if unset (when using `task attach`, continue directly in the attached workspace). Read the run brief and work within the authorized scope. Follow the project's Git rules for branches and commits.

If you receive `claim_outcome_unknown`, keep the workspace and compare the run and workspace codes with `tsp task status TASK_CODE`. Confirm the outcome before claiming again or cleaning the directory.

**Recover missing context after an attachment.** With `claim_context_failed`, the claim succeeded. Keep `error.details.run_code` and use `tsp task status TASK_CODE` to confirm the original run is still `active`. Recovery applies only to `task attach`.

In the original Git directory, run `tsp auth status` and `tsp project current` to check the account that claimed the task, the server and the project. If the directory was unbound at claim time, confirm the project and get permission before running `tsp project bind PROJECT_CODE`. Check skill permissions. Confirm that HEAD still points to the original commit and the entire `.agent/runs/RUN_CODE` directory is absent. Replace `RUN_CODE` with the original run code.

```bash
tsp task recover TASK_CODE --run-code RUN_CODE --workspace .
```

Use this command only under those conditions. When it returns `context_recovered: true`, open `brief.md` at the returned `pack` path and continue with the same run. Recovery reads the server and creates the missing local files. For a private worktree, a handover in progress or a partially populated directory, preserve the workspace and check the original files and assignee. Keep existing files and commits intact. Do not claim a second time.

### Prepare the branch and PR under project rules

Read the project's Git rules, then check the target branch and baseline. Change only the agreed paths in this worktree. Before committing, synchronize the latest target changes and review the diff. If the task needs a PR, record the task code, baseline SHA, reviewed SHA, actual verification, and known gaps. Reverify the new revision when a later commit changes the reviewed SHA.

## 8. Self-test and submit delivery evidence

### Submit artifacts and evidence through the Connector

After self-testing, use `get_task` to read the current run and `base_snapshot`. In `submit_task_evidence`, put the verifiable HTTPS artifact link in `artifact.uri`, put the artifact's content hash in `artifact.content_hash`, and link the acceptance criteria that actually passed in `evidence.acceptance_refs`. Read back `submitted` and hand off for independent verification. Use `record_test_execution` to log actual results for existing test cases. That record can be created independently of a task transition.

### Submit self-test results and artifact references with the local CLI

Test each criterion and record the commands you ran, covered acceptance IDs, actual results, and any gaps. When a PR is required, follow the project process and current authorization. Check the real PR link and commit SHA. Submit after the self-test passes. Use the delivered commit for `COMMIT_SHA` and replace `AC-1` with the acceptance IDs covered by your evidence.

Use one ID option per call to `submit`, `supplement`, `review-finish` or `verify`. Use `--acceptance-refs AC-1,AC-2` for simple IDs. For IDs containing commas, use `--acceptance-refs-json '["AC,1","AC-2"]'`. For long lists, use `--acceptance-refs-file refs.json` with the same JSON array of strings in a UTF-8 file.

```bash
tsp task submit TASK_CODE --run-code BUILDER_RUN --artifact-kind commit --artifact-uri git:COMMIT_SHA --artifact-hash COMMIT_SHA --evidence-type self_test --evidence-result pass --acceptance-refs AC-1 --evidence-command "TEST_COMMAND" --evidence-summary "TEST_SUMMARY"
```

### Read back the submission state and evidence

Use `tsp task status TASK_CODE` to confirm `submitted`. If the self-test fails or the evidence is incomplete, record the result and resolve it before submitting. Hand off the actual artifact, results, PR, and reviewed revision to the independent verifier.

## 9. Verify independently and close

Use `get_task` to read the acceptance criteria and evidence, and `get_task_workflow` to check the latest snapshot, submission code, and reviewer. An independent reviewer calls `start_task_review`, then uses the new snapshot and verified submission code in `finish_task_review`. A passing review covers every acceptance criterion. If evidence is missing, select `request_evidence` and describe what you need. Optionally attach an HTTPS report link without login credentials using `report_uri` or the CLI flag `--report-uri`. A project owner or administrator calls `close_task` after the task becomes `verified`. The CLI offers the same review workflow through `tsp task workflow`, `tsp task review-start`, and `tsp task review-finish`.

Project managers can use `assign_task_review` or `tsp task review-assign TASK_CODE --base-snapshot SNAPSHOT --reviewer USER_CODE`. When replacing a reviewer, supply `--reason`. Add `--confirm-active` only after confirming that an active review should end. Outstanding requests for evidence move to the new reviewer. Web reviews and the `review-start` and `review-finish` commands require a reviewer account distinct from the author. Native code verification requires a separate verifier run. Multiple runs under one account do not establish approval by a second person.

### Respond to a request for evidence

Read `get_task_workflow` or `tsp task workflow TASK_CODE`. Confirm `delivery.review_status` is `needs_evidence`. Check `delivery.submission_code`, `delivery.review_reason` and `delivery.review_acceptance_refs`. If present, use `delivery.review_report_uri` to read the current HTTPS report. Match `delivery.review_evidence_code` to the `evidence_code` in `get_task` under `evidences` to check the original request and `report_uri`. If the list of IDs is empty, use the request to confirm the scope.

**The original revision passes.** The assignee or a manager checks that `delivery.can_record_delivery` is true. With approval, add evidence in the task details or call `supplement_task_evidence` with `projectCode`, `task_code`, the latest `base_snapshot`, the original `submission_code`, the IDs that passed in `acceptance_refs` and a `summary`. For the CLI, replace each placeholder below.

```bash
tsp task supplement TASK_CODE --base-snapshot SNAPSHOT --submission-code SUBMISSION_CODE --acceptance-refs AC-2 --summary "Command, actual result and evidence location"
```

Confirm the task stays `submitted` and the review returns to `waiting`. The current reviewer restarts the review using the new snapshot. After a timeout or version change, read back the task before deciding how to proceed.

**The retest fails or the artifact needs changes.** The assignee reports which checks failed and how to reproduce them. Pause the supplement. Once the current reviewer confirms the failure and `delivery.can_return_review` is true, they call `finish_task_review` with `result: "return"`, the latest snapshot, original submission code, affected IDs and conclusion. Approval is blocked while evidence is pending. The reviewer can also use the CLI.

```bash
tsp task review-finish TASK_CODE --base-snapshot SNAPSHOT --submission-code SUBMISSION_CODE --result return --acceptance-refs AC-2 --summary "Reproducible failure on the original revision and evidence location"
```

Confirm `failed` and ask a manager to assign the rework. Submit the changed artifact for a new review.

### Retest code in a separate verifier run

For native code verification, first confirm the submission has no active manual review through the web or CLI. Check out the revision in a separate local directory, verify its `HEAD` SHA and claim a separate `verifier` run from that checkout. A passing review covers every acceptance ID. Record commands, results and relevant diff or PR evidence.

An independent review returns `verification_run: true` and leaves the task `submitted`. Use `tsp task verify` for the verdict. Regular execution returns `verification_run: false`. Use `tsp task submit` for the deliverable. A command launched by `tsp task run` receives `TSP_VERIFICATION_RUN=1` for independent verification or `TSP_VERIFICATION_RUN=0` for regular execution.

```bash
tsp task claim TASK_CODE --profile verifier --repo "REVIEW_REPO_PATH"
```

Check the returned run code and `verification_run`. Retest independently. Use this passing example only after every criterion has passed, with the real run code, all acceptance IDs and the observed results.

```bash
tsp task verify TASK_CODE --run-code VERIFIER_RUN --evidence-result pass --acceptance-refs AC-1 --evidence-command "REVIEW_COMMAND" --evidence-summary "REVIEW_SUMMARY"
```

### Advance according to the verification result

Record the actual verification result. `fail` or `inconclusive` moves the task to `failed`. Include reproducible evidence and the blocker so the owner can arrange rework. Use `tsp task status TASK_CODE` to confirm `verified` after a passing review. Platform verification, PR approval, and merge are separate records. After meeting the project's delivery and merge requirements, the project owner or administrator closes the task and reads back `closed`.

```bash
tsp task close TASK_CODE
```

## 10. Handle blockers, rework, and handovers

### Work on the current defect round

Use `list_project_defects` or `tsp defect list --project PROJECT_CODE` to read the defect and its `round_code`. Pass that exact value to `expected_round_code` when creating a `defect-fix` task or transitioning the defect. Use `null` for the first round. With `tsp task create` and `tsp defect transition`, use `--expected-round ROUND_CODE` or `--expected-round first` for the first round. If the round changes, read it again. For `fixing`, select a non-cancelled repair with `current_round` set to true. Move to `retest` once at least one repair in this round passes verification.

`list_project_defects` defaults to 50 records per page. Pass `next_offset` as `offset` while `has_more` is true. A `summary_only` page shows up to three recent repairs per defect in the current round. To get a complete history, remove the list `offset` and supply one `defect_code`. If `partial` is true, keep all other arguments unchanged and pass `next_cursor` as `content_cursor` until `next_cursor` is `null`. Concatenate every `content_json` string in order, then parse the JSON once. On `agent_content_changed`, discard all fragments and start again without `content_cursor`.

### Check status and evidence for the blocker

If a dependency, permission, target branch, conflicting criterion, or active run blocks progress, read back the task and audit history. Give the operator the project, task, run or commit SHA, attempted action, observed error, and the next decision you need. Link new work to a requirement or defect when authorized. If a write fails, check the latest state and permissions before deciding whether to retry.

When the operator requests cancellation, the project owner or administrator checks `get_task_workflow`, then calls `cancel_task` with the latest snapshot and reason. To cancel during execution from the CLI, use `tsp task cancel TASK_CODE --execution --base-snapshot SNAPSHOT --reason "REASON"`. If the Run may still be active, confirm with the operator before adding `confirm_active: true` or `--confirm-active`.

```bash
tsp task status TASK_CODE
tsp task history TASK_CODE
```

### Hand off work another member can resume

Use a handover record to pin the task, code and context. Check each step on the Handovers page or with `tsp task handover show HANDOVER_CODE`. Put the reviewed shared summary in `SUMMARY_FILE` as JSON.

```json
{
  "goal": "TASK_GOAL",
  "completed": ["COMPLETED_STEP"],
  "remaining": ["REMAINING_STEP"],
  "next_actions": ["VERIFICATION_STEP"],
  "evidence_refs": ["EVIDENCE_REFERENCE"]
}
```

**Current assignee.** Run this from the registered source repository root. Confirm the recipient and run, review the files to share and stop the source agent. Use `--agent-stopped` only after it has stopped. Preparation pushes a workspace snapshot to the configured Git remote.

```bash
tsp task handover prepare TASK_CODE --target USER_CODE --run SOURCE_RUN --summary SUMMARY_FILE --agent-stopped
```

**Project owner or administrator.** Replace `HANDOVER_CODE` with the returned handover code. Check the summary and recipient before publishing.

```bash
tsp task handover publish HANDOVER_CODE
```

**Recipient.** Verify the handover and accept under your own account.

```bash
tsp task handover accept HANDOVER_CODE
```

Restore the accepted handover into a new worktree.

```bash
tsp task handover restore HANDOVER_CODE --repo "REPO_PATH" --dir "NEW_WORKTREE"
```

Verify the restored revision and workspace before activating the run.

```bash
tsp task handover activate HANDOVER_CODE
```

## Manage teams, projects, and work items

Use `search_tools {"module":"teams","query":"create team"}` or `tsp tools search "create team" --module teams` to find an action. Use `list_teams` to identify the team before calling `create_project`. The CLI equivalent is `tsp tools call create_project --input '{"team_code":"TEAM_CODE","name":"Example project"}'`. Specify the target project for each call about members, repositories, requirements, designs, defects, or tests.

Enable **Manage teams and projects** on an account connection to manage teams and workspace records. On an agent connection, enable **Manage project** to update records in shared projects. The server checks current roles, record state, and revision on each call. Inspect the module reference and tool schema before calling a tool. After a create request times out, look for the resulting record before retrying.
