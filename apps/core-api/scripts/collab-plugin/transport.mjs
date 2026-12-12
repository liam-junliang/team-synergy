import { randomUUID } from 'node:crypto';

export function remoteMcpUrl(value) {
  const url = new URL(value);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.pathname !== '/api/mcp' || url.search || url.hash || url.username || url.password ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && loopback)) {
    throw new Error('Team Synergy MCP URL must end in /api/mcp and use HTTPS outside loopback.');
  }
  return url;
}

// The Team Synergy remote MCP route uses stateless Streamable HTTP.
export function createToolCaller({ url, token, fetcher = fetch }) {
  const endpoint = remoteMcpUrl(url);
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
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error(`Team Synergy MCP returned HTTP ${response.status}`);
    const payload = response.headers.get('content-type')?.includes('text/event-stream')
      ? await readRpcEvent(response, id)
      : await response.json();
    if (payload?.id !== id || !payload.result || payload.result.isError) {
      throw new Error(`Team Synergy MCP tool failed: ${name}`);
    }
    return payload.result.structuredContent ?? JSON.parse(payload.result.content?.[0]?.text ?? 'null');
  };
}

async function readRpcEvent(response, id) {
  for await (const { data } of readSse(response)) {
    const message = JSON.parse(data);
    if (message.id === id) return message;
  }
}

export async function* readSse(response) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error(`Team Synergy SSE unavailable (HTTP ${response.status})`);
  }
  let buffer = '';
  let data = [];
  let id;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    while (true) {
      const boundary = /\r\n|\r(?!$)|\n/.exec(buffer);
      if (!boundary) break;
      const line = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      if (!line) {
        if (data.length) yield { id, data: data.join('\n') };
        data = [];
      } else if (line.startsWith('id:') && !line.includes('\0')) {
        id = line.slice(3).replace(/^ /, '');
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (buffer.length > 65_536 || data.join('\n').length > 65_536) throw new Error('Team Synergy SSE frame exceeds its limit');
  }
}

export function createInboxStream({ url, token, endpoint, fetcher = fetch }) {
  const stream = new URL(url);
  if (stream.origin !== remoteMcpUrl(endpoint).origin || stream.username || stream.password || stream.hash) {
    throw new Error('Team Synergy inbox SSE must use the same origin as MCP.');
  }
  return async ({ cursor, signal }) => readSse(await fetcher(stream, {
    redirect: 'error', signal,
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
      ...(cursor ? { 'Last-Event-ID': cursor } : {}),
    },
  }));
}
