import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemorySliceUseCases, createPersonalMemoryUseCases, createRequirementCollaborationUseCases, memoryRevocationHash } from '@team-synergy/application';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import { processNextMemoryCapture } from '../dist/memory-capture-queue.js';
import { buildServer } from '../dist/server.js';

const database = process.env.TSP_TEST_DATABASE_URL;
const cli = fileURLToPath(new URL('../../cli/dist/index.js', import.meta.url));
const preference = '我习惯留存退款审计日志。';

async function fixture(db) {
  const q = (query, params = []) => db.$client.query(query, params).then(result => result.rows[0]);
  const a = await q("select id,code from projects where name='Fixture A'");
  const b = await q("select id,code from projects where name='Fixture B'");
  const owner = await q("select id,code from users where account='integrity.fixture'");
  const actor = { projectCode: a.code, principalCode: owner.code };
  return { q, a, b, owner, actor, memory: createMemorySliceUseCases(db), personal: createPersonalMemoryUseCases(db) };
}

async function refundTopic(q, project, owner) {
  const feature = await q('select id from features where project_id=$1', [project.id]);
  const topic = await q("insert into requirement_topics(project_id,title,created_by,created_at,updated_at) values($1,'Refund',$2,now(),now()) returning code", [project.id, owner.id]);
  const requirement = await q("insert into requirements(feature_id,title,current_revision,state,owner_principal_id) values($1,'Refund',1,'draft',$2) returning id,code", [feature.id, owner.id]);
  await q("insert into requirement_revisions(requirement_id,revision,summary,acceptance_criteria,created_at) values($1,1,'Draft','[]',now())", [requirement.id]);
  return { topicCode: topic.code, requirementCode: requirement.code };
}

for (const applicability of ['project', 'account']) {
  test(`${applicability} tombstones survive ordinary edits and restoration of only one withdrawn root`, { skip: !database }, async () =>
    withIntegrityFixture(database, 'revocationroots', async db => {
      const { a, b, actor, memory, personal } = await fixture(db);
      const original = applicability === 'project' ? preference : '在所有项目中我习惯先读摘要。';
      const variant = original.replace(/。$/u, '！');
      const capture = async (projectCode, eventId, text) => memory.capture({
        ...actor, projectCode, sessionId: 'roots', eventId, sourceText: text,
        parts: [{ kind: 'preference', text, applicability }],
      });
      const otherOrigin = applicability === 'project' ? a.code : b.code;
      const first = (await capture(a.code, 'first', original)).items[0].source;
      const second = (await capture(otherOrigin, 'second', variant)).items[0].source;
      await personal.withdraw({ ...actor, source: first, expectedRevision: 1 });

      if (applicability === 'project') {
        const localB = (await capture(b.code, 'separate-project', original)).items[0].source;
        await personal.edit({ ...actor, source: localB, expectedRevision: 1, text: '我习惯复核备份。' });
      }
      await personal.edit({ ...actor, source: second, expectedRevision: 1, text: variant });
      await assert.rejects(capture(otherOrigin, 'after-active-edit', original), { code: 'memory_revoked_previously' });

      await personal.withdraw({ ...actor, source: second, expectedRevision: 2 });
      await personal.edit({ ...actor, source: first, expectedRevision: 2, text: original });
      await assert.rejects(capture(otherOrigin, 'after-first-restore', original), { code: 'memory_revoked_previously' });
      await personal.edit({ ...actor, source: second, expectedRevision: 3, text: variant });
      assert.equal((await capture(otherOrigin, 'after-last-restore', original)).items.length, 1);
    }));
}

