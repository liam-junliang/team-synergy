import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { accessibleProjects, createSkillsUseCases } from '@team-synergy/application';
import type { AgentSkillContent, AgentSkills, AgentSkillsInput, EquippedSkill } from '@team-synergy/contracts';
import { DomainError } from '@team-synergy/domain';
import { schema, type Db } from '@team-synergy/persistence';
import { agentOwner, agentProjectAccess, type AgentTx } from './agent-identity.js';

const { registeredAgents: agents, projectAgentBindings: bindings, skills, skillRevisions: revisions,
  projectSkillInstallations: installations } = schema;
export const maxAgentSkills = 64;
type Pin = Pick<EquippedSkill, 'code' | 'revision' | 'project_code'>;
export type SkillOwner = { principalCode: string; agentCode: string; projectCode?: string };
type Context = Awaited<ReturnType<typeof context>>;
const unavailable = () => new DomainError('agent_skill_not_found', '此技能未装备或已不可用。');

async function context(tx: AgentTx, actor: SkillOwner, write = false) {
  const owner = await agentOwner(tx, actor.principalCode);
  const query = tx.select({ id: agents.id, revision: agents.identity_revision, pins: agents.equipped_skills_json })
    .from(agents).where(and(eq(agents.code, actor.agentCode), eq(agents.principal_id, owner.id), isNull(agents.revoked_at))).limit(1);
  const [agent] = await (write ? query.for('update') : query);
  if (!agent) throw new DomainError('agent_not_found', '未找到可用的 Agent');
  let project: { code: string; id: bigint } | undefined;
  if (actor.projectCode) {
    const { project: target } = await agentProjectAccess(tx,
      { principalCode: actor.principalCode, projectCode: null, allowTaskWrite: false }, actor.projectCode);
    const lookup = tx.select({ enabled: bindings.enabled }).from(bindings)
      .where(and(eq(bindings.agent_id, agent.id), eq(bindings.project_id, target.id))).limit(1);
    const [binding] = await (write ? lookup.for('share') : lookup);
    // A form opened before unsharing must never become a global replacement.
    if (write && !binding?.enabled) throw new DomainError('agent_skill_unavailable', '项目共享已关闭，请重新加载后再试。');
    if (binding?.enabled) project = target;
  }
  const inScope = (pin: Pin) => pin.project_code === null || pin.project_code === project?.code;
  return { ...agent, principalCode: actor.principalCode, project, inScope };
}

// The Skill Library owns the catalog and its source, share, installation and revision rules.
// Runtime and text reads restrict these same checks to the relevant pins.
async function availableSkills(tx: AgentTx, owner: Pick<Context, 'principalCode' | 'project'>, pins?: Pin[]): Promise<EquippedSkill[]> {
  if (pins && !pins.length) return [];
  const library = createSkillsUseCases(tx);
  const actor = { principalCode: owner.principalCode };
  const accessible = new Map<string, number[]>();
  const codes = (project: boolean) => pins?.filter(pin => (pin.project_code !== null) === project).map(pin => pin.code);
  if (!pins || pins.some(pin => pin.project_code === null)) {
    const platform = await library.listPlatformSkills({ ...actor, codes: codes(false) });
    if (!platform.ok) throw new DomainError('skill_forbidden', '暂时无法访问技能库。');
    for (const row of platform.data) if (!row.archived) accessible.set(row.code, row.available_revisions);
  }
  if (owner.project && (!pins || pins.some(pin => pin.project_code !== null))) {
    const local = await library.listSkills({ ...actor, projectCode: owner.project.code, view: 'available', codes: codes(true) });
    if (!local.ok) throw new DomainError('skill_forbidden', '暂时无法访问项目技能库。');
    for (const row of local.data) {
      if (!row.archived && row.scope_type !== 'platform') accessible.set(row.code, row.available_revisions);
    }
  }
  if (!accessible.size) return [];

  // A summary can describe a newer draft. Only project the pinned published edition's metadata.
  const rows = await tx.select({
    code: skills.code, scope_type: skills.scope_type, revision: revisions.revision,
    name: sql<string>`${revisions.package_json}::json ->> 'name'`,
    description: sql<string>`${revisions.package_json}::json ->> 'description'`,
    installed: installations.enabled,
  }).from(skills).innerJoin(revisions, eq(revisions.skill_id, skills.id))
    .leftJoin(installations, and(eq(installations.skill_id, skills.id),
      owner.project ? eq(installations.project_id, owner.project.id) : sql`false`))
    .where(and(inArray(skills.code, [...accessible.keys()]), eq(skills.archived, false), isNotNull(revisions.published_at)))
    .orderBy(asc(skills.code), desc(revisions.revision));
  return rows.flatMap<EquippedSkill>(({ installed, ...row }) => {
    if (!accessible.get(row.code)?.includes(row.revision)) return [];
    if (row.scope_type === 'platform') return [{ ...row, project_code: null }];
    if (!owner.project || installed === false) return [];
    return [{ ...row, project_code: owner.project.code }];
  });
}

