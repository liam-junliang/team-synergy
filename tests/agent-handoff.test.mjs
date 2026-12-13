import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSsrServer } from '../apps/web/tests/ssr-server.mjs';
import { createAuthUseCases } from '../packages/application/dist/index.js';
import { writeDeviceProfile } from '../packages/contracts/dist/device-session.js';
import { schema } from '../packages/persistence/dist/index.js';
import { fixture, password } from '../apps/core-api/tests/remote-connector-fixture.mjs';

const cli = fileURLToPath(new URL('../apps/cli/dist/index.js', import.meta.url));
const bash = process.platform === 'win32' ? process.env.TEST_GIT_BASH : '/bin/bash';

async function localCli({ db, owner, address }) {
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);
  const login = await createAuthUseCases(db).loginWithPassword(owner.account, password, 'Handoff fixture');
  assert.ok(login.ok && login.data.device_token);
  const home = await mkdtemp(path.join(process.env.HOME, 'handoff-'));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home,
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: process.env.PATH,
    TSP_HOME: path.join(home, 'data'), TSP_API_URL: address, LANG: 'en_US.UTF-8',
    NODE_BIN: process.execPath.replaceAll('\\', '/'), CLI: cli.replaceAll('\\', '/'),
  };
  await mkdir(env.TSP_HOME);
  writeDeviceProfile(env.TSP_HOME, { api_url: address, user_code: owner.code,
    device_name: 'Handoff fixture', device_token: login.data.device_token });

  // Use stdin so the command, including its here-document, never meets an argv size limit.
  return async command => {
    const label = command.split(' ').slice(0, 3).join(' ');
    const result = await new Promise((resolve, reject) => {
      const child = spawn(bash, ['--noprofile', '--norc', '-s'], { env, cwd: home, windowsHide: true, timeout: 30000 });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', part => { out += part; });
      child.stderr.resume();
      child.once('error', reject);
      child.once('close', code => resolve({ code, out }));
      child.stdin.once('error', reject);
      child.stdin.end('set -eu\ntsp() { "$NODE_BIN" "$CLI" "$@"; }\n' + command + '\n');
    });
    assert.equal(result.code, 0, label);
    const reply = JSON.parse(result.out);
    assert.equal(reply.ok, true, label);
    return reply.data;
  };
}

