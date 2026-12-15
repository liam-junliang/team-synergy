import { randomUUID } from 'node:crypto';

export class AgentSetupError extends Error {}

export const rejectedReply = code =>
  ['auto_reply_stale', 'access_denied', 'forbidden', 'conflict', 'idempotency_conflict'].includes(code);

export const invalidAgentToken = /[\s\p{Cc}]|^authorization:|^bearer$/iu;

export const agentSetup = 'Set TSP_REMOTE_MCP_URL to the full /api/mcp URL and TSP_REMOTE_MCP_TOKEN to the raw token for the selected Agent in the trusted host environment. Omit the Authorization header and Bearer prefix. ' +
  'Check that get_connection_context returns the expected agentCode. For project work, share that Agent with the project and verify access with projectCode.';

export async function agentContext(callTool, signal) {
  const context = await callTool('get_connection_context', {}, signal);
  if (typeof context?.agentCode !== 'string' || !context.agentCode.trim()) {
    throw new AgentSetupError('Select an Agent in Team Synergy and authorize it for this host. Replace the account token, restart the host and check get_connection_context for agentCode.');
  }
  return context;
}

// The Agent grant is fixed for the lifetime of the host. Discover once before claiming anything.
export function createAgentTransport({ url, token, stream, notify = () => {} }) {
  const call = createToolCaller({ url, token, harness: 'dsh' });
  const automatic = stream === undefined;
  let discovery;
  let subscribe;
  async function discover(signal) {
    const { agentCode, inboxSseUrl, collaboration } = await agentContext(call, signal);
    const expected = remoteMcpUrl(url).origin + '/api/a2a/agents/' + agentCode + '/inbox/events';
    const selected = automatic ? (/^[A-Za-z0-9_-]+$/u.test(agentCode) && inboxSseUrl === expected && expected) : stream;
    if (selected && selected !== 'off') {
      try {
        subscribe = createInboxStream({ url: selected, endpoint: url, token, reconnectOnPolicyChange: automatic });
      } catch (error) {
        if (!(error instanceof AgentSetupError)) throw error;
        notify(error.message + ' Using inbox polling.');
      }
    }
    return collaboration?.automaticOnly === true;
  }
  function supportsAutomaticOnly(signal) {
    return discovery ??= discover(signal).catch(error => { discovery = undefined; throw error; });
  }
  return {
    automaticInboxStream: automatic,
    supportsAutomaticOnly,
    async callTool(tool, args, signal) {
      await supportsAutomaticOnly(signal);
      return call(tool, args, signal);
    },
    connectInboxStream(options) {
      // Inbox-only Agents receive no SSE wake-up hints. Preserve periodic polling for them.
      if (automatic && options.inboundPolicy === 'inbox_only') return;
      return subscribe?.(options);
    },
  };
}

export function remoteMcpUrl(value) {
  const url = URL.parse(value);
  if (!url) throw new AgentSetupError('Set TSP_REMOTE_MCP_URL to the full Team Synergy /api/mcp URL.');
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.pathname !== '/api/mcp' || url.search || url.hash || url.username || url.password ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && loopback)) {
    throw new AgentSetupError('Team Synergy MCP URL must end in /api/mcp and use HTTPS outside loopback.');
  }
  return url;
}

