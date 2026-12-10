import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { checkDatabaseIntegrity, schema } from '@team-synergy/persistence';
import { buildServer } from '../dist/server.js';
import {
  closeTestDb,
  insertFeature,
  insertProject,
  insertProjectMember,
  insertTeam,
  insertTeamMember,
  insertUser,
  openTestDb,
  publicCode,
} from './test-db.mjs';

const fixtures = [];
let fixtureSeq = 0;

async function createMultiReqFixture() {
  const db = await openTestDb();
  const app = await buildServer({ db, logger: false });
  const offset = 50_000 + fixtureSeq * 1000;
  fixtureSeq += 1;
  const createdAt = '2026-12-10T00:00:00.000Z';

  const owner = await insertUser(db, {
    code: publicCode(offset + 1),
    account: `multi.owner.${offset}`,
    display_name: 'Multi Owner',
    status: 'active',
    created_at: createdAt,
  });
  const team = await insertTeam(db, {
    code: publicCode(offset + 2),
    name: `Multi Team ${offset}`,
    created_at: createdAt,
  });
  await insertTeamMember(db, {
    team_id: team.id,
    principal_id: owner.id,
    role: 'owner',
    display_name: 'Multi Owner',
    created_at: createdAt,
  });
  const project = await insertProject(db, {
    code: publicCode(offset + 3),
    team_id: team.id,
    name: 'Project Alpha',
    created_at: createdAt,
  });
  const otherProject = await insertProject(db, {
    code: publicCode(offset + 4),
    team_id: team.id,
    name: 'Project Beta',
    created_at: createdAt,
  });
  for (const p of [project, otherProject]) {
    await insertProjectMember(db, {
      project_id: p.id,
      principal_id: owner.id,
      role: 'owner',
      display_name: 'Multi Owner',
      created_at: createdAt,
    });
  }
  const feature = await insertFeature(db, {
    code: publicCode(offset + 5),
    project_id: project.id,
    title: 'Multi Req Feature',
    created_at: createdAt,
  });
  const otherFeature = await insertFeature(db, {
    code: publicCode(offset + 6),
    project_id: otherProject.id,
    title: 'Foreign Feature',
    created_at: createdAt,
  });

  async function createReqDoc(projectCode, title) {
    const res = await app.inject({
      method: 'POST',
      url: `/projects/${projectCode}/requirement-documents`,
      headers: { 'x-principal-code': owner.code },
      payload: {
        module_key: 'core',
        title,
        content: `# ${title}\n\nDocument body for ${title}.`,
        summary: `Summary for ${title}`,
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    return body.data.document_code;
  }

  async function createRequirement(projectCode, featureCode, documentCode, title, acId) {
    const res = await app.inject({
      method: 'POST',
      url: '/requirements',
      headers: { 'x-principal-code': owner.code },
      payload: {
        feature_code: featureCode,
        ...(documentCode ? { document_code: documentCode } : {}),
        title,
        body: `Body for ${title}`,
        acceptance_criteria: [{ id: acId, text: `Verify ${title}` }],
        open_questions: [],
        status: 'draft',
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.ok, true, res.body);
    const reqCode = body.data.requirement_code;
    const confirm = await app.inject({
      method: 'POST',
      url: `/requirements/${reqCode}/transition`,
      headers: { 'x-principal-code': owner.code },
      payload: { to: 'confirmed' },
    });
    assert.equal(confirm.statusCode, 200, confirm.body);
    assert.equal(confirm.json().ok, true, confirm.body);
    return reqCode;
  }

  const docA = await createReqDoc(project.code, 'Doc Alpha');
  const docB = await createReqDoc(project.code, 'Doc Beta');
  const reqA = await createRequirement(project.code, feature.code, docA, 'Requirement A', 'REQ-A-1');
  const reqB = await createRequirement(project.code, feature.code, docB, 'Requirement B', 'REQ-B-1');
  const reqC = await createRequirement(project.code, feature.code, docB, 'Requirement C', 'REQ-C-1');
  const foreignReq = await createRequirement(otherProject.code, otherFeature.code, undefined, 'Foreign Req', 'REQ-F-1');

  const fixture = { db, app, owner, project, feature, docA, docB, reqA, reqB, reqC, foreignReq };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop();
    await fixture.app.close();
    await closeTestDb(fixture.db);
  }
});

test('POST /tasks and PATCH /tasks/:code/contract support ordered multi-requirement links and keep compatibility', async () => {
  const f = await createMultiReqFixture();

  // Reject cross-project requirement in requirement_codes
  const crossRes = await f.app.inject({
    method: 'POST',
    url: '/tasks',
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      feature_code: f.feature.code,
      title: 'Cross project task',
      profile: 'builder',
      source: 'requirement',
      requirement_codes: [f.reqA, f.foreignReq],
      acceptance: [{ id: 'AC-1', text: 'Should fail' }],
    },
  });
  assert.equal(crossRes.json().ok, false);
  assert.equal(crossRes.json().error.code, 'requirement_cross_project');

  // Reject invalid requirement_codes type and > 50 items
  const badRes = await f.app.inject({
    method: 'POST',
    url: '/tasks',
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      feature_code: f.feature.code,
      title: 'Invalid type',
      profile: 'builder',
      source: 'requirement',
      requirement_codes: 'not-an-array',
      acceptance: [{ id: 'AC-1', text: 'Should fail' }],
    },
  });
  assert.equal(badRes.json().ok, false);
  assert.equal(badRes.json().error.code, 'validation_failed');

  const overLimitRes = await f.app.inject({
    method: 'POST',
    url: '/tasks',
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      feature_code: f.feature.code,
      title: 'Too many requirements',
      profile: 'builder',
      source: 'requirement',
      requirement_codes: Array.from({ length: 51 }, (_, i) => publicCode(90_000 + i)),
      acceptance: [{ id: 'AC-1', text: 'Should fail' }],
    },
  });
  assert.equal(overLimitRes.json().ok, false);
  assert.equal(overLimitRes.json().error.code, 'validation_failed');

  // Create task linked to [reqA, reqB, reqA] (deduped in order)
  const createRes = await f.app.inject({
    method: 'POST',
    url: '/tasks',
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      feature_code: f.feature.code,
      title: 'Multi requirement delivery',
      brief: 'Implement A and B together',
      profile: 'builder',
      source: 'requirement',
      requirement_codes: [f.reqA, f.reqB, f.reqA],
      acceptance: [{ id: 'AC-1', text: 'Both A and B work' }],
    },
  });
  const created = createRes.json();
  assert.equal(created.ok, true);
  const taskCode = created.data.task_code;

  // Verify GET /tasks/:code returns requirement_code (first), requirement_codes, and linked_requirements
  const detailRes = await f.app.inject({
    method: 'GET',
    url: `/tasks/${taskCode}`,
    headers: { 'x-principal-code': f.owner.code },
  });
  const detail = detailRes.json().data;
  assert.equal(detail.requirement_code, f.reqA);
  assert.deepEqual(detail.requirement_codes, [f.reqA, f.reqB]);
  assert.equal(detail.linked_requirements.length, 2);
  assert.equal(detail.linked_requirements[0].requirement_code, f.reqA);
  assert.equal(detail.linked_requirements[0].document_code, f.docA);
  assert.equal(detail.linked_requirements[0].acceptance_criteria[0].id, 'REQ-A-1');
  assert.equal(detail.linked_requirements[1].requirement_code, f.reqB);
  assert.equal(detail.linked_requirements[1].document_code, f.docB);
  assert.equal(detail.linked_requirements[1].acceptance_criteria[0].id, 'REQ-B-1');

  // Both primary reqA and secondary reqB report task_count = 1 and can transition confirmed -> implementing
  const reqList = (await f.app.inject({
    method: 'GET',
    url: `/requirements?project_code=${f.project.code}`,
    headers: { 'x-principal-code': f.owner.code },
  })).json().data;
  assert.equal(reqList.find((r) => r.requirement_code === f.reqA).task_count, 1);
  assert.equal(reqList.find((r) => r.requirement_code === f.reqB).task_count, 1);
  assert.equal(reqList.find((r) => r.requirement_code === f.reqC).task_count, 0);

  const reqBDetail = (await f.app.inject({
    method: 'GET',
    url: `/requirements/${f.reqB}`,
    headers: { 'x-principal-code': f.owner.code },
  })).json().data;
  assert.deepEqual(reqBDetail.tasks.map((t) => t.task_code), [taskCode]);

  const transB = (await f.app.inject({
    method: 'POST',
    url: `/requirements/${f.reqB}/transition`,
    headers: { 'x-principal-code': f.owner.code },
    payload: { to: 'implementing' },
  })).json();
  assert.equal(transB.ok, true);
  assert.equal(transB.data.status, 'implementing');

  // PATCH contract omitting requirement_codes preserves existing links
  const keepRes = (await f.app.inject({
    method: 'PATCH',
    url: `/tasks/${taskCode}/contract`,
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      base_snapshot: detail.base_snapshot,
      title: 'Multi requirement delivery v2',
      brief: 'Updated brief only',
      acceptance: [{ id: 'AC-1', text: 'Both A and B work' }],
    },
  })).json();
  assert.equal(keepRes.ok, true);
  assert.deepEqual(keepRes.data.requirement_codes, [f.reqA, f.reqB]);

  // PATCH contract updating requirement_codes to [reqB, reqC] updates both join table and tasks.requirement_id
  const updateRes = (await f.app.inject({
    method: 'PATCH',
    url: `/tasks/${taskCode}/contract`,
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      base_snapshot: keepRes.data.base_snapshot,
      title: 'Multi requirement delivery v3',
      brief: 'Now covers B and C',
      acceptance: [{ id: 'AC-1', text: 'B and C work' }],
      requirement_codes: [f.reqB, f.reqC],
    },
  })).json();
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.data.requirement_code, f.reqB);
  assert.deepEqual(updateRes.data.requirement_codes, [f.reqB, f.reqC]);
  assert.deepEqual(updateRes.data.linked_requirements.map((item) => item.requirement_code), [f.reqB, f.reqC]);

  // Database integrity check passes with 0 orphans
  const integrity = await checkDatabaseIntegrity(f.db);
  assert.equal(integrity.total_orphans, 0);

  // Updating secondary requirement reqC (via change_proposed) flips top-level requirement_source_changed to true
  const proposeC = (await f.app.inject({
    method: 'POST',
    url: `/requirements/${f.reqC}/transition`,
    headers: { 'x-principal-code': f.owner.code },
    payload: { to: 'change_proposed' },
  })).json();
  assert.equal(proposeC.ok, true);
  const reqCUpdate = (await f.app.inject({
    method: 'PATCH',
    url: `/requirements/${f.reqC}`,
    headers: { 'x-principal-code': f.owner.code },
    payload: { body: 'Updated body for Requirement C' },
  })).json();
  assert.equal(reqCUpdate.ok, true);
  const driftedDetail = (await f.app.inject({
    method: 'GET',
    url: `/tasks/${taskCode}`,
    headers: { 'x-principal-code': f.owner.code },
  })).json().data;
  assert.equal(driftedDetail.linked_requirements[0].source_changed, false);
  assert.equal(driftedDetail.linked_requirements[1].source_changed, true);
  assert.equal(driftedDetail.requirement_source_changed, true);

  // Clearing requirement_codes with [] removes links cleanly
  const clearRes = (await f.app.inject({
    method: 'PATCH',
    url: `/tasks/${taskCode}/contract`,
    headers: { 'x-principal-code': f.owner.code },
    payload: {
      base_snapshot: updateRes.data.base_snapshot,
      title: 'Multi requirement delivery cleared',
      brief: 'No linked requirements',
      acceptance: [{ id: 'AC-1', text: 'Cleared' }],
      requirement_codes: [],
    },
  })).json();
  assert.equal(clearRes.ok, true);
  assert.equal(clearRes.data.requirement_code, null);
  assert.deepEqual(clearRes.data.requirement_codes, []);
  assert.deepEqual(clearRes.data.linked_requirements, []);

  const [taskRow] = await f.db.select().from(schema.tasks).where(eq(schema.tasks.code, taskCode)).limit(1);
  assert.equal(taskRow.requirement_id, null);
  const joinRows = await f.db.select().from(schema.taskRequirements).where(eq(schema.taskRequirements.task_id, taskRow.id));
  assert.equal(joinRows.length, 0);
});