test('manager withdrawal blocks recapture only for the original discussion author and project', { skip: !database }, async () =>
  withIntegrityFixture(database, 'revocationdiscussion', async db => {
    const { q, a, b, owner, actor, memory } = await fixture(db);
    const author = await q("insert into users(account,display_name,created_at) values('refund.author','Author',now()) returning id,code");
    for (const project of [a, b]) {
      await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'member','Author',now())", [project.id, author.id]);
    }
    const target = await refundTopic(q, a, owner);
    const authored = { projectCode: a.code, principalCode: author.code };
    const bound = { ...authored, ...target };
    const discussion = '我建议退款超过七天进入人工审核。';
    const event = (eventId, sourceText = discussion) => ({ sessionId: 'refund-discussion', eventId, sourceText,
      parts: [{ kind: 'discussion', text: sourceText }] });
    const command = { ...bound, ...await memory.inspect(bound), ...event('initial') };
    const captured = await memory.capture(command);
    const entryCode = captured.items[0].source;
    const topics = createRequirementCollaborationUseCases(db);
    const withdrawn = await topics.withdrawTopicEntry({ entryCode, principalCode: owner.code });
    assert.equal(withdrawn.ok, true, JSON.stringify(withdrawn));
    assert.equal(withdrawn.data.withdrawn_by_code, owner.code);
    assert.deepEqual(await q('select project_id,principal_id,scope,applicability,normalized_hash from memory_revocations'), {
      project_id: a.id, principal_id: author.id, scope: 'project', applicability: 'project', normalized_hash: memoryRevocationHash(discussion),
    });

    assert.deepEqual((await memory.replay(command)).items, []);
    await assert.rejects(memory.capture({ ...authored, ...event('recapture', discussion.replace(/。$/u, '！')) }), { code: 'memory_revoked_previously' });
    assert.equal((await memory.capture({ ...actor, ...event('manager') })).items.length, 1);
    assert.equal((await memory.capture({ ...authored, projectCode: b.code, ...event('other-project') })).items.length, 1);

    const nativeText = '我建议退款时保留原始交易编号。';
    const native = await topics.addTopicEntry({ ...target, principalCode: author.code, entryType: 'alternative', content: nativeText });
    assert.equal(native.ok, true, JSON.stringify(native));
    assert.equal((await topics.withdrawTopicEntry({ entryCode: native.data.entry_code, principalCode: owner.code })).ok, true);
    assert.equal((await memory.capture({ ...authored, ...event('after-native-withdrawal', nativeText) })).items.length, 1);
    assert.equal((await topics.addTopicEntry({ ...target, principalCode: author.code, entryType: 'alternative', content: discussion })).ok, true);
  }));

