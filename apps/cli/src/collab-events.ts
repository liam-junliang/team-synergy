// An event is only a hint. Claims always go through the same scoped, conditional inbox API.
export async function listenForInbox(api: string, code: string, token: string, signal: AbortSignal, notify: () => void) {
  const connection = new AbortController();
  const timer = setTimeout(() => connection.abort(), 10_000).unref();
  try {
    const url = new URL(api.replace(/\/+$/u, '') + '/a2a/agents/' + code + '/inbox/events');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return;
    const transport = await import(new URL('./collab-plugin/transport.mjs', import.meta.url).href);
    const response = await fetch(url, {
      signal: AbortSignal.any([connection.signal, signal]), redirect: 'error',
      headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
    });
    clearTimeout(timer);
    let nextHint = 0;
    for await (const frame of transport.readSse(response, 4096, 'inbox', signal)) {
      if (signal.aborted) break;
      const count = JSON.parse(frame.data)?.unread_count;
      if (Number.isSafeInteger(count) && count > 0 && Date.now() >= nextHint) {
        nextHint = Date.now() + 2_000;
        notify();
      }
    }
  } catch { /* The periodic catch-up poll remains active even on servers without event streaming. */ }
  finally { clearTimeout(timer); connection.abort(); }
}
