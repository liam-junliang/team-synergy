import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { crc32, gunzipSync, inflateRawSync } from 'node:zlib';
import { buildDiagramDesignPackages } from '../scripts/build-diagram-design-packages.mjs';

function readZipEntries(archive) {
  const entries = new Map();
  let offset = 0;
  while (archive.readUInt32LE(offset) === 0x04034b50) {
    const checksum = archive.readUInt32LE(offset + 14);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const expandedSize = archive.readUInt32LE(offset + 22);
    const nameSize = archive.readUInt16LE(offset + 26);
    const extraSize = archive.readUInt16LE(offset + 28);
    const start = offset + 30 + nameSize + extraSize;
    const name = archive.subarray(offset + 30, offset + 30 + nameSize).toString();
    const data = inflateRawSync(archive.subarray(start, start + compressedSize));
    assert.equal(data.length, expandedSize);
    assert.equal(crc32(data), checksum);
    assert.equal(entries.has(name), false);
    entries.set(name, data);
    offset = start + compressedSize;
  }
  assert.equal(archive.readUInt32LE(offset), 0x02014b50);
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(archive.readUInt16LE(archive.length - 12), entries.size);
  return entries;
}

function readTgzEntries(archive) {
  const tar = gunzipSync(archive);
  const entries = new Map();
  let offset = 0;
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512);
    const text = (start, end) => header.subarray(start, end).toString().split('\0')[0];
    const name = [text(345, 500), text(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(text(124, 136), 8);
    const body = offset + 512;
    assert.match(name, /^package\//);
    assert.equal(text(156, 157), '0');
    assert.equal(entries.has(name), false);
    entries.set(name, tar.subarray(body, body + size));
    offset = body + Math.ceil(size / 512) * 512;
  }
  assert.deepEqual(tar.subarray(offset), Buffer.alloc(1024));
  return entries;
}

test('Diagram Design builds repeatable native artifacts with installed skill paths', async (t) => {
  const tempRoot = await realpath(tmpdir());
  const directory = await mkdtemp(path.join(tempRoot, 'tsp-diagram-design-'));
  assert.equal(path.dirname(await realpath(directory)), tempRoot);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const firstOutput = path.join(directory, 'first');
  const secondOutput = path.join(directory, 'second');
  const first = await buildDiagramDesignPackages(firstOutput);
  const second = await buildDiagramDesignPackages(secondOutput);
  assert.deepEqual(first, second);
  assert.deepEqual(JSON.parse(await readFile(path.join(firstOutput, 'manifest.json'), 'utf8')), first);
  assert.deepEqual(first.artifacts.map(({ host }) => host).sort(), ['claudecode', 'codex', 'dsh']);
  assert.match(first.upstream.commit, /^[a-f0-9]{40}$/);

  for (const artifact of first.artifacts) {
    const data = await readFile(path.join(firstOutput, artifact.filename));
    assert.deepEqual(data, await readFile(path.join(secondOutput, artifact.filename)));
    assert.equal(data.length, artifact.size_bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'), artifact.sha256);

    if (artifact.host === 'dsh') {
      assert.equal(data[9], 3, 'gzip OS byte must match the production archive on every build host');
      const entries = readTgzEntries(data);
      const manifest = JSON.parse(entries.get('package/package.json'));
      assert.equal(manifest.version, first.version);
      assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
      assert.ok(entries.get('package/cordis.patch.yml').toString().includes(manifest.name));
      const stage = path.join(directory, 'dsh');
      const skillEntry = 'skills/diagram-design/SKILL.md';
      await mkdir(path.join(stage, path.dirname(skillEntry)), { recursive: true });
      await writeFile(path.join(stage, manifest.main), entries.get('package/' + manifest.main));
      await writeFile(path.join(stage, skillEntry), entries.get('package/' + skillEntry));
      const plugin = await import(pathToFileURL(path.join(stage, manifest.main)).href);
      let provider;
      await plugin.apply({ skills: { registerProvider: (factory) => { provider = factory(); } } });
      const [candidate] = await provider.list();
      assert.equal(candidate.name, 'diagram-design');
      assert.equal(path.resolve(candidate.resourceBase.path), path.join(stage, 'skills/diagram-design'));
      assert.match((await provider.get(candidate)).content, /^# Diagram Design/m);
      assert.ok(entries.has('package/skills/diagram-design/THIRD_PARTY_LICENSES.md'));
      continue;
    }
    const entries = readZipEntries(data);
    const root = 'diagram-design-' + artifact.host + '/';
    const isCodex = artifact.host === 'codex';
    const marketPath = isCodex ? '.agents/plugins/marketplace.json' : '.claude-plugin/marketplace.json';
    const manifestPath = isCodex ? '.codex-plugin/plugin.json' : '.claude-plugin/plugin.json';
    const market = JSON.parse(entries.get(root + marketPath));
    const [entry] = market.plugins;
    const source = isCodex ? entry.source.path : entry.source;
    const pluginRoot = root + source.replace(/^\.\//, '') + '/';
    assert.equal(market.name, 'team-synergy-diagram-design');
    assert.equal(JSON.parse(entries.get(pluginRoot + manifestPath)).version, first.version);
    assert.ok(entries.get(pluginRoot + 'skills/diagram-design/SKILL.md').toString().includes('name: diagram-design'));
    assert.ok(entries.has(pluginRoot + 'skills/diagram-design/THIRD_PARTY_LICENSES.md'));
    assert.ok(entries.has(pluginRoot + (isCodex ? 'assets/logo.png' : 'commands/export-diagram.md')));
  }
});