function operations(prompt, mode) {
  const commands = locale => prompt(locale).split('\n').filter(line => mode === 'remote'
    ? /^[a-z_]+ \{/.test(line) : line.startsWith('tsp ') && !line.includes('--help'));
  const lines = commands('en-US');
  assert.deepEqual(commands('zh-CN'), lines);
  return lines;
}

test('the Web, Connector and CLI agree on first reads and share a single task receipt', {
  timeout: 180000, skip: !bash || !existsSync(bash) ? 'Provide TEST_GIT_BASH on Windows or /bin/bash on Unix' : false,
}, async t => {
  assert.ok(process.env.TSP_TEST_RUN_FILE && path.basename(process.env.HOME).startsWith('home-'),
    'Run through node scripts/run-tests.mjs with an isolated test home');
  const f = await fixture(t);
  const run = await localCli(f);
  const vite = await createSsrServer();
  t.after(() => vite.close());
  const { agentStarterPrompt } = await vite.ssrLoadModule('/src/AgentStarter.tsx');
  const { taskDraftPrompt } = await vite.ssrLoadModule('/src/TaskDraftHandoff.tsx');
  const { createTaskAttempt } = await vite.ssrLoadModule('/src/taskCreation.ts');
  const draftFor = createTaskAttempt();
  const projectCode = f.project.code, userCode = f.owner.code;
  const grant = await f.grant(f.owner, { projectCode: null, allowTaskWrite: true });
  const reads = { remote: 0, local: 0 };
  async function remote(line) {
    const name = line.split(' ', 1)[0];
    const args = JSON.parse(line.slice(name.length + 1));
    const { status, body } = await f.mcp(grant.token, 'tools/call', { name, arguments: args });
    assert.equal(status, 200, name);
    assert.ok(body?.result && !body.result.isError, name);
    const data = body.result.structuredContent;
    if (name === 'get_connection_context') {
      assert.equal(data.userCode, userCode);
      if (args.projectCode) {
        assert.equal(data.projectCode, projectCode);
        assert.equal(data.role, 'owner');
        assert.equal(data.allowTaskWrite, true);
      }
    }
    if (name === 'get_project_delivery_brief') assert.equal(data.project_code, projectCode);
    if (name === 'search_tools') assert.ok(data.tools.some(tool => tool.name === args.query), args.query);
    return data;
  }
  async function check(mode, lines) {
    assert.ok(lines.length >= 2);
    for (const line of lines) {
      if (mode === 'remote') {
        assert.match(line, /^(?:get_connection_context|list_projects|list_project_materials|get_project_delivery_brief|get_task|get_task_workflow|search_tools|get_requirement|list_tasks) /);
        await remote(line);
      } else {
        assert.match(line, /^tsp (?:auth whoami|project list|requirement show |tools (?:call|search) |docs index |task (?:list|status|workflow) )/);
        const data = await run(line);
        if (line === 'tsp auth whoami') assert.equal(data.user_code, userCode);
        if (line === 'tsp tools call get_connection_context') assert.equal(JSON.parse(data.content[0].text).account.userCode, userCode);
      }
      reads[mode]++;
    }
  }
  async function start(input) {
    for (const mode of ['remote', 'local']) {
      await check(mode, operations(locale => agentStarterPrompt(locale, { ...input, mode, userCode }), mode));
    }
  }
  for (const route of [{}, { goal: 'tools', projectCode }, { goal: 'materials', projectCode }, { projectCode }]) await start(route);
  const [a, b] = await f.db.insert(schema.requirements).values(['通知时区', '合并同一天的通知'].map(title =>
    ({ title, feature_id: f.feature.id, owner_principal_id: f.owner.id }))).returning();

  for (const large of [false, true]) {
    const input = { title: "O'Reilly 的到货提醒 " + (large ? '长内容' : '常规'), feature_code: f.feature.code,
      source: 'requirement', profile: 'builder', requirement_code: a.code, requirement_codes: [a.code, b.code],
      acceptance: [{ id: 'AC,1', text: "门店 O'Reilly 每天上午九点仅发一条。".repeat(large ? 3000 : 1) + '\n第二行，含中文和引号。' }] };
    const draft = draftFor(input);
    const prompt = mode => locale => taskDraftPrompt(locale, mode, projectCode, draft, userCode);
    const connector = operations(prompt('remote'), 'remote');
    const create = connector.pop();
    if (large) {
      for (const locale of ['en-US', 'zh-CN']) assert.equal(prompt('remote')(locale), '');
    } else {
      assert.match(create, /^create_task_draft /);
      assert.ok(create.includes(draft.idempotency_key));
      await check('remote', connector);
    }
    const local = operations(prompt('local'), 'local');
    const firstLine = local.pop();
    assert.match(firstLine, /^tsp task create --feature /);
    await check('local', local);
    const command = locale => prompt('local')(locale).slice(prompt('local')(locale).lastIndexOf('\n' + firstLine) + 1);
    const submit = command('en-US');
    assert.equal(submit, command('zh-CN'));
    assert.equal(submit.includes('--acceptance-file -'), large);
    assert.ok(submit.startsWith(firstLine) && submit.includes(draft.idempotency_key));
    const count = large ? 2 : 1;
    assert.equal((await f.db.select().from(schema.tasks)).length, count - 1);
    const [webResponse, cliDraft, connectorDraft] = await Promise.all([
      f.app.inject({ method: 'POST', url: '/tasks', headers: grant.headers, payload: draftFor(input) }),
      run(submit), create && remote(create),
    ]);
    assert.equal(webResponse.statusCode, 200);
    const result = webResponse.json().data;
    assert.equal(result.status, 'draft');
    assert.equal(cliDraft.task_code, result.task_code);
    if (!large) assert.equal(connectorDraft.task_code, result.task_code);
    assert.equal((await f.db.select().from(schema.tasks)).length, count);
    assert.equal((await f.db.select().from(schema.commandReceipts)).length, count);
    assert.equal((await f.db.select().from(schema.auditEvents)).filter(row => row.action === 'task.created').length, count);
    if (!large) await start({ projectCode, taskCode: result.task_code });
  }
  t.diagnostic(JSON.stringify(reads));
});
