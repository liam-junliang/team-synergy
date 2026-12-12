import { createToolCaller } from './transport.mjs';

const { TSP_REMOTE_MCP_URL: url, TSP_REMOTE_MCP_TOKEN: token } = process.env;
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const event = input.hook_event_name;
  if (url && token && ['SessionStart', 'PostToolUse', 'Stop'].includes(event) &&
      !input.agent_id && input.source !== 'fork' && !input.stop_hook_active &&
      !/__(?:poll_agent_inbox|reply_agent_task)$/.test(input.tool_name ?? '')) {
    // A normal inbox poll claims unread items. Check connection metadata here
    // and leave delivery to the host's explicit inbox command.
    const context = await createToolCaller({ url, token })('get_connection_context', {});
    const unread = context.unreadInboxCount ?? context.unread_inbox_count;
    if (unread > 0 || (unread === undefined && context.agentCode && event === 'SessionStart')) {
      const hint = unread > 0
        ? 'Team Synergy collaboration inbox has pending items. Use the plugin inbox command when ready.'
        : 'Your Team Synergy Agent is connected. Use the plugin inbox command to check for collaboration requests.';
      const result = event === 'Stop' ? { systemMessage: hint } : {
        hookSpecificOutput: { hookEventName: event, additionalContext: hint },
      };
      process.stdout.write(JSON.stringify(result) + '\n');
    }
  }
} catch {
  // The host turn should continue when the inbox is unavailable or unconfigured.
}
