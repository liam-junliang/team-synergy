# Team Synergy

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/liam-junliang/team-synergy/actions/workflows/ci.yml/badge.svg)](https://github.com/liam-junliang/team-synergy/actions/workflows/ci.yml)

> A shared workspace for teams and their coding agents.

Team Synergy links requirements, decisions, tasks, deliverables and review evidence. Code stays on each member's machine. The team can see who acts next, which revision they worked from and whether an independent reviewer accepted the result.

## First project

If your team already has a site, sign in with the account provided by the administrator. Change your temporary password when prompted. To run your own site, see [Local development](#local-development).

1. **Open a project.** Choose an existing project under Teams & projects, or create a team and continue to your first project. If a project is missing, check your account and ask its owner for access. For independent review, include a member with write access who did not author the deliverable.
2. **Choose your next task.** My work lists your priorities. Open a task to check its assignee, acceptance criteria, evidence and available actions. In an empty project, create a task for a feature, include the acceptance criteria and ask a project owner or admin to assign it.
3. **Check your agent's first read.** Choose Connect agent, select the HTTP Connector or local CLI and complete authorization. Copy the read-only prompt from the project home page into your agent. Check the returned account, project code and task in the client you intend to use.
4. **Deliver and review.** The assignee records the deliverable URL, hash and self-test evidence. The reviewer can approve individual criteria, request more evidence or return the work for changes. If the original version passes a retest, add the evidence in the browser, including for Git work submitted through the CLI. If the retest fails, the current reviewer returns the task for a fix and a new submission. A project owner or admin closes the task after approval.
5. **Revisit the work.** Open the delivery history from the completed project. Authorized members can adopt a conclusion from a conversation, add the conditions and original evidence, and save a project experience. Personal preferences, personal experiences and session capture each have separate access controls.

| Goal | Where to start |
| --- | --- |
| Track work, assign tasks, review evidence and maintain documents | Use the web workspace on its own |
| Read project sources, discover tools or collaborate through a remote MCP host | Add the site's HTTP Connector and authorize through OAuth. Grant write scopes only as needed |
| Use local Git repositories, worktrees, skills or optional session capture | Authorize the local `tsp` CLI. Enable capture separately if desired |
| Expose local knowledge tools or use a named agent identity for messaging | Start `tsp mcp` for local knowledge or `tsp mcp --agent HANDLE` for collaboration. Use the CLI or HTTP Connector for a project delivery brief |
| Coordinate two agents | Register and connect each identity in My agents. For private conversations use two identities on your account with account-scoped access. For project work share both identities with the project, then use the conversation directory to check them |

See the [agent guide](apps/web/public/agent/guide.en-US.md), [tool and permission reference](docs/87-agent-workspace-actions.md) and [conversation recovery guide](docs/evidence/platform-a2a.md). Try this read-only request.

> Please check my project work. Verify my identity and list the projects I can access. If the target is unclear, stop so I can choose it. Read the selected project's delivery brief. For one priority task, report the acceptance criteria, the evidence and who should act next. Do not claim tasks, write data or send messages.

## Architecture

```mermaid
flowchart LR
  subgraph Shared["Shared project"]
    Web["Web workspace"] --> API["Core API"]
    API --> DB[("PostgreSQL")]
    API --> Worker["Optional document assistant"]
  end
  subgraph Local["Member device"]
    CLI["tsp CLI"] --> Tspd["tspd"]
    Tspd --> Agent["Local agent"]
    Agent --> CLI
    CLI --> Worktree["Git worktree"]
  end
  Remote["Remote MCP host"] -->|HTTP Connector| API
  CLI --> API
  Tspd --> API
```

The shared service manages identities, roles, project revisions, task state and audit records. Worktrees and execution processes stay on member devices. The CLI, web workspace and HTTP Connector use the same application services to authorize business operations. [ADR-0018](docs/adr/0018-control-plane-concurrency.md) covers concurrency measurements, database pool sizing and the backend language decision.

| Path | Responsibility |
| --- | --- |
| `apps/web` | React, Vite and TanStack Query workspace |
| `apps/core-api` | Fastify endpoints, HTTP MCP, authorization, agent collaboration and memory processing |
| `apps/cli`, `apps/tspd` | Device authorization, local tools, repositories and execution sessions |
| `packages/contracts`, `packages/domain` | Input schemas, task state, identity, evidence and version rules |
| `packages/application`, `packages/persistence` | Use cases, permissions, transactions, Drizzle and PostgreSQL migrations |
| `packages/integrations` | Git worktrees, workspaces and handovers |

## Local development

Use Node.js 22, pnpm 10.33 and PostgreSQL 16. These Bash commands assume a new development database. Skip database creation if it already exists. Set the URL to your local development instance. Startup applies migrations by default.

```bash
pnpm install --frozen-lockfile
pnpm -r build
createdb -U postgres team_synergy
export TSP_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:5432/team_synergy'
export TSP_WEB_ORIGIN='http://127.0.0.1:5173'
export TSP_REMOTE_MCP_URL='http://127.0.0.1:5173/api/mcp'
HOST=127.0.0.1 pnpm --filter @team-synergy/core-api dev
```

In another terminal, run `pnpm --filter @team-synergy/web dev --host 127.0.0.1 --strictPort` and open the [local workspace](http://127.0.0.1:5173). If port 5173 is busy, choose a matching web port, `TSP_WEB_ORIGIN` and `TSP_REMOTE_MCP_URL` before starting both services. On a fresh instance, the API terminal prints initial administrator credentials and their expiry to stderr once. Change the temporary password before it expires. In PowerShell set variables using `$env:NAME = 'value'`. The repository also includes Windows launch and stop scripts, `pnpm dev` and `pnpm dev:stop`.

The agent host must be able to reach the site. For production, use HTTPS on the same origin as the web workspace with path `/api/mcp`. The loopback example is for local development on the same machine. See [.env.example](.env.example) for additional settings.

## CLI

Choose Local CLI on the connection page. Install the package provided by your site and copy the full device authorization command in step 2. When the web app and API run on separate origins, keep `--web` so the browser opens the right workspace. The example below uses local development addresses. Replace `CODE` with the returned `project_code`.

A source build leaves distribution to the site administrator. From the repository root after building, you can replace `tsp` below with `node apps/cli/dist/index.js`. Check `node apps/cli/dist/index.js --help` first. Administrators can [publish installers](docs/45-cli-distribution-device-sessions.md#构建和部署) and use Refresh releases on the connection page.

```bash
tsp auth login --api http://127.0.0.1:5173/api --web http://127.0.0.1:5173 --name "my laptop"
tsp auth whoami
tsp tools call get_connection_context
tsp project list
tsp tools call get_project_delivery_brief --project CODE
tsp tools search "my tasks" --access read
```

Compare `user_code` from `whoami` with `account.userCode` from the tool and the signed-in web account.

If the tool reports `loginRequired` even though `whoami` works, run `tsp doctor --offline`. An environment token can identify the CLI user. Local Agent tools also need a saved device profile. If `auth.device_profile_present` is false, run the device authorization command from the web app and repeat `get_connection_context`.

If you see `auth_profile_mismatch`, check your shell for `TSP_DEVICE_TOKEN`, `TSP_TOKEN` and `TSP_PRINCIPAL_CODE` overrides. Remove unwanted overrides or use a separate `TSP_HOME` per account. Confirm with `tsp auth status`. Keep token values private.

Use `--project` for a single call. To save a default project, check `tsp project current` first. In an unbound directory, run `tsp project bind CODE`. A matching project and server reuse the existing binding, including in subdirectories. To switch an ordinary binding deliberately, run `tsp project bind NEW_CODE --replace OLD_CODE` at its root. Registered workspaces keep their original project. Use a separate directory for other projects.

For code work, register the repository in the web workspace and follow the repository dialog to clone or attach it locally. Verify the assignment and criteria first. Inspect `tsp task claim --help` or `tsp task attach --help` for worktree options. `tsp workspace init` generates `AGENTS.md` and `CLAUDE.md` from project standards. Use `tsp workspace guidance --check` to detect stale snapshots.

Pushing a `cli-v*` tag triggers the CLI release workflow, which bundles a Node runtime in each installation package.

## System Agent

Open the document assistant from project navigation to draft changes to native project documents. Review the title, summary and body before adopting a revision. Adoption checks current permissions, the base revision and the exact proposal hash. Retries preserve the saved revision. Linked requirements, architecture and test documents are outside this editor.

Install `@deepseek-ai/dsh@0.2.1-rc.2` separately. Point `TSP_SYSTEM_AGENT_DSH_BIN` to its absolute `lib/bin.js` path, set an independent `TSP_SYSTEM_AGENT_WORKSPACE_ROOT`, and configure the model credential file. An explicit `TSP_SYSTEM_AGENT_DSH_CREDENTIALS_FILE` can read `DEEPSEEK_API_KEY` from an existing DSH credential store. Keep secrets outside the repository.

The Windows launcher reads the JSON file at `TSP_SYSTEM_AGENT_CONFIG_FILE` or looks for `system-agent.config.json` in the parent of the source or service directory. It accepts paths, model settings, enablement and limits. An unavailable engine rejects new jobs. Authorized users can still edit their documents manually.

The model receives authorized snapshots with file, shell and MCP tools disabled. Candidate previews do not automatically load images or render diagrams. The build bundles pinned `spec-production` guidance. Jobs record the engine, model and skill version and hash. Cancellation, timeouts and expired leases end jobs without automatic paid retries. Operators manage retained runtime records. Independent reviewers make the final acceptance decision.

## Testing

Build first. In a clean terminal, prepare the dedicated PostgreSQL test instance using the [database isolation guide](docs/testing-database-isolation.md). The runner verifies the cluster identity and gives each run an isolated lease. Linked checkouts can point `TSP_TEST_RUNTIME_FILE` at an existing private runtime file. Leave test database URLs unset.

```bash
pnpm -r typecheck
pnpm lint
pnpm migration:check
pnpm test:db:check
pnpm test
```

See the [change overview](docs/evidence/platform-changes.md), [workflow checks](docs/evidence/platform-workflows.md), [tool and permission checks](docs/evidence/platform-tools.md) and [reproducible benchmarks and limitations](docs/evidence/platform-verification.md).

## License

MIT