test('withdrawal skips new synchronous and retried events while a bound Codex Hook advances to explicit adoption', { skip: !database }, async t =>
  withIntegrityFixture(database, 'revocationingress', async db => {
    const { q, a, owner, actor, personal } = await fixture(db);
    const token = 'revocation-fixture-device';
    await q('insert into devices(principal_id,device_name,credential_hash,created_at) values($1,$2,$3,$2)',
      [owner.id, 'fixture', createHash('sha256').update(token).digest('hex')]);
    const headers = { authorization: `Bearer ${token}` };
    const route = `/projects/${a.code}/memory`;
    const { topicCode, requirementCode } = await refundTopic(q, a, owner);

    const extractionInputs = [];
    const model = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const clauses = JSON.parse(JSON.parse(body).messages[1].content);
      extractionInputs.push(...clauses.map(({ text }) => text));
      const items = clauses.map(({ id, text }) => ({ id, label: text.startsWith('我建议') ? 'discussion' : 'preference' }));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ message: { content: JSON.stringify({ items }) } }));
    });
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    t.after(() => new Promise(resolve => model.close(resolve)));
    const env = { TSP_MEMORY_ENABLED: '1', TSP_MEMORY_PROVIDER: 'ollama', TSP_MEMORY_ENGINES_FILE: '',
      TSP_MEMORY_BASE_URL: `http://127.0.0.1:${model.address().port}` };
    const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    const app = await buildServer({ db, logger: false });
    try {
      const api = await app.listen({ host: '127.0.0.1', port: 0 });
      const post = (suffix, payload) => app.inject({ method: 'POST', url: route + suffix, headers, payload });
      const event = { sessionId: 'initial', eventId: 'first', sourceText: preference };
      const initial = await post('/captures', event);
      assert.equal(initial.statusCode, 200, initial.body);
      const source = initial.json().data.items[0].source;
      const queued = await post('/capture-events', { ...event, eventId: 'retry' });
      assert.equal(queued.statusCode, 202, queued.body);
      const captureCode = queued.json().data.captureCode;
      await processNextMemoryCapture(db, async () => { throw new Error('fixture classifier unavailable'); });
      await personal.withdraw({ ...actor, source, expectedRevision: 1 });

      const replayed = await post('/captures', event);
      assert.equal(replayed.statusCode, 200);
      assert.equal(replayed.json().data.replayed, true);
      assert.deepEqual(replayed.json().data.items, []);
      const recapture = await post('/captures', { ...event, eventId: 'new' });
      assert.equal(recapture.statusCode, 422, recapture.body);
      assert.equal(recapture.json().error.code, 'memory_revoked_previously');
      assert.equal((await post(`/captures/${captureCode}/retry`)).json().data.status, 'pending');
      const skipped = await processNextMemoryCapture(db, async text => [{ kind: 'preference', text }]);
      assert.deepEqual(skipped, { captureCode, status: 'skipped', errorCode: 'memory_revoked_previously' });
      assert.equal((await post(`/captures/${captureCode}/retry`)).statusCode, 409);

      const directory = await mkdtemp(path.join(tmpdir(), 'tsp-revoked-hook-'));
      t.after(async () => {
        assert.equal(path.dirname(directory), path.resolve(tmpdir()));
        await rm(directory, { recursive: true, force: true });
      });
      const cwd = path.join(directory, 'work'), account = path.join(directory, 'account'), codex = path.join(directory, 'codex');
      const transcript = path.join(codex, 'sessions', 'refund.jsonl');
      await Promise.all([path.join(cwd, '.agent'), account, path.dirname(transcript)].map(folder => mkdir(folder, { recursive: true })));
      await writeFile(path.join(account, 'auth.json'), JSON.stringify({ api_url: api, user_code: owner.code, device_token: token, device_name: 'fixture' }));
      await writeFile(path.join(cwd, '.agent', 'bound-project.yaml'), `project_code: ${a.code}\napi_url: ${api}\nbound_at: now\n`);
      const session = 'revoked-hook-fixture';
      const metadata = JSON.stringify({ type: 'session_meta', payload: { id: session, cwd } }) + '\n';
      await writeFile(transcript, metadata);
      async function run(args, input = '') {
        const child = spawn(process.execPath, [cli, 'memory', ...args], {
          cwd, env: { ...process.env, ACP_API_URL: api, AGENTCTL_HOME: account, CODEX_HOME: codex }, windowsHide: true,
        });
        const done = once(child, 'close');
        let out = '', error = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
        child.stdin.end(input);
        assert.equal((await done)[0], 0, error + out);
        return out;
      }
      await run(['bind', '--topic', topicCode, '--requirement', requirementCode, '--session', session, '--transcript', transcript]);
      const proposal = '我建议退款超过七天进入人工审核。';
      const adoption = '确认采纳：退款超过七天进入人工审核。';
      await q("insert into memory_revocations(project_id,principal_id,scope,normalized_hash) values($1,$2,'project',$3)", [a.id, owner.id, memoryRevocationHash(adoption)]);
      const turn = message => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n';
      await writeFile(transcript, metadata + turn(preference) + turn(proposal) + turn(adoption));
      const hook = JSON.stringify({ hook_event_name: 'Stop', session_id: session, cwd, transcript_path: transcript });
      await run(['hook'], hook);
      await run(['hook'], hook);
      const sync = JSON.parse(await run(['sync', '--session', session])).data;
      assert.deepEqual([sync.appended, sync.skipped], [0, 0]);
      assert.equal(extractionInputs.filter(text => text === preference).length, 3, 'a skipped hook event is processed only once');
      assert.equal((await q("select count(*)::int as n from memory_fragments where state='preference'")).n, 2);
      assert.equal((await q("select count(*)::int as n from memory_fragments where state='confirmed'")).n, 1);
    } finally {
      await app.close();
    }
  }));
