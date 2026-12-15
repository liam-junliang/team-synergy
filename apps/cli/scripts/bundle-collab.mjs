import { mkdir, readFile, writeFile } from 'node:fs/promises';

// Install the very same DSH responder and skill as the standalone plugin.
// The local entrypoint supplies a device-backed transport instead of an HTTP grant.
const destination = new URL('../dist/collab-plugin/', import.meta.url);
const source = new URL('../../core-api/scripts/collab-plugin/', import.meta.url);
const skill = new URL('../../../skills/team-synergy-collab/', import.meta.url);
await mkdir(new URL('skills/team-synergy-collab/references/', destination), { recursive: true });
for (const name of ['dsh-runtime.mjs', 'transport.mjs', 'SKILL.md', 'LICENSE', 'references/protocol-and-inbox.md']) {
  const runtime = name.endsWith('.mjs');
  const content = await readFile(new URL(name, runtime ? source : skill), 'utf8');
  const target = runtime ? name : 'skills/team-synergy-collab/' + name;
  await writeFile(new URL(target, destination), content.replace(/\r\n/g, '\n'));
}
