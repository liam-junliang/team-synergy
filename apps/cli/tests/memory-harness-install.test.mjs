import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { installedSessionConfig } from '../dist/memory-harness-install.js';
import { nativeCaptureEventId } from '../dist/memory-native-capture.js';

import {harnessFixture} from './memory-harness-fixture.mjs';

function nativeTranscript(f, session, changes = {}) {
  const file = path.join(f.home, 'sessions', session + '.jsonl');
  const meta = { id: session, cwd: f.cwd, source: 'exec', cli_version: '0.145.0', ...changes };
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: meta }) + '\n');
  return { file, append(turn, body) {
    for (const row of [{ type: 'turn_context', payload: { turn_id: turn } },
      { type: 'event_msg', payload: { type: 'user_message', message: body, images: [], local_images: [], audio: [], local_audio: [], text_elements: [] } }]) {
      appendFileSync(file, JSON.stringify(row) + '\n');
    }
  } };
}
const event = (f, transcript, session, name, extra = {}) => ({ hook_event_name: name, cwd: f.cwd, transcript_path: transcript.file,
  session_id: session, ...(name === 'SessionStart' ? { source: 'startup' } : {}), ...extra });
function localRows(installation, session) {
  const config = installedSessionConfig(installation, session);
  const hash = createHash('sha256').update(JSON.stringify([config.owner, config.harness, config.hostSessionId, config.memorySession])).digest('hex');
  const file = path.join(config.memberHome, 'memory-native-outbox', hash + '.sqlite');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2500');
    return db.prepare('SELECT event_id,source_text,state FROM events').all();
  } finally { db.close(); }
}
async function waitForPosts(f, count) {
  const deadline = Date.now() + 6000;
  while (f.posts.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(f.posts.length, count);
  await new Promise(resolve => setTimeout(resolve, 150));
}

test('persistent install preserves foreign hooks and config, requires host trust and removes only its own entries', async t => {
  const f = await harnessFixture(t), hooks = path.join(f.home, 'hooks.json');
  const foreign = { hooks: [{ type: 'command', command: 'omx existing-hook' }] };
  writeFileSync(hooks, JSON.stringify({ hooks: { Stop: [foreign] }, description: 'keep me' }));
  writeFileSync(path.join(f.home, 'config.toml'), 'existing = "unchanged"\n');
  writeFileSync(path.join(f.home, 'hook-trust.json'), 'TRUST-SENTINEL');
  const installed = await f.install(); assert.equal(installed.code, 0, installed.error);
  const info = installed.value.data;
  assert.equal(info.collectionObserved, false); assert.match(info.hookTrust, /review/);
  assert.equal(readFileSync(path.join(f.home, 'config.toml'), 'utf8'), 'existing = "unchanged"\n');
  assert.equal(readFileSync(path.join(f.home, 'hook-trust.json'), 'utf8'), 'TRUST-SENTINEL');
  assert.equal(JSON.parse(readFileSync(info.backupFile, 'utf8')).description, 'keep me');
  const current = JSON.parse(readFileSync(hooks, 'utf8')); assert.deepEqual(current.hooks.Stop[0], foreign);
  current.hooks.Stop.push({ hooks: [{ type: 'command', command: 'later user hook' }] }); writeFileSync(hooks, JSON.stringify(current));
  const diagnosis = await f.run(['doctor', '--harness', 'codex']);
  assert.equal(diagnosis.value.data.status, 'awaiting_new_session'); assert.match(diagnosis.value.data.hookTrust, /unknown/);
  assert.equal((await f.install()).value.error.code, 'memory_harness_already_installed');
  assert.equal((await f.run(['uninstall', '--harness', 'codex'])).code, 0);
  const removed = JSON.parse(readFileSync(hooks, 'utf8')); assert.equal(removed.hooks.Stop.length, 2); assert.deepEqual(removed.hooks.Stop[0], foreign);
  assert.equal((await f.run(['doctor', '--harness', 'codex'])).value.data.status, 'memory_harness_not_installed');
});

test('missing identity, unbound projects, unknown versions and revoked credentials never install or mutate host settings', async t => {
  const f = await harnessFixture(t), config = path.join(f.home, 'hooks.json');
  writeFileSync(f.runtime, "console.log('codex-cli 0.146.0');\n");
  assert.equal((await f.install()).value.error.code, 'memory_harness_version_unsupported'); assert.equal(existsSync(config), false);
  writeFileSync(f.runtime, "console.log('codex-cli 0.145.0');\n"); f.setAuthorized(false);
  assert.equal((await f.install()).value.error.code, 'login_required'); assert.equal(existsSync(config), false); f.setAuthorized(true);
  const authFile = path.join(f.member, 'auth.json'); writeFileSync(authFile, '{}');
  assert.equal((await f.install()).value.error.code, 'login_required'); assert.equal(existsSync(config), false);
  writeFileSync(authFile, JSON.stringify(f.auth)); rmSync(path.join(f.cwd, '.agent', 'bound-project.yaml'));
  assert.equal((await f.install()).value.error.code, 'project_binding_required'); assert.equal(existsSync(config), false);
});

test('persistent install fails closed on disabled, denied or malformed capture preflight', async t => {
  const f = await harnessFixture(t), config = path.join(f.home, 'hooks.json');
  for (const preflight of [{ serviceEnabled: false, allowed: false, reason: 'memory_capture_disabled' },
    { serviceEnabled: true, allowed: false, reason: 'memory_forbidden' }]) {
    f.setPreflight(preflight);
    assert.equal((await f.install()).value.error.code, preflight.reason);
    const { data } = (await f.run(['doctor', '--harness', 'codex'])).value;
    assert.equal(data.status, preflight.reason);
    assert.deepEqual(data.capturePreflight, preflight);
    assert.equal(existsSync(config), false);
  }
  f.setPreflight({ serviceEnabled: false, allowed: true, reason: null });
  assert.equal((await f.install()).value.error.code, 'api_bad_response');
  assert.equal(existsSync(config), false);
  assert.equal(f.posts.length, 0);
});

test('doctor distinguishes delivery failure from server receipt and clears it after retry', async t => {
  const f = await harnessFixture(t), installed = (await f.install()).value.data;
  const registration = JSON.parse(readFileSync(installed.installationFile, 'utf8'));
  const scope = installedSessionConfig(registration, 'delivery-session');
  const args = ['--harness', scope.harness, '--host-session', scope.hostSessionId, '--session', scope.memorySession, '--owner', scope.owner];
  const eventId = nativeCaptureEventId('codex', scope.hostSessionId, 'operator-turn');
  assert.equal((await f.run(['enqueue', ...args], { ready: true,
    event: { eventId, nativeMessageId: 'operator-turn', sourceText: 'PRIVATE-OPERATOR-SOURCE' } })).code, 0);
  f.setDeliveryFailure(true);
  assert.equal((await f.run(['drain', ...args])).value.data.errorCode, 'fixture_delivery_unavailable');
  const failed = (await f.run(['doctor', '--harness', 'codex'])).value.data;
  assert.equal(failed.remoteDelivery, 'local_delivery_failed');
  assert.equal(failed.deliveryErrorCode, 'fixture_delivery_unavailable');
  assert.equal(failed.latestCapture, null);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE-/);
  f.setDeliveryFailure(false);
  assert.equal((await f.run(['drain', ...args])).value.data.accepted, 1);
  assert.equal(f.posts.length, 1);
  const recovered = (await f.run(['doctor', '--harness', 'codex'])).value.data;
  assert.equal(recovered.remoteDelivery, 'verified_server_receipt');
  assert.equal(recovered.deliveryErrorCode, null);
  assert.equal(recovered.latestCapture.status, 'pending');
});

