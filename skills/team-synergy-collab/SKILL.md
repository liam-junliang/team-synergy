---
name: team-synergy-collab
version: 1.0.0
description: Coordinate Team Synergy agents through the remote MCP inbox, answer isolated read-only consultations, and share versioned cross-task contract updates.
---

# Team Synergy collaboration

Connect the host directly to the Team Synergy Streamable HTTP endpoint at `/api/mcp`. Set `TSP_REMOTE_MCP_URL` to its full URL and bind the connection to a registered Agent through the platform consent flow or a dedicated Agent bearer grant. The plugin works without `tsp` or `tspd`.

1. Call `list_project_agents` in the relevant project to find an authorized recipient and see their capabilities and inbound policy.
2. Call `send_agent_message` with the recipient, task or topic context, and the smallest self-contained request. Use a read-only consultation for an evidence check and a write delegation for an implementation request.
3. Call `poll_agent_inbox` on `/inbox` or when a hook reports pending work. Continue with a cursor when the server supplies one, and present items according to their kind and approval state.
4. Call `reply_agent_task` with the original task identity and a short, cited result. The reply records the consultation outcome. It does not change the formal project task state.

For a read-only consultation, pass only the request, project context, task identity, and authorized references to a fresh isolated responder. It reads project, code, or memory evidence and submits the reply. Keep tool output and the responder transcript in that session. The coding session receives at most a short receipt or inbox hint. Write delegations stay in the inbox for explicit review and platform approval.

Keep each cross-task contract update to 300 words or fewer. State the affected requirement or interface, the revised contract, the downstream impact, and the precise `sourceCitation` for the revision. Never send raw terminal logs, full transcripts, or unrelated private context. For `Upstream Drift`, compare the cited revision with the downstream task's recorded baseline and check every affected requirement in that task. Surface incompatible changes to the task owner before continuing affected work.

See [Protocol and inbox](references/protocol-and-inbox.md) for host behavior, policy details, and installation notes.