function samePin(pin: Pin, other?: Pin) {
  return pin.code === other?.code && pin.revision === other.revision && pin.project_code === other.project_code;
}

function resolvePins(pins: Pin[], available: EquippedSkill[]) {
  return pins.flatMap(pin => available.filter(entry => samePin(pin, entry)));
}

async function availableOtherPins(tx: AgentTx, owner: Context, pins: Pin[]) {
  if (!pins.length) return pins;
  // Batch the project check first. Only query each still-authorized catalog for its pinned codes.
  const { projects, users } = schema;
  const access = accessibleProjects(tx, eq(users.code, owner.principalCode));
  const codes = [...new Set(pins.flatMap(pin => pin.project_code ? [pin.project_code] : []))];
  const shared = await tx.select({ code: projects.code, id: projects.id }).from(bindings)
    .innerJoin(projects, eq(projects.id, bindings.project_id)).innerJoin(access, eq(access.projectId, projects.id))
    .where(and(eq(bindings.agent_id, owner.id), eq(bindings.enabled, true), eq(projects.status, 'active'), inArray(projects.code, codes)));
  const keep = new Set<Pin>();
  for (const project of shared) {
    const group = pins.filter(pin => pin.project_code === project.code);
    const available = await availableSkills(tx, { principalCode: owner.principalCode, project }, group);
    for (const pin of group) if (available.some(entry => samePin(pin, entry))) keep.add(pin);
  }
  return pins.filter(pin => keep.has(pin));
}

export async function resolveEquippedSkills(tx: AgentTx, principalCode: string, agentCode: string, projectCode?: string) {
  const owner = await context(tx, { principalCode, agentCode, projectCode });
  const pins = owner.pins.filter(owner.inScope);
  return resolvePins(pins, await availableSkills(tx, owner, pins));
}

export async function agentSkills(db: Db, actor: SkillOwner, input?: AgentSkillsInput): Promise<AgentSkills> {
  return db.transaction(async tx => {
    const owner = await context(tx, actor, !!input);
    if (input && input.base_revision !== owner.revision) {
      throw new DomainError('agent_revision_conflict', 'Agent 已更新，请重新加载后再保存。');
    }
    const available = await availableSkills(tx, owner);
    const current = owner.pins.filter(owner.inScope);
    if (!input) return { revision: owner.revision, available, equipped: resolvePins(current, available) };
    const equipped = input.skills.map(pin => {
      const match = available.find(item => item.code === pin.code && item.revision === pin.revision);
      if (!match) throw new DomainError('agent_skill_unavailable', '所选技能版本已不可用，请重新加载后再试。');
      return match;
    });
    const pins = equipped.map(({ code, revision, project_code }) => ({ code, revision, project_code }));
    const other = owner.pins.filter(pin => !owner.inScope(pin));
    const preserved = input.remove_unavailable === true ? await availableOtherPins(tx, owner, other) : other;
    if (preserved.length + pins.length > maxAgentSkills) {
      throw new DomainError('agent_skill_limit', '每个 Agent 最多可装备 64 个技能。');
    }
    const changed = preserved.length !== other.length || pins.length !== current.length || pins.some((pin, i) => !samePin(pin, current[i]));
    if (!changed) return { revision: owner.revision, available, equipped };
    const revision = owner.revision + 1;
    await tx.update(agents).set({ equipped_skills_json: [...preserved, ...pins], identity_revision: revision, updated_at: new Date() })
      .where(eq(agents.id, owner.id));
    return { revision, available, equipped };
  }, input ? undefined : { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export async function readAgentSkill(db: Db, actor: SkillOwner, skillCode: string): Promise<AgentSkillContent> {
  return db.transaction(async tx => {
    const owner = await context(tx, actor);
    const pin = owner.pins.find(entry => owner.inScope(entry) && entry.code === skillCode);
    if (!pin) throw unavailable();
    const [equipped] = resolvePins([pin], await availableSkills(tx, owner, [pin]));
    if (!equipped) throw unavailable();
    const [entry] = await tx.select({
      data: sql<string>`(SELECT f->>'content_base64' FROM json_array_elements(${revisions.package_json}::json -> 'files') f
        WHERE f->>'path' = 'SKILL.md' LIMIT 1)`,
    }).from(skills).innerJoin(revisions, eq(skills.id, revisions.skill_id))
      .where(and(eq(skills.code, pin.code), eq(skills.archived, false),
        eq(revisions.revision, pin.revision), isNotNull(revisions.published_at))).limit(1);
    if (!entry?.data) throw unavailable();
    return { ...equipped, content: Buffer.from(entry.data, 'base64').toString('utf8') };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
