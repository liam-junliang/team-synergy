import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withIntegrityFixture } from '../../../scripts/orphan-fixture.mjs';
import {
  createMemoryCenterUseCases, createMemoryExperienceUseCases, createMemorySliceUseCases,
  createProjectPolicyUseCases, createProjectUseCasesProject, createProjectWikiGraphUseCases,
} from '../dist/index.js';

const database = process.env.TSP_TEST_DATABASE_URL;
async function fixture(db) {
  const query = (text, params) => db.$client.query(text, params).then(result => result.rows);
  const projects = await query('select id, code, team_id from projects order by id');
  const [owner] = await query("select code from users where account='integrity.fixture'");
  const [member] = await query("insert into users(account,display_name,created_at) values('memory.reader','Reader',now()) returning id,code");
  await query("insert into team_members(team_id,principal_id,role,display_name,created_at) values($1,$2,'member','Reader',now())", [projects[0].team_id, member.id]);
  await query("update projects set member_policy='team_write'");
  const actor = { principalCode: member.code, projectCode: projects[0].code };
  const memory = createMemorySliceUseCases(db);
  const text = '我习惯保留原始记录。';
  await memory.capture({ ...actor, sessionId: 'private', eventId: 'one', sourceText: text, parts: [{ kind: 'preference', text }] });
  const center = createMemoryCenterUseCases(db);
  const wiki = createProjectWikiGraphUseCases(db);
  return { actor, owner, member, projects, memory, center, wiki };
}

for (const view of ['center', 'graph']) {
  test(`${view} never combines old team access with a later private project name`, { skip: !database }, async t =>
    withIntegrityFixture(database, 'memoryacl' + view, async db => {
      const { actor, owner, center, wiki } = await fixture(db);
      const read = () => view === 'center' ? center.read({ principalCode: actor.principalCode }) : wiki.getPersonalGraph(actor);
      const ownerActor = { ...actor, principalCode: owner.code };
      let paused = false, spy;
      // Commit real governance changes after the reader resolves its visible project IDs.
      db.$client.once('acquire', client => {
        const query = client.query;
        spy = t.mock.method(client, 'query', async function (...args) {
          const result = await Reflect.apply(query, this, args);
          if (!paused && /"access" on .*"projects"\."id"/i.test(args[0]?.text ?? args[0])) {
            paused = true;
            const policy = await createProjectPolicyUseCases(db).updatePolicy({ ...ownerActor, memberPolicy: 'private' });
            assert.equal(policy.ok, true);
            const rename = await createProjectUseCasesProject(db).updateProject({ ...ownerActor, name: 'AFTER_REVOKE' });
            assert.equal(rename.ok, true);
          }
          return result;
        });
      });
      const current = await read().finally(() => spy?.mock.restore());
      assert.ok(paused, 'the permission lookup must overlap the policy change');
      assert.doesNotMatch(JSON.stringify(current), /AFTER_REVOKE/);
      assert.match(JSON.stringify(current), /Fixture A/);
      const next = await read();
      assert.doesNotMatch(JSON.stringify(next), /AFTER_REVOKE|Fixture A/);
      if (view === 'graph') assert.match(JSON.stringify(next), /历史项目/);
      else await assert.rejects(center.read(actor), { code: 'project_forbidden' });
    }));
}

test('project details and multi-project personal evidence do not invert governance locks', { skip: !database }, async () =>
  withIntegrityFixture(database, 'memoryreadorder', async db => {
    const { actor, member, projects, memory, center, wiki } = await fixture(db);
    for (const project of projects) {
      const target = { ...actor, projectCode: project.code };
      const text = '连接超时后刷新可以恢复。';
      const event = await memory.capture({ ...target, sessionId: 'public', eventId: 'lead', sourceText: text,
        parts: [{ kind: 'discussion', text }] });
      await createMemoryExperienceUseCases(db).propose({ ...target, scope: 'personal', eventId: 'experience',
        conditions: { system: 'Gateway', version: 'v2', symptom: '连接超时' }, recommendation: '刷新',
        observation: text, evidence: [{ kind: 'memory', source: event.items[0].source, quote: text }] });
    }
    const writer = await db.$client.connect();
    try {
      for (const read of [() => center.read(actor), () => wiki.getPersonalGraph(actor)]) {
        await writer.query('begin');
        await writer.query('select pg_advisory_xact_lock(hashtext($1)::bigint)', ['project:' + projects[0].id]);
        let done = false;
        const pending = read().then(value => ({ value }), error => ({ error })).finally(() => { done = true; });
        try {
          const deadline = Date.now() + 5000;
          while (!done) {
            const wait = await writer.query(`select 1 from pg_locks where locktype='advisory' and not granted
              and pg_backend_pid()=any(pg_blocking_pids(pid))`);
            if (wait.rowCount) break;
            assert.ok(Date.now() < deadline, 'reader must complete or reach the project lock');
            await delay(10);
          }
          await writer.query('select id from users where id=$1 for update', [member.id]);
        } finally {
          await writer.query('rollback');
          await pending;
        }
        const { value, error } = await pending;
        if (error) throw error;
        if (value.nodes) {
          const nodes = value.nodes.filter(node => node.kind === 'personal_experience');
          assert.equal(nodes.length, 2);
          assert.ok(nodes.every(node => node.projectRefs[0].readable && node.summary.includes('刷新可以恢复')));
        } else assert.equal(value.selectedProject.materials.projectCode, actor.projectCode);
      }
    } finally { writer.release(); }
  }));
