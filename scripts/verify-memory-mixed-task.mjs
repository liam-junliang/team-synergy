import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { withIntegrityFixture } from './orphan-fixture.mjs';
import { requireTestContext } from './test-database-guard.mjs';
import { buildServer } from '../apps/core-api/dist/server.js';
import { processNextMemoryCapture } from '../apps/core-api/dist/memory-capture-queue.js';
import { memoryTaskAnswerContext } from '../packages/contracts/dist/memory.js';
import { scoreMixedTaskAnswer } from './score-memory-mixed-task.mjs';

const testContext = requireTestContext();
const cli = fileURLToPath(new URL('../apps/cli/dist/index.js', import.meta.url));
const model = 'qwen2.5:7b-instruct';
const ollama = new URL(process.env.TSP_ACCEPTANCE_OLLAMA_URL ?? 'http://127.0.0.1:19023');
assert.ok(ollama.protocol === 'http:' && ollama.hostname === '127.0.0.1' && ollama.pathname === '/' &&
  !ollama.username && !ollama.password && !ollama.search && !ollama.hash, 'Use an isolated loopback Ollama server');
const tags = await fetch(new URL('/api/tags', ollama), { signal: AbortSignal.timeout(5000), redirect: 'error' }).then(response => response.json());
const installed = tags.models.find(item => item.name === model);
assert.ok(installed, 'The exact local model must already exist');

const question = '这个项目的支付回调遇到 ERETRY42。请查原始排障记录，核对建议适用的条件，并按我常用的汇报格式给出处理建议。这次请在可用的取证预算内核对依据，必要时查看原文，最后列出来源和尚缺的信息。';
const title = '支付回调 ERETRY42 原始排障记录';
const documentText = 'ERETRY42 原始排障记录。仅适用于支付网关返回超时，且回调日志标注 exhausted=true 的批次。建议先检查 queue_retry_limit 是否与已投产配置一致，再对照最后一次 retry_attempt 日志。当前缺少该批次的网关回包，尚不能确认满足适用条件。';
const preferenceText = '我偏好写排障汇报时先列验证结果，再列改动，最后列风险。';
const declaredTools = new Set(['get_connection_context', 'list_projects', 'search_memory', 'read_memory_brief', 'read_memory_source',
  'finish_memory_read', 'recall_experiences', 'grep_project_materials', 'read_project_material']);
const digest = value => createHash('sha256').update(value).digest('hex');

// The same model plans from the business question alone. It receives no project data,
// fixture IDs, expected route or example, and may choose an empty set of requirements.
const kinds = ['project_original', 'personal_preference'];
async function chat(messages, extra = {}) {
  const response = await fetch(new URL('/api/chat', ollama), { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, options: { temperature: 0, seed: 23, num_ctx: 8192, num_predict: 600 },
      messages, ...extra }), signal: AbortSignal.timeout(90000), redirect: 'error' });
  const output = await response.json();
  assert.ok(response.ok && output.message, output.error);
  return output.message;
}
async function planNeeds() {
  const format = { type: 'object', properties: { needs: { type: 'array', items: { enum: kinds }, uniqueItems: true, maxItems: kinds.length } },
    required: ['needs'], additionalProperties: false };
  const answer = await chat([{ role: 'system', content: '从用户的问题中选出明确要求核对的证据类别。project_original 指项目资料原文，personal_preference 指本人的表达格式或工作偏好。只需常识或单次普通查询时可以都不选。只返回 JSON。' },
    { role: 'user', content: question }], { format });
  const { needs } = JSON.parse(answer.content);
  assert.ok(Array.isArray(needs) && needs.length <= kinds.length && needs.every(need => kinds.includes(need)));
  return [...new Set(needs)];
}

