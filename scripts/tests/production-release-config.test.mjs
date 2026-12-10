import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../../deploy/containers/', import.meta.url));
const configuration = path.join(directory, 'production-release-config.py');
const example = JSON.parse(readFileSync(path.join(directory, 'production-release.json.example'), 'utf8'));
const python = process.platform === 'win32' ? 'python' : 'python3';
const validateInput = [
  'import json, runpy, sys',
  'loader = runpy.run_path(sys.argv[1])',
  'settings = json.load(sys.stdin, object_pairs_hook=loader["unique_fields"])',
  'sys.stdout.write(loader["format_config"](settings))',
].join('\n');

function run(args, input) {
  const result = spawnSync(python, ['-I', ...args], { input, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function validate(fields) {
  return run(['-c', validateInput, configuration], JSON.stringify(fields));
}

function rejects(result, message) {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

test('production example emits only the configured records and derived HTTPS host', () => {
  const result = validate(example);
  assert.equal(result.status, 0, result.stderr);
  const fields = Object.fromEntries(result.stdout.trim().split(/\r?\n/u).map(line => line.split('=')));
  assert.deepEqual(fields, {
    ...Object.fromEntries(Object.entries(example).map(([key, value]) => [key, String(value)])),
    public_host: 'team-synergy.example.com',
  });
  const ipOrigin = validate({ ...example, public_origin: 'https://192.0.2.11' });
  assert.equal(ipOrigin.status, 0, ipOrigin.stderr);
  assert.match(ipOrigin.stdout, /^public_host=192\.0\.2\.11\s*$/mu);
});

test('production config rejects unknown, omitted and duplicate keys without partial output', () => {
  rejects(validate({ ...example, unexpected: true }), /Unexpected or missing/u);
  const omitted = { ...example };
  delete omitted.lock_file;
  rejects(validate(omitted), /Unexpected or missing/u);
  rejects(run(['-c', validateInput, configuration], `{"project":"different",${JSON.stringify(example).slice(1)}`), /Duplicate field/u);
});

test('production config rejects noncanonical paths and malformed deployment identifiers', () => {
  for (const value of ['relative/path', '/', '/opt//other', '/opt/../other', '/opt/./other', '/opt/extra/', '/opt/a b', '/opt/x\nkey=y', '/opt/$(id)']) {
    rejects(validate({ ...example, runtime_root: value }), /Invalid runtime_root/u);
  }
  rejects(validate({ ...example, compose_override: '/etc/a;echo' }), /Invalid compose_override/u);
  rejects(validate({ ...example, database_container: '--privileged' }), /Invalid database_container/u);
  rejects(validate({ ...example, web_container: example.api_container }), /container names must be distinct/u);
  rejects(validate({ ...example, github_repository: 'team/../repository' }), /Invalid github_repository/u);
});

test('production config restricts public origins and immutable image repository namespaces', () => {
  for (const origin of ['http://release.example.com', 'https://example.com:8443', 'https://example.com/a', 'https://user@example.com', 'https://999.1.2.3', 'https://bad-.example.com']) {
    rejects(validate({ ...example, public_origin: origin }), /Invalid public_origin/u);
  }
  rejects(validate({ ...example, public_route_ip: '::1' }), /Invalid public_route_ip/u);
  rejects(validate({ ...example, ghcr_image_prefix: 'ghcr.io.example.com/team/images' }), /Invalid ghcr_image_prefix/u);
  rejects(validate({ ...example, swr_image_prefix: 'swr.cn-south-1.myhuaweicloud.com/team/app--image' }), /Invalid swr_image_prefix/u);
  rejects(validate({ ...example, swr_image_prefix: 'swr.cn-south-1.myhuaweicloud.com/team/images:latest' }), /Invalid swr_image_prefix/u);
  rejects(validate({ ...example, swr_image_prefix: 'swr.cn-south-1.myhuaweicloud.com/team/images@sha256:a' }), /Invalid swr_image_prefix/u);
});

test('production config requires distinct integer service ports in range', () => {
  for (const value of [true, 0, 65536, '8080', 8080.5]) {
    rejects(validate({ ...example, api_port: value }), /Invalid api_port/u);
  }
  rejects(validate({ ...example, web_port: example.api_port }), /ports must be distinct/u);
});

test('production CLI trusts only a root-owned 0600 file inside trusted real directories', {
  skip: process.platform !== 'linux' || process.geteuid?.() !== 0 ? 'requires a Linux root-owned fixture' : false,
}, t => {
  const fixture = mkdtempSync('/root/tsp-production-config-');
  assert.equal(path.dirname(fixture), '/root');
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const config = path.join(fixture, 'config.json');
  const data = JSON.stringify(example);
  writeFileSync(config, data, { mode: 0o600 });
  const passed = run([configuration, config]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^public_host=team-synergy\.example\.com\s*$/mu);
  chmodSync(config, 0o644);
  rejects(run([configuration, config]), /mode 0600/u);
  chmodSync(config, 0o600);

  const fileLink = path.join(fixture, 'file-link.json');
  symlinkSync(config, fileLink);
  rejects(run([configuration, fileLink]), /rejected/u);
  const dirLink = path.join(fixture, 'dir-link');
  symlinkSync(fixture, dirLink);
  rejects(run([configuration, path.join(dirLink, 'config.json')]), /rejected/u);

  const writable = path.join(fixture, 'writable');
  mkdirSync(writable);
  chmodSync(writable, 0o777);
  const writableConfig = path.join(writable, 'config.json');
  writeFileSync(writableConfig, data, { mode: 0o600 });
  rejects(run([configuration, writableConfig]), /not group\/world writable/u);
});
