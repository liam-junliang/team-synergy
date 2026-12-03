import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const skillFile = new URL('./skills/diagram-design/SKILL.md', import.meta.url);
const skillDirectory = fileURLToPath(new URL('./skills/diagram-design/', import.meta.url));
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;

export const name = 'team-synergy-diagram-design';
export const inject = ['skills'];

export async function apply(ctx) {
  const markdown = await readFile(skillFile, 'utf8');
  const header = frontmatter.exec(markdown);
  const description = /^description: (.+)$/m.exec(header?.[1] ?? '')?.[1]?.trim();
  if (!description) throw new Error('Invalid bundled Diagram Design skill metadata');

  const skill = {
    name: 'diagram-design',
    description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: name,
    source: 'bundled',
    resourceBase: { kind: 'directory', path: skillDirectory },
  };
  const candidate = { ...skill, rank: 600, locator: skillFile };
  const definition = { ...skill, content: markdown.slice(header[0].length).trimStart() };
  ctx.skills.registerProvider(() => ({
    name,
    list: async () => [candidate],
    get: async ({ name: requestedName }) => requestedName === skill.name ? definition : undefined,
  }));
}
