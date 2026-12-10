import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { assertSwrImagePrefix, resolveSwrImage } from '../../deploy/containers/resolve-swr-image.mjs';

const revision = 'a'.repeat(40);
const image = 'sha256:' + 'b'.repeat(64);
const stale = 'sha256:' + 'c'.repeat(64);
const prefix = 'swr.cn-test-2.myhuaweicloud.com/example-org/project_api.v2';
const namespace = `${prefix}-api`;
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const release = { schema_version: 1, source_revision: revision, images: { api: { tag: `tsp-api:${revision}`, image_id: image } } };
const source = {
  Id: image,
  Os: 'linux',
  Architecture: 'amd64',
  Config: {
    Labels: {
      'org.opencontainers.image.revision': revision,
      'org.opencontainers.image.source': 'https://github.com/liam-junliang/team-synergy',
    },
  },
  RootFS: { Type: 'layers', Layers: ['sha256:' + 'd'.repeat(64)] },
};
const blob = value => Buffer.from(JSON.stringify(value));

function fixture(remote, changes = {}) {
  const raw = blob(remote);
  const ref = `${namespace}@sha256:${createHash('sha256').update(raw).digest('hex')}`;
  const calls = [];
  return {
    ref,
    calls,
    docker(args) {
      calls.push(args);
      if (args[0] === 'buildx') {
        assert.deepEqual(args, ['buildx', 'imagetools', 'inspect', '--raw', `${namespace}:${revision}`]);
        return raw;
      }
      if (args[0] === 'pull') {
        assert.deepEqual(args, ['pull', '--platform', 'linux/amd64', ref]);
        return Buffer.alloc(0);
      }
      assert.deepEqual(args.slice(0, 2), ['image', 'inspect']);
      if (args[2] === image) return blob([{ ...source, RepoDigests: [`${namespace}@${stale}`] }]);
      assert.equal(args[2], ref);
      return blob([{ ...source, RepoDigests: [ref], ...changes }]);
    },
  };
}

test('SWR release resolves the live immutable digest and checks that the image is the tested artifact', () => {
  const remote = fixture({ schemaVersion: 2, mediaType: manifestType, config: { digest: image } });
  assert.equal(resolveSwrImage({ release, revision, role: 'api', prefix }, remote.docker), remote.ref);
  assert.equal(remote.calls.filter(args => args[0] === 'pull').length, 1);
  assert.notEqual(remote.ref, `${namespace}@${stale}`);
});

test('SWR release rejects a pushed image with different filesystem content', () => {
  const remote = fixture({ schemaVersion: 2, mediaType: manifestType, config: { digest: image } }, {
    RootFS: { Type: 'layers', Layers: ['sha256:' + 'e'.repeat(64)] },
  });
  assert.throws(() => resolveSwrImage({ release, revision, role: 'api', prefix }, remote.docker), /Published filesystem differs/u);
});

test('SWR release verifies that a remote manifest index has exactly one supported amd64 image', () => {
  const variant = { mediaType: manifestType, digest: image, platform: { os: 'linux', architecture: 'amd64' } };
  const remote = fixture({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [variant, { ...variant, platform: { os: 'unknown', architecture: 'unknown' } }],
  });
  assert.equal(resolveSwrImage({ release, revision, role: 'api', prefix }, remote.docker), remote.ref);
  const wrong = fixture({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ ...variant, platform: { os: 'linux', architecture: 'arm64' } }],
  });
  assert.throws(() => resolveSwrImage({ release, revision, role: 'api', prefix }, wrong.docker), /Expected one published linux\/amd64 variant|Expected one published linux\/amd64 image/u);
  assert.equal(wrong.calls.some(args => args[0] === 'pull'), false);
});

test('SWR image prefix accepts a lowercase private namespace and rejects implicit registry aliases', () => {
  assert.doesNotThrow(() => assertSwrImagePrefix(prefix));
  for (const value of [
    '',
    'swr.cn-test-2.example.com/org/repo',
    'swr.cn-test-2.myhuaweicloud.com:443/org/repo',
    'swr.cn-test-2.myhuaweicloud.com/org/repo/extra',
    'swr.cn-test-2.myhuaweicloud.com/Org/repo',
    `https://${prefix}`,
    `${prefix}:latest`,
    `${prefix}\n`,
  ]) {
    assert.throws(() => assertSwrImagePrefix(value), /TSP_SWR_IMAGE_PREFIX/u);
  }
});
