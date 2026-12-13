import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bindProject, reserveProjectBinding } from '../dist/project-binding.js';
import { checkWorkspaceGuidance, generateWorkspaceGuidance } from '../dist/guidance.js';

const project = '00000000000000000001';
const direct = '00000000000000000002';
const nested = '00000000000000000003';
const standards = '.agent/project-standards';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsp-guidance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init');
  bindProject(root, project, 'http://127.0.0.1:1');
  const file = name => path.join(root, name);
  const read = name => readFileSync(file(name), 'utf8');
  const write = (name, content) => writeFileSync(file(name), content);
  const docs = [
    { document_code: direct, title: 'Direct', summary: 'Guidance', content: 'First revision', revision: 1 },
    { document_code: nested, title: 'Nested', summary: 'Subfolder', content: 'Child-folder standard', revision: 2 },
  ];
  const calls = [];
  const api = {
    async getProjectHome(code) {
      calls.push(code);
      return { ok: true, data: { project_code: code, standards_folder_code: 'root', standards: docs } };
    },
    async listHandoffLibrary() {
      calls.push('library');
      return { ok: true, data: { folders: [{ folder_code: 'root', system_role: 'standards' }],
        documents: docs.map((doc, i) => ({ ...doc, status: 'active', folder_code: i ? 'child' : 'root' })) } };
    },
    async getHandoffDocument(code) {
      calls.push('detail');
      const doc = docs.find(d => d.document_code === code);
      return { ok: true, data: { ...doc, current_revision: doc.revision } };
    },
  };
  return { file, read, write, docs, calls, api, root, create: () => generateWorkspaceGuidance({ dir: root, api }),
    check: () => checkWorkspaceGuidance({ dir: root, api }) };
}

test('guidance uses one canonical project home including child standards and safely refreshes its own files', async t => {
  const f = fixture(t);
  await f.create();
  assert.deepEqual(f.calls, [project]);
  assert.match(f.read('AGENTS.md'), /Child-folder standard/);
  assert.match(f.read('CLAUDE.md'), /Child-folder standard/);
  assert.match(f.read(`${standards}/${nested}.md`), /Child-folder standard/);
  assert.equal((await f.check()).up_to_date, true);
  f.docs.pop();
  assert.equal((await f.check()).up_to_date, false, 'a removed standard is stale');
  Object.assign(f.docs[0], { content: 'Second revision', revision: 2 });
  await f.create();
  assert.match(f.read('AGENTS.md'), /Second revision/);
  assert.doesNotMatch(f.read('AGENTS.md'), /Child-folder standard/);
  assert.equal(existsSync(f.file(`${standards}/${nested}.md`)), false);
  assert.equal((await f.check()).up_to_date, true);
});

test('guidance recovers a truncated standard only from the original project and revision', async t => {
  const f = fixture(t);
  Object.assign(f.docs[1], { content: 'Preview only', truncated: true });
  f.docs[1].revisions = [{ revision: 2, content: 'Full version of the standard' }];
  await f.create();
  assert.deepEqual(f.calls, [project, 'detail']);
  assert.match(f.read('CLAUDE.md'), /Full version of the standard/);
  assert.doesNotMatch(f.read('CLAUDE.md'), /Preview only/);
  f.docs[1].revisions = [];
  await assert.rejects(f.create(), { code: 'task_document_revision_unavailable' });
  assert.match(f.read('CLAUDE.md'), /Full version of the standard/);
});

test('guidance independently protects tracked and untracked instructions and private project notes', async t => {
  const f = fixture(t);
  f.write('AGENTS.md', 'Human workspace instructions');
  for (const repo of ['code/tracked', 'code/local']) {
    mkdirSync(f.file(repo), { recursive: true });
    git(f.file(repo), 'init');
  }
  f.write('code/tracked/CLAUDE.md', 'Tracked in Git');
  git(f.file('code/tracked'), 'add', 'CLAUDE.md');
  f.write('code/local/AGENTS.md', 'Private local instructions');
  mkdirSync(f.file(standards), { recursive: true });
  f.write(`${standards}/notes.md`, 'Private notes');
  const result = await f.create();
  assert.equal(f.read('AGENTS.md'), 'Human workspace instructions');
  assert.equal(f.read('code/tracked/CLAUDE.md'), 'Tracked in Git');
  assert.equal(f.read('code/local/AGENTS.md'), 'Private local instructions');
  assert.equal(f.read(`${standards}/notes.md`), 'Private notes');
  assert.match(f.read('CLAUDE.md'), /First revision/);
  assert.match(f.read('code/tracked/AGENTS.md'), /First revision/);
  assert.match(f.read('code/local/CLAUDE.md'), /First revision/);
  assert.doesNotMatch(f.read('code/local/.git/info/exclude'), /^\/?AGENTS\.md$/m);
  assert.deepEqual(result.preserved_files.sort(), ['AGENTS.md', 'code/local/AGENTS.md', 'code/tracked/CLAUDE.md']);
});