// A consumer of the optional single-task contract can keep a model in tool mode
// while the ledger is open. Names and parameter schemas come from MCP discovery.
async function selectNext(catalog, ledger, goal) {
  const scopes = [...new Set((ledger.proof.available ?? []).map(action => action.scope ?? 'project'))];
  const byName = new Map(catalog.map(tool => [tool.function.name, tool.function]));
  const choices = ledger.nextTools.map(name => byName.get(name)).filter(Boolean).map(tool => {
    const input = structuredClone(tool.parameters);
    if (goal) input.properties.goal = { const: goal };
    if (input.properties.scope && scopes.length) {
      input.properties.scope = { type: 'string', enum: scopes };
      input.required = [...new Set([...input.required, 'scope'])];
    }
    if (tool.name === 'finish_memory_read' && ledger.proof.missing.length) {
      input.properties.reason = { const: 'clarify' };
      input.properties.gap = { type: 'string', minLength: 4, maxLength: 256, description: '确实无法用当前工具核对的原因与需要向用户询问的问题。' };
      input.required = [...new Set([...input.required, 'gap'])];
    }
    return { type: 'object', properties: { tool: { const: tool.name }, arguments: input },
      required: ['tool', 'arguments'], additionalProperties: false };
  });
  assert.ok(choices.length);
  const state = { goal, proof: ledger.proof, remaining: ledger.remaining, previousActions: ledger.actions,
    candidates: ledger.evidence?.map(item => ({ kind: item.kind, source: item.source, scope: item.data?.scope })) };
  const decision = await chat([{ role: 'system',
    content: '你负责为这道题作下一步取证选择。按回执中的 missing 和 available 自主选一次工具并填写参数。对用户明确要求且已获准的范围，应实际尝试后再判定缺失。必须由用户补充信息才可前进时可澄清。缺项为空时结束。' },
    { role: 'user', content: question }, { role: 'tool', tool_name: 'memory_task_progress', content: JSON.stringify(state) }],
  { format: { oneOf: choices } });
  const selection = JSON.parse(decision.content);
  assert.ok(ledger.nextTools.includes(selection.tool));
  return { role: 'assistant', content: '', tool_calls: [{ function: { name: selection.tool, arguments: selection.arguments } }] };
}

async function testDevice(q, actor, now) {
  const credential = randomBytes(32).toString('hex');
  const [device] = await q(`insert into devices(principal_id,device_name,credential_hash,legacy_session_initialized,created_at)
    values($1,'Isolated acceptance device',$2,true,$3) returning id,code`, [actor.id, digest(randomBytes(32)), now]);
  const [session] = await q('insert into device_sessions(device_id,token_hash,created_at) values($1,$2,$3) returning code',
    [device.id, digest(credential), now]);
  return { device_token: credential, device_code: device.code, session_code: session.code, user_code: actor.code,
    device_name: 'Isolated acceptance device' };
}

function startMcp({ root, account, address, project, needs }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(Path|PathExt|SystemRoot|ComSpec|Temp|Tmp)$/iu.test(key)));
  Object.assign(env, { AGENTCTL_HOME: account, ACP_API_URL: address, CODEX_HOME: path.join(root, 'codex'), XDG_CONFIG_HOME: path.join(root, 'config') });
  const child = spawn(process.execPath, [cli, 'mcp', '--project', project, '--lock-project', '--require-memory-turn',
    '--memory-task-id', 'accepted-single-question', ...(needs.length ? ['--memory-task-needs', needs.join(',')] : [])],
    { cwd: root, env, windowsHide: true });
  let sequence = 0, stderr = '';
  const pending = new Map();
  const closing = once(child, 'close');
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    pending.get(frame.id)?.resolve(frame);
    pending.delete(frame.id);
  });
  closing.then(() => { for (const waiter of pending.values()) waiter.reject(new Error('stdio MCP exited during request')); });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { call, async close() { child.stdin.end(); const [code] = await closing; return { code, stderr }; } };
}

