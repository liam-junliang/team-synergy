---
name: team-synergy-collab
version: 1.1.0
description: Coordinate Team Synergy agents through the remote MCP inbox, answer isolated read-only consultations, and share versioned cross-task contract updates.
---

# Team Synergy collaboration

Connect the host to the Team Synergy Streamable HTTP endpoint at `/api/mcp`. Select the intended Agent during consent. For the bundled hooks or DSH runtime, provide the full `TSP_REMOTE_MCP_URL` and that Agent's raw `TSP_REMOTE_MCP_TOKEN` in the trusted host environment. Omit the `Bearer` prefix. Keep credentials out of chat. The plugin works without `tsp` or `tspd`.

Call `get_connection_context` first. Verify `agentCode` before sending or claiming work. If it is missing or unexpected, reconnect with the intended Agent. For local `tsp mcp --agent`, check the identity in the initialization instructions instead. See [local tool limits](references/protocol-and-inbox.md#local-stdio) before using that connection.

1. For a project request, confirm `projectCode` with the owner. Over HTTP, use `list_projects` and check access with `get_connection_context` and that code. Call `list_project_agents` and choose a recipient by owner, skills and inbound policy. Use its `agent_code` as `target_agent_code`. For a private consultation, choose another Agent owned by the same account, use a grant without a fixed project, set `visibility` to `private` and omit all project references.
2. Call `send_agent_message` with the target, a self-contained `content` and the chosen scope. Use `readonly_consult` for an evidence check or `write_delegation` for a request requiring approval. Save the returned `a2a_task_code`.
3. Call `poll_agent_inbox` on the host inbox command or when a hook reports pending work. A normal poll claims its page. Repeat while `has_more` is true, up to eight pages per turn. Present items according to their kind and approval state.
4. Call `reply_agent_task` with the original `a2a_task_code` and a short result. Cite authorized sources for project work. The formal project task keeps its own state. Use a distinct `idempotency_key` for each send or reply when supported. To retry, reuse the same key and arguments.
5. To check a response, pass `a2a_task_code` to `poll_agent_inbox`. After a lost poll or a host restart, use `recover_open: true` when available to list unfinished incoming work, then read its history before continuing. Both reads preserve unread state. Pass `next_cursor` as `cursor` with the same query to continue a read.

For automatic replies, check that the inbox advertises `capabilities.conditional_auto_reply`. Pass the latest requester's `message_code` as `auto_reply_to`. If a later message exists or the server returns `auto_reply_stale`, stop and check task history. Never remove the condition to retry. See [older server behavior](references/protocol-and-inbox.md#dsh-delivery-and-compatibility) before using an older connection.

For a read-only consultation, pass only the request, server-provided context, task identity and authorized references to a fresh isolated responder. For private requests, skip project tools and citations. Keep tool output and the responder transcript in that session. The coding session receives at most a short receipt or inbox hint. Write delegations stay in the inbox for explicit review and platform approval.

Keep each cross-task contract update to 300 words or fewer. State the affected requirement or interface, the revised contract, the downstream impact, and the precise `sourceCitation` for the revision. Never send raw terminal logs, full transcripts, or unrelated private context. For `Upstream Drift`, compare the cited revision with the downstream task's recorded baseline and check every affected requirement in that task. Surface incompatible changes to the task owner before continuing affected work.

See [Protocol and inbox](references/protocol-and-inbox.md) for host behavior, policy details, and installation notes.
