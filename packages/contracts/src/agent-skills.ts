import type { SkillSourceScope } from './skills.js';

/** A published revision the current owner may read in this Agent's active context. */
export interface EquippedSkill {
  code: string;
  name: string;
  description: string;
  revision: number;
  scope_type: SkillSourceScope;
  project_code: string | null;
}

export interface AgentSkills {
  equipped: EquippedSkill[];
  available: EquippedSkill[];
  revision: number;
}

export interface AgentSkillsInput {
  base_revision: number;
  skills: Array<Pick<EquippedSkill, 'code' | 'revision'>>;
  /** Explicitly discard pins in other projects only if they can no longer be used. */
  remove_unavailable?: boolean;
}

/** Untrusted SKILL.md text. Read on demand, never executed or injected into the runtime profile. */
export interface AgentSkillContent extends EquippedSkill {
  content: string;
}