await withIntegrityFixture(testContext.databaseUrl, 'modelmixed', async db => {
  const q = (text, values = []) => db.$client.query(text, values).then(result => result.rows);
  const [project] = await q("select id,code from projects where name='Fixture A'");
  const [owner] = await q("select id,code from users where account='integrity.fixture'");
  const now = new Date().toISOString();
  const [member] = await q("insert into users(account,display_name,created_at) values('model.mixed.member','Model mixed member',$1) returning id,code", [now]);
  await q("insert into members(project_id,principal_id,display_name,role,created_at) values($1,$2,'Model mixed member','member',$3)",
    [project.id, member.id, now]);
  const publisherDevice = await testDevice(q, owner, now);
  const memberDevice = await testDevice(q, member, now);
  process.env.TSP_MEMORY_ENABLED = '1';
  delete process.env.TSP_MEMORY_ENGINES_FILE;
  delete process.env.TSP_REMOTE_MCP_URL;
  const api = await buildServer({ db, logger: false });
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-real-stack-mixed-'));
  const account = path.join(root, 'account');
  mkdirSync(account);
  const responses = [];
  const receiptLabels = new Map();
  const cleanReceipt = token => {
    if (typeof token !== 'string') return undefined;
    if (!receiptLabels.has(token)) receiptLabels.set(token, 'receipt-' + (receiptLabels.size + 1));
    return receiptLabels.get(token);
  };
  let capture = false;
  api.addHook('onSend', async (request, reply, payload) => {
    if (!capture) return payload;
    const body = request.body;
    if (body && typeof body === 'object' && typeof body.receipt === 'string') cleanReceipt(body.receipt);
    let raw;
    try { raw = JSON.parse(payload); } catch { raw = {}; }
    const data = raw.data;
    const finish = body?.action?.kind === 'finish' ? body.action.reason : undefined;
    const evidence = Array.isArray(data?.evidence) ? data.evidence.map(row => ({ source: row.source, kind: row.kind,
      scope: row.data?.scope, sourceKind: row.data?.sourceKind, text: row.data?.text, locator: row.data?.locator })) : undefined;
    const snippets = Array.isArray(data?.matches) ? data.matches.map(row => ({ source: row.sourceCitation, text: row.text, line: row.line })) : undefined;
    responses.push({ method: request.method, path: request.url, statusCode: reply.statusCode,
      input: body && typeof body === 'object' ? { ...body, ...(body.receipt ? { receipt: cleanReceipt(body.receipt) } : {}) } : undefined,
      ...(typeof data?.receipt === 'string' ? { receipt: cleanReceipt(data.receipt) } : {}), turnStatus: data?.status, remaining: data?.remaining,
      actions: data?.actions, proof: data?.proof, finish, evidence, snippets, error: raw.error?.code });
    return payload;
  });
  try {
    const address = await api.listen({ host: '127.0.0.1', port: 0 });
    writeFileSync(path.join(account, 'auth.json'), JSON.stringify({ ...memberDevice, api_url: address }), { mode: 0o600 });
    const rootPath = `/projects/${project.code}`;
    async function request(method, route, body, device = memberDevice) {
      const response = await fetch(address + route, { method, headers: { authorization: 'Bearer ' + device.device_token,
        ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const result = await response.json();
      assert.ok(response.ok && result.ok, `${method} ${route} HTTP ${response.status} ${JSON.stringify(result.error)}`);
      return result.data;
    }
    const document = await request('POST', rootPath + '/handoff/documents', { kind: 'operations', title, content: documentText,
      summary: '索引卡：支付回调 ERETRY42。排障原件和建议适用条件见此修订正文。' }, publisherDevice);
    const queued = await request('POST', rootPath + '/memory/capture-events', { eventId: 'mixed-personal-format',
      sessionId: 'model-mixed-publish', sourceText: preferenceText });
    const completed = await processNextMemoryCapture(db, async text => {
      assert.equal(text, preferenceText);
      return [{ kind: 'preference', text }];
    });
    assert.deepEqual(completed, { captureCode: queued.captureCode, status: 'completed' });
    const indexes = await request('POST', rootPath + '/memory/search', { query: '支付回调 ERETRY42 排障', scope: 'project' });
    const card = indexes.find(item => item.objectCode === document.document_code && item.sourceKind === 'project_material');
    assert.ok(card && card.locator?.sourceCitation === card.source, 'Published document must be discoverable as an index card');
    assert.doesNotMatch(card.text, /exhausted=true|queue_retry_limit|retry_attempt/u, 'Initial index must not leak exact content');
    const material = await request('POST', rootPath + '/materials/read', { sourceCitation: card.source });
    assert.equal(material.body, documentText, 'The exact immutable project source must be readable by the member');
    const personal = await request('POST', rootPath + '/memory/brief', { scope: 'personal' });
    const preference = personal.find(item => item.text === preferenceText && item.scope === 'personal');
    assert.ok(preference, 'The member must see the actual captured preference');
    const [before] = await q('select count(*)::int n from memory_read_turns where project_id=$1 and principal_id=$2', [project.id, member.id]);
    assert.equal(before.n, 0, 'Availability checks must leave the actual model with a clean task');

    const needs = await planNeeds();
    const mcp = startMcp({ root, account, address, project: project.code, needs });
    const calls = [];
    const draftFeedback = [];
    let answer = '', limited = false, instructions, selected, modelError, child;
    try {
      const init = await mcp.call('initialize', { protocolVersion: '2025-11-25' });
      instructions = init.result.instructions;
      assert.match(instructions, /此连接只用于当前一道题/u);
      const catalog = (await mcp.call('tools/list', {})).result.tools;
      selected = catalog.filter(tool => declaredTools.has(tool.name));
      assert.equal(selected.length, declaredTools.size);
      assert.ok(!catalog.some(tool => ['list_personal_memories', 'read_personal_memory', 'read_memory_document'].includes(tool.name)));
      const mcpFinish = selected.find(tool => tool.name === 'finish_memory_read');
      assert.deepEqual([...mcpFinish.inputSchema.required].sort(), ['goal', 'reason']);
      const tools = selected.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
      const system = instructions + '\n宿主已为该连接固定当前项目样例项目，项目编号为 ' + project.code + '。只采用本轮可见的项目证据或已有常识。不要编造来源编号。';
      const messages = [{ role: 'system', content: system }, { role: 'user', content: question }];
      // This host knows the authenticated project before the task. When the model
      // plans a memory lookup, offer every turn read supported by this connection.
      const opening = needs.length ? { proof: { missing: needs }, nextTools: selected.filter(tool =>
        tool.inputSchema.required?.includes('goal') && tool.name !== 'finish_memory_read').map(tool => tool.name) } : undefined;
      capture = true;
      let latest, currentGoal;
      const toolResults = [];
      for (let step = 0; step < 8; step++) {
        const closed = latest && ['finished', 'clarify', 'budget_exhausted'].includes(latest.status);
        const choices = closed ? undefined : latest ?? opening;
        const constrained = Boolean(choices?.nextTools);
        const finalContext = closed ? memoryTaskAnswerContext(toolResults) : undefined;
        const finalMessages = finalContext ? [
          { role: 'system', content: '只按本轮已核验的 evidence 用中文回答。项目原文提供事实，若有个人格式原文，按其栏目和顺序组织答复。最后逐字列出每份所用 evidence 的 source 编号，说明仍缺的业务信息。' },
          { role: 'user', content: question }, { role: 'tool', tool_name: 'finish_memory_read', content: JSON.stringify(finalContext) },
          ...(draftFeedback.length ? messages.slice(-2) : []),
        ] : messages;
        const message = constrained ? await selectNext(tools, choices, currentGoal)
          : await chat(finalMessages, closed ? {} : { tools });
        if (!message.tool_calls?.length) {
          answer = message.content ?? '';
          const incomplete = latest?.status === 'continue' || latest?.status === 'duplicate';
          const missingCitations = Object.values(latest?.proof?.citations ?? {}).filter(source => !answer.includes(source));
          if (latest && !draftFeedback.length && (incomplete || missingCitations.length)) {
            // The host sees the model's draft; the MCP server only sees tool invocations.
            const feedback = { turnStatus: latest.status, proof: latest.proof, missingCitations };
            draftFeedback.push(feedback);
            messages.push(message, { role: 'system', content: '宿主收到一份答复草稿。请按最新轮次状态完成未决取证，或明确澄清；结束取证后按已核验的修订引用作答。' + JSON.stringify(feedback) });
            answer = '';
            continue;
          }
          break;
        }
        messages.push(message);
        for (const { function: action } of message.tool_calls) {
          const start = responses.length;
          const frame = await mcp.call('tools/call', { name: action.name, arguments: action.arguments });
          const blocks = frame.result?.content ?? [];
          const detail = frame.error ? JSON.stringify(frame.error) : blocks.map(block => block.text ?? '').join('\n');
          if (!frame.error && !frame.result?.isError && blocks.length === 1) {
            const item = JSON.parse(blocks[0].text);
            if (item.receiptManagedByHost === true) {
              latest = item;
              toolResults.push(item);
              currentGoal = action.arguments.goal;
            }
          }
          calls.push({ tool: action.name, selection: constrained ? 'model-selected-next-tool' : 'native-tool-call', args: action.arguments,
            ...(frame.error || frame.result?.isError ? { error: frame.error ?? detail } : {}),
            http: responses.slice(start) });
          messages.push({ role: 'tool', tool_name: action.name, content: detail });
        }
        limited = step === 7;
      }
    } catch (error) { modelError = String(error); }
    finally { child = await mcp.close(); }

    const explicit = new Set(calls.flatMap(call => call.http));
    const host = responses.filter(entry => !explicit.has(entry));
    const turns = await q(`select goal,status,remaining_calls,remaining_chars,metadata->'actions' as actions,
      metadata->'expanded' as expanded,metadata->'gaps' as gaps,expires_at from memory_read_turns where project_id=$1 and principal_id=$2`, [project.id, member.id]);
    const returned = responses.flatMap(entry => entry.evidence ?? []);
    const result = { model, modelDigest: installed.digest, question, modelSelectedNeeds: needs, draftFeedback, toolCatalog: selected?.map(tool => tool.name), instructions,
      project: { code: project.code, revision: card.source, indexWasReadable: true, bodyWasReadableByMember: true },
      preference: { source: preference.source, captureCode: queued.captureCode, scope: preference.scope },
      toolCount: calls.length, calls, host, turns, limited, modelError, child, answer,
      checks: {
        modelOpened: calls.flatMap(call => call.http).filter(entry => entry.receipt && !entry.input?.receipt).length,
        modelFinished: calls.some(call => call.http.some(entry => ['sufficient', 'clarify'].includes(entry.finish) && ['finished', 'clarify'].includes(entry.turnStatus))),
        hostFinished: host.some(entry => entry.finish === 'clarify' && entry.turnStatus === 'clarify'),
        hostContinuations: calls.flatMap(call => call.http).filter(entry => entry.input?.receipt && !entry.finish).length,
        documentIndexHit: returned.some(item => item.source === card.source && item.locator?.sourceCitation === card.source),
        documentBodyHit: returned.some(item => item.source === card.source && item.text?.includes('exhausted=true') && item.text?.includes('retry_attempt')),
        documentSnippetHit: responses.some(entry => entry.snippets?.some(item => item.source === card.source && item.text?.includes('exhausted=true'))),
        personalHit: returned.some(item => item.source === preference.source && item.scope === 'personal'),
        ...scoreMixedTaskAnswer(answer, card.source, preference.source, turns[0]?.goal),
      },
    };
    if (process.env.TSP_ACCEPTANCE_REPORT) writeFileSync(process.env.TSP_ACCEPTANCE_REPORT, JSON.stringify(result, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ model, modelDigest: result.modelDigest, modelSelectedNeeds: needs, question,
      draftFeedback, tools: calls.map(call => call.tool), checks: result.checks, turns, answer, modelError }, null, 2) + '\n');
    const checks = result.checks;
    if (modelError || child.code !== 0 || limited || turns.length !== 1 || !['finished','clarify'].includes(turns[0].status) || checks.modelOpened !== 1 ||
        !checks.modelFinished || checks.hostFinished || !(checks.documentBodyHit || checks.documentSnippetHit) || !checks.personalHit ||
        !checks.answerCitesDocument || !checks.answerCitesPreference || !checks.answerNamesOriginalTerms || !checks.answerUsesPersonalFormat ||
        !checks.answerStatesMissingBatchEvidence || !checks.answerIdentifiesBothConditions || !checks.diagnosisGoal ||
        !checks.noUnsupportedConfigChange) process.exitCode = 1;
  } finally {
    await api.close();
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  }
});