test('Codex digests stage without body, verified native turns span new sessions and replay exactly once', async t => {
  const f = await harnessFixture(t), installed = (await f.install()).value.data;
  const registration = JSON.parse(readFileSync(installed.installationFile, 'utf8'));
  for (const session of ['first-session', 'second-session']) {
    const transcript = nativeTranscript(f, session);
    transcript.append('old-turn', 'HISTORICAL-BODY-DO-NOT-IMPORT');
    const invoke = input => f.run(['event', '--installation', installed.installationFile], input);
    assert.deepEqual((await invoke(event(f, transcript, session, 'SessionStart'))).value, {});
    const body = 'Verified operator input ' + session;
    const prompt = event(f, transcript, session, 'UserPromptSubmit', { turn_id: 'current-turn', prompt: body });
    await invoke(prompt); await invoke(prompt); assert.deepEqual(localRows(registration, session), []);
    transcript.append('current-turn', body);
    const stop = event(f, transcript, session, 'Stop', { turn_id: 'current-turn', stop_hook_active: false });
    assert.deepEqual((await invoke(stop)).value, {}); await invoke(stop);
    const rows = localRows(registration, session); assert.equal(rows.length, 1); assert.equal(rows[0].source_text, body);
  }
  await waitForPosts(f, 2);
  assert.notEqual(f.posts[0].sessionId, f.posts[1].sessionId);
  assert.ok(f.posts.every(row => !row.sourceText.includes('HISTORICAL')));
  assert.doesNotMatch(readFileSync(registration.auditFile, 'utf8'), /Verified operator input|HISTORICAL-BODY/);
  f.setCaptureStatus('skipped');
  const { data } = (await f.run(['doctor', '--harness', 'codex'])).value;
  assert.equal(data.remoteDelivery, 'verified_server_receipt');
  assert.equal(data.latestCapture.captureCode, '2'.padStart(20, '0'));
  assert.equal(data.latestCapture.status, 'skipped');
  assert.equal(data.latestCapture.statusSource, 'server');
  assert.equal(data.latestCapture.errorCode, 'memory_no_material');
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE-SERVER|Verified operator input/);
  f.setCaptureStatus(null);
  const offline = (await f.run(['doctor', '--harness', 'codex'])).value.data;
  assert.equal(offline.remoteDelivery, 'acknowledged_status_unavailable');
  assert.equal(offline.latestCapture.statusSource, 'delivery_receipt');
  assert.equal(offline.latestCapture.refreshErrorCode, 'memory_capture_not_found');
});

