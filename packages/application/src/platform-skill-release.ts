import { and, eq } from 'drizzle-orm';
import type { SkillPackage } from '@team-synergy/contracts';
import { schema, type Db } from '@team-synergy/persistence';
import { createPublicCode } from './public-code.js';
import { normalizeSkillPackage } from './skills-content.js';

/** Stable identities across deployments, independent of team and project skills. */
export const platformSkillReleaseRegistry = [
  { name: 'reverse-project-docs', code: '0R3V3R53PR0J3CTD0C50', artifact: 'platform-skill-release.json' },
  { name: 'diagram-design', code: '0D1AGRAMD351GN000001', artifact: 'platform-skill-release-diagram-design.json' },
] as const;

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

export function platformSkillVersion(pack: SkillPackage): string {
  const entry = pack.files.find(file => file.path === 'SKILL.md');
  const markdown = Buffer.from(entry?.content_base64 ?? '', 'base64').toString('utf8').replace(/\r\n/g, '\n');
  const frontmatter = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(markdown)?.[1] ?? '';
  const metadata = /^metadata:[ \t]*\n((?:[ \t]+[^\n]*(?:\n|$))+)/m.exec(frontmatter)?.[1] ?? '';
  const version = /^ {2}version:[ \t]*(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})[ \t]*$/m.exec(metadata);
  if (!version) throw new Error('平台内置技能必须声明 metadata.version（主版本.次版本.修订号）');
  return version.slice(1).join('.');
}

function prepareRelease(bundle: SkillPackage) {
  const pack = normalizeSkillPackage(bundle.files);
  const entry = platformSkillReleaseRegistry.find(skill => skill.name === pack.name);
  if (!entry || pack.name !== bundle.name || pack.package_sha256 !== bundle.package_sha256 ||
      pack.size_bytes !== bundle.size_bytes || pack.description !== bundle.description) throw new Error('平台内置技能包摘要或元数据不一致');
  return { code: entry.code, name: entry.name, pack, version: platformSkillVersion(pack) };
}

async function persistRelease(tx: Transaction, { code, pack, version }: ReturnType<typeof prepareRelease>) {
  const timestamp = new Date().toISOString();
  await tx.insert(schema.skills).values({ code, scope_type: 'platform', current_revision: 1,
    created_at: timestamp, updated_at: timestamp }).onConflictDoNothing({ target: schema.skills.code });
  const [skill] = await tx.select().from(schema.skills).where(eq(schema.skills.code, code)).for('update');
  if (!skill || skill.scope_type !== 'platform') throw new Error('平台内置技能编码已被其他来源占用');
  const [stored] = await tx.select().from(schema.skillRevisions).where(and(eq(schema.skillRevisions.skill_id, skill.id), eq(schema.skillRevisions.release_version, version)));
  if (stored) {
    if ((JSON.parse(stored.package_json) as SkillPackage).package_sha256 !== pack.package_sha256) throw new Error('已发布平台技能版本的内容已改变，请更新发布版本。');
    return { skill_code: skill.code, revision: stored.revision, release_version: version };
  }
  const [current] = await tx.select().from(schema.skillRevisions).where(and(eq(schema.skillRevisions.skill_id, skill.id), eq(schema.skillRevisions.revision, skill.current_revision)));
  if (current?.release_version) {
    const previous = current.release_version.split('.').map(Number);
    const next = version.split('.').map(Number);
    const difference = next.map((part, index) => part - (previous[index] ?? 0)).find(part => part !== 0);
    // A rolling deployment may start an older binary against a database with a newer release.
    if (difference !== undefined && difference < 0) return { skill_code: skill.code, revision: current.revision, release_version: current.release_version };
  }
  const revision = current ? current.revision + 1 : 1;
  await tx.insert(schema.skillRevisions).values({ code: createPublicCode(), skill_id: skill.id, revision,
    package_json: JSON.stringify(pack), change_summary: `平台发布 ${version}`, release_version: version, created_at: timestamp, published_at: timestamp });
  await tx.update(schema.skills).set({ current_revision: revision, updated_at: timestamp }).where(eq(schema.skills.id, skill.id));
  return { skill_code: skill.code, revision, release_version: version };
}

/** Called only from trusted release tooling and bootstrap. */
export async function ensurePlatformSkillRelease(db: Db, bundle: SkillPackage) {
  const release = prepareRelease(bundle);
  return db.transaction(tx => persistRelease(tx, release));
}

/** Publish the complete built-in catalog atomically and lock skills in registry order. */
export async function ensurePlatformSkillReleases(db: Db, bundles: readonly SkillPackage[]) {
  const releases = new Map(bundles.map(bundle => {
    const release = prepareRelease(bundle);
    return [release.name, release] as const;
  }));
  if (bundles.length !== platformSkillReleaseRegistry.length) {
    throw new Error('平台内置技能发布包必须包含完整且不重复的技能清单');
  }
  const ordered = platformSkillReleaseRegistry.map(({ name }) => {
    const release = releases.get(name);
    if (!release) throw new Error(`平台内置技能发布清单缺少 ${name}`);
    return release;
  });
  return db.transaction(async tx => {
    const published = [];
    for (const release of ordered) published.push(await persistRelease(tx, release));
    return published;
  });
}
