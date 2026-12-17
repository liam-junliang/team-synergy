import { createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostFiles } from './collab-plugin/host-files.js';
import { writeNpmTarball, writeZip } from './diagram-design/archives.mjs';

const plugin = 'team-synergy-collab';
const version = '1.4.0';
const defaultOutput = fileURLToPath(new URL('../dist/collab-plugins/', import.meta.url));
const skillDirectory = new URL(`../../../skills/${plugin}/`, import.meta.url);
const license = 'LICENSE';
const json = value => JSON.stringify(value, null, 2) + '\n';

export async function buildCollabPlugins(outputDirectory = defaultOutput, { signingKey, mcpUrl } = {}) {
  const keyPath = process.env.TSP_COLLAB_MANIFEST_SIGNING_KEY_FILE;
  const key = signingKey ?? (keyPath && createPrivateKey(await readFile(keyPath)));
  if (key && (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')) {
    throw new Error('The collaboration manifest signing key must be an Ed25519 private key.');
  }
  const skill = await Promise.all([license, 'SKILL.md', 'references/protocol-and-inbox.md'].map(async name => ({
    name, data: await readFile(new URL(name, skillDirectory), 'utf8'),
  })));
  const common = [skill[0], ...skill.map(({ name, data }) => ({ name: `skills/${plugin}/${name}`, data }))];
  const packages = await Promise.all(['codex', 'claudecode', 'dsh', 'antigravity'].map(async host => {
    const { files, install, pluginRoot, marketplace = [] } = await hostFiles({ host, plugin, version, mcpUrl });
    const contents = [...marketplace, ...[...files, ...common].map(entry => ({
      name: pluginRoot + entry.name, data: entry.data,
    }))].map(({ name, data }) => ({ name, data: Buffer.from(data.replace(/\r\n/g, '\n')) }));
    contents.sort((left, right) => Buffer.compare(Buffer.from(left.name), Buffer.from(right.name)));
    const format = host === 'dsh' ? 'tgz' : 'zip';
    const data = host === 'dsh' ? writeNpmTarball(contents) : writeZip(contents);
    return { data, artifact: {
      host, format, filename: `${plugin}-${host}.${format}`, size_bytes: data.length,
      sha256: createHash('sha256').update(data).digest('hex'), installation_instructions: install,
    } };
  }));

  const manifest = { schema_version: 1, plugin, version, artifacts: packages.map(({ artifact }) => artifact) };
  if (key) manifest.signature = { algorithm: 'ed25519', value: sign(null, Buffer.from(json(manifest)), key).toString('base64') };
  await mkdir(outputDirectory, { recursive: true });
  await Promise.all(packages.map(({ data, artifact }) => writeFile(path.join(outputDirectory, artifact.filename), data)));
  await writeFile(path.join(outputDirectory, 'manifest.json'), json(manifest));
  return manifest;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--out' || !args[1])) {
    throw new Error('Usage: node apps/core-api/scripts/build-collab-plugins.mjs [--out directory]');
  }
  const output = path.resolve(args[1] ?? defaultOutput);
  const manifest = await buildCollabPlugins(output, { mcpUrl: process.env.TSP_REMOTE_MCP_URL });
  process.stdout.write(json({ output, ...manifest }));
}
