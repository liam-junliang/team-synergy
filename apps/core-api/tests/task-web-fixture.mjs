import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import {
  closeTestDb, insertFeature, insertProject, insertProjectMember, insertTeam,
  insertTeamMember, insertUser, openTestDb,
} from './test-db.mjs';

export async function setupTaskWorkflow(t) {
  const db = await openTestDb();
  t.after(() => closeTestDb(db));
  const created_at = new Date().toISOString();
  const team = await insertTeam(db, { name: 'Workflow test team', created_at });
  const project = await insertProject(db, { team_id: team.id, name: 'Workflow test project', member_policy: 'private', created_at });
  const actors = {};
  for (const [account, role] of [['owner', 'owner'], ['original', 'member'], ['next', 'member'], ['viewer', 'viewer']]) {
    const user = await insertUser(db, { account, display_name: account, status: 'active', created_at });
    await insertTeamMember(db, { team_id: team.id, principal_id: user.id, role: role === 'owner' ? 'owner' : 'member', display_name: account, created_at });
    await insertProjectMember(db, { project_id: project.id, principal_id: user.id, role, display_name: account, created_at });
    const token = 'isolated-web-workflow-' + account;
    await db.insert(schema.devices).values({
      principal_id: user.id, credential_hash: createHash('sha256').update(token).digest('hex'), created_at,
    });
    actors[account] = { ...user, token };
  }
  const feature = await insertFeature(db, { project_id: project.id, title: 'Workflow feature', status: 'active' });
  const [task] = await db.insert(schema.tasks).values({
    feature_id: feature.id, title: 'Work left by an original runner', profile: 'builder', source: 'ad-hoc', status: 'assigned',
    assignee_principal_id: actors.original.id, base_snapshot: 7,
    acceptance: JSON.stringify([{ id: 'AC-1', text: 'Check output' }, { id: 'AC-2', text: 'Check regression' }]), created_at,
  }).returning();
  const app = await buildServer({ db, logger: false });
  t.after(() => app.close());
  const taskUrl = '/tasks/' + task.code;
  const workflow = taskUrl + '/web-workflow';
  const board = '/projects/' + project.code + '/task-workflow';
  const call = (actor, url, payload) => app.inject({
    method: payload ? 'POST' : 'GET', url,
    ...(actor ? { headers: { authorization: 'Bearer ' + actors[actor].token } } : {}),
    ...(payload ? { payload } : {}),
  }).then(response => response.json());
  const success = async (request) => {
    const result = await request;
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const inspect = (actor = 'owner') => success(call(actor, workflow));
  const current = () => success(call('owner', taskUrl));
  const brief = actor => success(call(actor, '/projects/' + project.code + '/delivery-brief'));
  const apply = async (actor, data) => call(actor, workflow, { base_snapshot: (await current()).base_snapshot, ...data });
  const onBoard = async actor => (await success(call(actor, board))).find(row => row.task_code === task.code);
  return { db, created_at, team, project, actors, feature, task, app, taskUrl, workflow, board,
    call, success, inspect, current, brief, apply, onBoard };
}