test('edits after generation survive refresh, including altered and retired snapshots', async t => {
  const f = fixture(t);
  await f.create();
  f.write('CLAUDE.md', 'My instructions');
  f.write(`${standards}/${direct}.md`, 'My corrections');
  f.write(`${standards}/${nested}.md`, 'My archived notes');
  assert.equal((await f.check()).up_to_date, false);
  f.docs.pop();
  Object.assign(f.docs[0], { content: 'Second revision', revision: 2 });
  const updated = await f.create();
  assert.equal(f.read('CLAUDE.md'), 'My instructions');
  assert.match(f.read('AGENTS.md'), /Second revision/);
  assert.equal(f.read(`${standards}/${direct}.md`), 'My corrections');
  assert.equal(f.read(`${standards}/${nested}.md`), 'My archived notes');
  assert.ok(updated.preserved_files.includes(`${standards}/${direct}.md`));
  assert.equal(updated.documents[0].snapshot_saved, false);
  assert.match(f.read('AGENTS.md'), new RegExp('tsp docs show ' + direct));
  assert.equal((await f.check()).up_to_date, false);
});

test('concurrent requests cannot forget which files were generated, or replace files staged during the network wait', async t => {
  const f = fixture(t);
  await Promise.all([f.create(), f.create()]);
  assert.equal((await f.check()).up_to_date, true);
  const original = f.read('AGENTS.md');
  const load = f.api.getProjectHome;
  f.api.getProjectHome = async code => {
    git(f.root, 'add', 'AGENTS.md');
    return load(code);
  };
  Object.assign(f.docs[0], { content: 'New revision', revision: 3 });
  const next = await f.create();
  assert.equal(f.read('AGENTS.md'), original);
  assert.ok(next.preserved_files.includes('AGENTS.md'));
  assert.match(f.read('CLAUDE.md'), /New revision/);
});

test('a pending project switch blocks guidance publication and retains its reservation', async t => {
  const f = fixture(t);
  const switchProject = reserveProjectBinding(f.root, direct, 'http://127.0.0.1:1', { replace: project });
  t.after(switchProject.release);
  await assert.rejects(f.create(), { code: 'project_binding_busy' });
  assert.equal(existsSync(f.file('AGENTS.md')), false);
  assert.equal(existsSync(f.file('.agent/bound-project.yaml.pending')), true);
});

test('switching projects while guidance is loading does not publish the old project into the new workspace', async t => {
  const f = fixture(t);
  const load = f.api.getProjectHome;
  f.api.getProjectHome = async code => {
    bindProject(f.root, direct, 'http://127.0.0.1:1', { replace: project });
    return load(code);
  };
  await assert.rejects(f.create(), { code: 'guidance_workspace_changed' });
  assert.equal(existsSync(f.file('AGENTS.md')), false);
  assert.equal(existsSync(f.file(standards)), false);
});

test('guidance rejects a directory junction and malformed or unrelated manifests without replacing files', async t => {
  const f = fixture(t);
  const redirect = f.file('other');
  mkdirSync(redirect);
  symlinkSync(redirect, f.file(standards), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.create(), { code: 'guidance_path_invalid' });
  assert.equal(existsSync(path.join(redirect, 'manifest.json')), false);
  rmSync(f.file(standards));
  mkdirSync(f.file(standards));
  for (const raw of ['not JSON', '{}', JSON.stringify({ project_code: 'other', documents: [] })]) {
    f.write(`${standards}/manifest.json`, raw);
    await assert.rejects(f.create(), { code: 'guidance_manifest_invalid' });
    assert.equal(f.read(`${standards}/manifest.json`), raw);
    assert.equal((await f.check()).up_to_date, false);
  }
});