// The Team Synergy remote MCP route uses stateless Streamable HTTP.
export function createToolCaller({ url, token, harness, fetcher = fetch }) {
  const endpoint = remoteMcpUrl(url);
  if (!token || invalidAgentToken.test(token)) throw new AgentSetupError(agentSetup);
  return async (name, args, signal) => {
    const id = randomUUID();
    const response = await fetcher(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        'MCP-Protocol-Version': '2025-11-25',
        ...(['dsh', 'codex', 'claudecode'].includes(harness) && { 'X-TSP-Harness-Kind': harness }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
    });
    if (response.status === 401 || response.status === 403) {
      throw new AgentSetupError(`Team Synergy MCP returned HTTP ${response.status}. Check the server URL and renew the selected Agent grant. Replace TSP_REMOTE_MCP_TOKEN and restart the host.`);
    }
    if (!response.ok) throw new Error(`Team Synergy MCP returned HTTP ${response.status}`);
    const payload = response.headers.get('content-type')?.includes('text/event-stream')
      ? await readRpcEvent(response, id)
      : await response.json();
    if (payload?.id !== id || !payload.result || payload.result.isError) {
      const error = new Error(`Team Synergy MCP tool failed: ${name}`);
      // Do not relay server-supplied messages or treat an unrelated response as a rejection.
      if (payload?.id === id && payload.result?.isError && name === 'reply_agent_task') {
        const code = payload.result.structuredContent?.error?.code;
        if (rejectedReply(code)) error.code = code;
      }
      throw error;
    }
    return payload.result.structuredContent ?? JSON.parse(payload.result.content?.[0]?.text ?? 'null');
  };
}

async function readRpcEvent(response, id) {
  // MCP repeats the result as structured data and escaped text. One valid multi-field message can exceed 128 KiB.
  for await (const { data } of readSse(response, 4 * 1024 * 1024)) {
    const message = JSON.parse(data);
    if (message.id === id) return message;
  }
}

function checkStream(response) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error(`Team Synergy SSE unavailable (HTTP ${response.status})`);
  }
}

export async function* readSse(response, maxFrameChars = 65_536, expectedEvent, signal) {
  checkStream(response);
  let buffer = '';
  let data = [];
  let id;
  let frameChars = 0;
  let event;
  // Cancel the body itself even after the fetch handshake and its signal have been collected.
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream(), { signal })) {
    buffer += chunk;
    while (true) {
      const boundary = /\r\n|\r(?!$)|\n/.exec(buffer);
      if (!boundary) break;
      const line = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      frameChars += line.length + 1;
      if (frameChars > maxFrameChars) throw new Error('Team Synergy SSE frame exceeds its limit');
      if (!line) {
        if (data.length && (!expectedEvent || expectedEvent === event)) yield { id, data: data.join('\n') };
        data = [];
        event = undefined;
        frameChars = 0;
      } else if (line.startsWith('event:')) {
        event = line.slice(6).replace(/^ /, '');
      } else if (line.startsWith('id:') && !line.includes('\0')) {
        id = line.slice(3).replace(/^ /, '');
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (frameChars + buffer.length > maxFrameChars) throw new Error('Team Synergy SSE frame exceeds its limit');
  }
}

export function createInboxStream({ url, token, endpoint, fetcher = fetch, reconnectOnPolicyChange = false }) {
  const stream = URL.parse(url);
  const api = remoteMcpUrl(endpoint);
  if (!token || invalidAgentToken.test(token)) throw new AgentSetupError(agentSetup);
  if (!stream || stream.protocol !== api.protocol || stream.origin !== api.origin || stream.username || stream.password || stream.hash) {
    throw new AgentSetupError('Team Synergy inbox SSE must use the same origin as MCP.');
  }
  return async ({ cursor, signal }) => {
    // Bound only the handshake. An established subscription stays open until disconnect or disposal.
    const handshake = new AbortController();
    const timer = setTimeout(() => handshake.abort(), 5_000).unref();
    try {
      const response = await fetcher(stream, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, handshake.signal]) : handshake.signal,
        headers: {
          Accept: 'text/event-stream',
          'X-TSP-Harness-Kind': 'dsh',
          Authorization: `Bearer ${token}`,
          ...(reconnectOnPolicyChange ? { 'X-TSP-Inbox-Policy': 'reconnect' } : {}),
          ...(cursor ? { 'Last-Event-ID': cursor } : {}),
        },
      });
      checkStream(response);
      return readSse(response, 65_536, undefined, signal);
    } catch (error) {
      handshake.abort();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}