test('Codex lifecycle sends an observed test through the local outbox and live API to private experience',
  { skip: !process.env.TSP_TEST_DATABASE_URL, timeout: 60000 }, async t => {
    const { withIntegrityFixture } = await import('../../../scripts/orphan-fixture.mjs');
    const { createTestingUseCases } = await import('@team-synergy/application');
    const { buildServer } = await import('../../core-api/dist/server.js');
    const { processNextMemoryCapture } = await import('../../core-api/dist/memory-capture-queue.js');
    const f = await harnessFixture(t);
    const previousEnabled = process.env.TSP_MEMORY_ENABLED;
    t.after(() => {
      if (previousEnabled === undefined) delete process.env.TSP_MEMORY_ENABLED;
      else process.env.TSP_MEMORY_ENABLED = previousEnabled;
    });
    process.env.TSP_MEMORY_ENABLED = '1';
    await withIntegrityFixture(process.env.TSP_TEST_DATABASE_URL, 'codexexperiencehook', async db => {
      const q = (text, values = []) => db.$client.query(text, values).then(result => result.rows[0]);
      const project = await q("select id,code from projects where name='Fixture A'");
      await q('update projects set experience_recall_enabled=true where id=$1', [project.id]);
      const owner = await q("select id,code from users where account='integrity.fixture'");
      const task = await q("select code from tasks where title='Fixture task'");
      const peer = await q("insert into users(account,display_name,created_at) values('hook.peer','Peer',now()) returning id,code");
      await q("insert into members(project_id,principal_id,role,display_name,created_at) values($1,$2,'viewer','Peer',now())", [project.id, peer.id]);
      const device = async user => {
        const token = 'codex-experience-hook-' + user.code;
        await q("insert into devices(principal_id,device_name,credential_hash,created_at) values($1,'hook-fixture',$2,now())",
          [user.id, createHash('sha256').update(token).digest('hex')]);
        return token;
      };
      const token = await device(owner), peerToken = await device(peer);
      const actor = { projectCode: project.code, principalCode: owner.code };
      const conditions = { system: '结算服务', version: 'v3.2', symptom: '结算等待超时' };
      const action = '检查连接池指标', observation = '连接等待时间恢复正常';
      const testing = createTestingUseCases(db);
      const definition = await testing.createCase({ ...actor, input: { title: conditions.symptom, steps: [{ action, expected: observation }] } });
      assert.equal(definition.ok, true, JSON.stringify(definition));
      const execution = await testing.createExecution({ ...actor, input: { title: '连接池验证', environment: conditions.system,
        tested_version: conditions.version, task_code: task.code, results: [{ case_code: definition.data.code,
          case_revision: definition.data.current_revision, result: 'pass', actual_result: observation }] } });
      assert.equal(execution.ok, true, JSON.stringify(execution));
      const original = execution.data.results[0].result_code;
      const body = `实测记录 ${original}：${action} → ${observation}`;

      const app = await buildServer({ db, logger: false });
      try {
        const api = await app.listen({ host: '127.0.0.1', port: 0 });
        f.env.TSP_API_URL = api;
        writeFileSync(path.join(f.member, 'auth.json'), JSON.stringify({ ...f.auth, api_url: api, user_code: owner.code, device_token: token }));
        writeFileSync(path.join(f.cwd, '.agent', 'bound-project.yaml'), `project_code: ${project.code}\napi_url: ${api}\nbound_at: fixture\n`);
        const request = async (route, payload, credential = token) => {
          const response = await fetch(`${api}/projects/${project.code}/memory/${route}`, { signal: AbortSignal.timeout(5000),
            method: payload === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${credential}`,
              ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
            ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
          const result = await response.json();
          assert.equal(response.status, route === 'capture-events' ? 202 : 200, JSON.stringify(result));
          return result.data;
        };
        const installed = await f.install();
        assert.equal(installed.code, 0, JSON.stringify(installed.value));
        const installationFile = installed.value.data.installationFile;
        const registration = JSON.parse(readFileSync(installationFile, 'utf8'));
        const session = 'experience-hook-session';
        const transcript = nativeTranscript(f, session);
        // Exercise the installed CLI lifecycle with native-format callbacks and transcript, without a model host.
        const invoke = (name, extra) => f.run(['event', '--installation', installationFile], event(f, transcript, session, name, extra));
        assert.deepEqual((await invoke('SessionStart')).value, {});
        async function submit(turn) {
          await invoke('UserPromptSubmit', { turn_id: turn, prompt: body });
          transcript.append(turn, body);
          const stop = { turn_id: turn, stop_hook_active: false };
          assert.deepEqual((await invoke('Stop', stop)).value, {});
          return stop;
        }
        async function acceptedJob(turn) {
          const expected = nativeCaptureEventId('codex', session, turn);
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            const job = await q('select code,status,payload_json from memory_capture_jobs where event_key=$1', [expected]);
            if (job && localRows(registration, session).some(row => row.event_id === expected && row.state === 'accepted')) {
              assert.equal(JSON.parse(job.payload_json).sourceText, body);
              assert.equal(job.status, 'pending');
              return job;
            }
            await new Promise(resolve => setTimeout(resolve, 30));
          }
          assert.fail('native outbox did not record an accepted receipt for the real capture-events job');
        }

        const stop = await submit('first-observation');
        const job = await acceptedJob('first-observation');
        assert.deepEqual(await processNextMemoryCapture(db), { captureCode: job.code, status: 'completed' });
        const receipt = await request(`captures/${job.code}`);
        assert.equal(receipt.resultCurrent, true);
        assert.deepEqual(receipt.result.items, []);
        const [clue] = await request('experiences/search', { scope: 'personal', conditions });
        assert.equal(clue.state, 'clue');
        assert.equal(clue.independentCount, 1);
        assert.equal(clue.evidence[0].source, original);
        assert.equal(receipt.result.experience.experience, clue.experience);
        assert.equal(receipt.result.experience.source, clue.source);
        assert.deepEqual(await request('experiences/search', { scope: 'project', conditions }), []);
        assert.deepEqual(await request('experiences/search', { scope: 'personal', conditions }, peerToken), []);
        assert.deepEqual(await request('experiences/search', { scope: 'project', conditions }, peerToken), []);
        assert.equal((await q('select count(*)::int as n from memory_fragments')).n, 0);

        await invoke('Stop', stop);
        const sameEvent = await request('capture-events', JSON.parse(job.payload_json));
        assert.equal(sameEvent.captureCode, job.code);
        assert.equal(sameEvent.result.experience.experience, clue.experience);
        assert.equal(await processNextMemoryCapture(db), null);
        assert.equal(localRows(registration, session).length, 1);
        assert.equal((await q('select count(*)::int as n from memory_capture_jobs')).n, 1);
        assert.equal((await q('select count(*)::int as n from memory_experience_revisions')).n, 1);

        const withdrawn = await request('experiences/manage', { scope: 'personal', experience: clue.experience, operation: 'withdraw',
          expectedRevision: clue.revision, eventId: 'withdraw-hook-experience', reason: '本人撤回实测经验' });
        assert.equal(withdrawn.state, 'withdrawn');
        assert.equal((await request(`captures/${job.code}`)).result.experience, undefined);
        assert.equal((await request('capture-events', JSON.parse(job.payload_json))).result.experience, undefined);
        await submit('new-observation-after-withdrawal');
        const newJob = await acceptedJob('new-observation-after-withdrawal');
        assert.notEqual(newJob.code, job.code);
        assert.deepEqual(await processNextMemoryCapture(db), { captureCode: newJob.code, status: 'skipped', errorCode: 'memory_no_material' });
        assert.equal((await request(`captures/${newJob.code}`)).result, undefined);
        assert.deepEqual(await request('experiences/search', { scope: 'personal', conditions }), []);
        assert.deepEqual(await request('experiences/search', { scope: 'project', conditions }), []);
        assert.equal((await q('select count(*)::int as n from memory_experiences')).n, 1);
        assert.equal((await q('select count(*)::int as n from memory_experience_revisions')).n, 2);
        assert.equal((await q('select count(*)::int as n from memory_fragments')).n, 0);
        assert.deepEqual(f.posts, [], 'the fake fixture API must never receive the native event');
      } finally { await app.close(); }
    });
  });

test('Codex rejects subagents, unverified Desktop versions, mirrors, automatic continuations and account changes', async t => {
  const f = await harnessFixture(t), installed = (await f.install()).value.data;
  const registration = JSON.parse(readFileSync(installed.installationFile, 'utf8'));
  const invoke = input => f.run(['event', '--installation', installed.installationFile], input);
  for (const [session, metadata] of [['child', { source: { subagent: { thread_spawn: { parent_thread_id: 'root' } } } }],
    ['desktop', { source: 'vscode', cli_version: '0.170.0-alpha.1' }]]) {
    const transcript = nativeTranscript(f, session, metadata);
    const denied = await invoke(event(f, transcript, session, 'SessionStart'));
    assert.match(denied.value.systemMessage, /memory_codex_(source_not_operator|version_unsupported)/);
    assert.deepEqual(localRows(registration, session), []);
  }
  const transcript = nativeTranscript(f, 'root'); await invoke(event(f, transcript, 'root', 'SessionStart'));
  await invoke(event(f, transcript, 'root', 'UserPromptSubmit', { turn_id: 'mirror', prompt: 'retrieval mirror' }));
  appendFileSync(transcript.file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'retrieval mirror' }] } }) + '\n');
  assert.match((await invoke(event(f, transcript, 'root', 'Stop', { turn_id: 'mirror', stop_hook_active: false }))).value.systemMessage, /unconfirmed/);
  await invoke(event(f, transcript, 'root', 'UserPromptSubmit', { turn_id: 'auto', prompt: 'automatic continuation' }));
  transcript.append('auto', 'automatic continuation'); await invoke(event(f, transcript, 'root', 'Stop', { turn_id: 'auto', stop_hook_active: true }));
  assert.deepEqual(localRows(registration, 'root'), []);
  writeFileSync(path.join(f.member, 'auth.json'), JSON.stringify({ ...f.auth, user_code: 'another', device_token: 'other-device' }));
  assert.match((await invoke(event(f, transcript, 'root', 'SessionStart'))).value.systemMessage, /memory_binding_changed/);
  assert.equal(f.posts.length, 0);
});

test('verified Desktop alpha typed operator events require root turn attribution and ignore raw user mirrors', async t => {
  const f = await harnessFixture(t);
  const version = '0.171.0-alpha.13';
  writeFileSync(f.runtime, `console.log('codex-cli ${version}');\n`);
  const installed = (await f.install()).value.data, registration = JSON.parse(readFileSync(installed.installationFile, 'utf8'));
  const invoke = input => f.run(['event', '--installation', installed.installationFile], input);
  for (const [session, override] of [['desktop', {}], ['delegated', { initiating_agent_path: ['root', 'child'] }],
    ['continuation', { parent_turn_id: 'earlier-turn', turn_trigger: 'stop_hook' }]]) {
    const transcript = nativeTranscript(f, session, { source: 'vscode', cli_version: version });
    const turn = 'native-turn', body = 'Native operator ' + session;
    // Verified real host order: task metadata exists before SessionStart, but
    // the typed user event appears only after UserPromptSubmit returns.
    appendFileSync(transcript.file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn, turn_attribution: {
      turn_id: turn, root_turn_id: turn, parent_turn_id: null, initiating_agent_path: null, turn_trigger: null, ...override } } }) + '\n');
    await invoke(event(f, transcript, session, 'SessionStart'));
    const prompted = await invoke(event(f, transcript, session, 'UserPromptSubmit', { turn_id: turn, prompt: body }));
    const rows = [
      { type: 'turn_context', payload: { turn_id: turn } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: turn, item: { type: 'UserMessage',
        content: [{ type: 'text', text: body, text_elements: [] }] } } },
      { type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'AUTOMATIC-MIRROR' }] } },
    ];
    for (const row of rows) appendFileSync(transcript.file, JSON.stringify(row) + '\n');
    const result = await invoke(event(f, transcript, session, 'Stop', { turn_id: turn, stop_hook_active: false }));
    if (session === 'desktop') { assert.deepEqual(result.value, {}); assert.equal(localRows(registration, session)[0].source_text, body); }
    else { assert.match(prompted.value.systemMessage, /source_not_operator/); assert.deepEqual(localRows(registration, session), []); }
  }
  await waitForPosts(f, 1);
});

test('DSH patch arrays and OpenCode native plugin lists preserve foreign entries through install and uninstall', async t => {
  for (const [harness, version] of [['dsh', '0.2.1-rc.2'], ['dsh', '0.2.2-rc.5'], ['opencode', '1.14.21']]) {
    const f = await harnessFixture(t);
    writeFileSync(f.runtime, `console.log('${version}');\n`);
    const configFile = path.join(f.home, harness === 'dsh' ? 'cordis.patch.yml' : 'opencode.json');
    const foreign = harness === 'dsh' ? [{ insert: [{ id: 'existing-mcp', name: 'keep-me' }] }] : { plugin: ['file:///existing.mjs'], model: 'keep-me' };
    writeFileSync(configFile, JSON.stringify(foreign));
    const installed = await f.install(harness); assert.equal(installed.code, 0, installed.error);
    const updated = JSON.parse(readFileSync(configFile, 'utf8'));
    assert.equal(harness === 'dsh' ? updated.length : updated.plugin.length, 2);
    assert.equal((await f.run(['uninstall', '--harness', harness])).code, 0);
    assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), foreign);
  }
});

test('Codex compaction checkpoints skip old mirrored context and resume does not duplicate accepted events', async t => {
  const f = await harnessFixture(t), installed = (await f.install()).value.data;
  const registration = JSON.parse(readFileSync(installed.installationFile, 'utf8'));
  const transcript = nativeTranscript(f, 'compact-session'), invoke = input => f.run(['event', '--installation', installed.installationFile], input);
  await invoke(event(f, transcript, 'compact-session', 'SessionStart'));
  appendFileSync(transcript.file, JSON.stringify({ type: 'response_item', payload: { role: 'user', content: 'OLD-MIRROR'.repeat(220000) } }) + '\n');
  await invoke(event(f, transcript, 'compact-session', 'SessionStart', { source: 'compact' }));
  const body = 'New operator text after compaction';
  await invoke(event(f, transcript, 'compact-session', 'UserPromptSubmit', { turn_id: 'new-turn', prompt: body }));
  transcript.append('new-turn', body);
  const stop = event(f, transcript, 'compact-session', 'Stop', { turn_id: 'new-turn', stop_hook_active: false });
  assert.deepEqual((await invoke(stop)).value, {}); await waitForPosts(f, 1);
  await invoke(event(f, transcript, 'compact-session', 'SessionStart', { source: 'resume' })); await invoke(stop);
  assert.equal(localRows(registration, 'compact-session').length, 1);
  assert.equal(localRows(registration, 'compact-session')[0].source_text, body); assert.equal(f.posts.length, 1);
});
