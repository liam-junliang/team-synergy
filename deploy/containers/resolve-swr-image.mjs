import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const swrPrefix = /^swr\.[a-z0-9]+(?:-[a-z0-9]+)*\.myhuaweicloud\.com\/[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const manifestTypes = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']);
const indexTypes = new Set(['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json']);
const docker = args => execFileSync('docker', args, { maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });

export function assertSwrImagePrefix(prefix) {
  assert.ok(typeof prefix === 'string' && swrPrefix.test(prefix),
    'TSP_SWR_IMAGE_PREFIX must be swr.<region>.myhuaweicloud.com/<organization>/<repository-prefix>');
}

export function resolveSwrImage({ release, revision, role, prefix }, runDocker = docker) {
  assertSwrImagePrefix(prefix);
  assert.match(revision, /^[a-f0-9]{40}$/u);
  assert.ok(role === 'api' || role === 'web', 'SWR releases only publish API and Web');
  assert.equal(release.schema_version, 1);
  assert.equal(release.source_revision, revision, 'Release source revision mismatch');
  const expected = release.images[role];
  assert.equal(expected.tag, `tsp-${role}:${revision}`);
  assert.match(expected.image_id, imageId);
  const source = JSON.parse(runDocker(['image', 'inspect', expected.image_id]))[0];
  assert.equal(source.Id, expected.image_id, 'Loaded image differs from the reviewed bundle');
  assert.equal(source.Os, 'linux');
  assert.equal(source.Architecture, 'amd64');
  assert.equal(source.Config.Labels['org.opencontainers.image.revision'], revision, 'Built image revision mismatch');
  assert.equal(source.Config.Labels['org.opencontainers.image.source'], 'https://github.com/liam-junliang/team-synergy', 'Built image repository mismatch');
  assert.ok(source.RootFS?.Type === 'layers' && Array.isArray(source.RootFS.Layers), 'Missing source filesystem');

  const namespace = `${prefix}-${role}`;
  // Hash the registry's raw manifest because a local RepoDigests entry can describe an older index.
  const raw = runDocker(['buildx', 'imagetools', 'inspect', '--raw', `${namespace}:${revision}`]);
  const remote = JSON.parse(raw);
  assert.equal(remote.schemaVersion, 2);
  if (indexTypes.has(remote.mediaType)) {
    const variants = remote.manifests.filter(item => item.platform?.os === 'linux' && item.platform?.architecture === 'amd64');
    assert.equal(variants.length, 1, 'Expected one published linux/amd64 image');
    assert.match(variants[0].digest, imageId);
    assert.ok(manifestTypes.has(variants[0].mediaType), 'Unsupported platform manifest');
  } else {
    assert.ok(manifestTypes.has(remote.mediaType), 'Unsupported published manifest');
    assert.match(remote.config.digest, imageId);
  }
  const ref = `${namespace}@sha256:${createHash('sha256').update(raw).digest('hex')}`;
  runDocker(['pull', '--platform', 'linux/amd64', ref]);
  const published = JSON.parse(runDocker(['image', 'inspect', ref]))[0];
  assert.ok(published.RepoDigests?.includes(ref), 'SWR pull did not verify the registry digest');
  assert.equal(published.Os, source.Os, 'Published OS mismatch');
  assert.equal(published.Architecture, source.Architecture, 'Published architecture mismatch');
  assert.deepEqual(published.Config, source.Config, 'Published config differs from the smoke-tested image');
  assert.deepEqual(published.RootFS, source.RootFS, 'Published filesystem differs from the smoke-tested image');
  return ref;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, revision, role, prefix] = process.argv.slice(2);
  const release = JSON.parse(readFileSync(file, 'utf8'));
  process.stdout.write(resolveSwrImage({ release, revision, role, prefix }) + '\n');
}
