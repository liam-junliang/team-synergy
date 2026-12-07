import type { Command } from 'commander';

export interface ExperienceWriteOptions {
  allowPersonalExperienceWrite?: boolean;
  allowProjectExperienceWrite?: boolean;
}

export function experienceWriteFlags(command: Command) {
  return command.option('--allow-personal-experience-write', '开放本人经验提议和结果记录')
    .option('--allow-project-experience-write', '开放项目经验提议和结果记录，仍需项目授权');
}

export function experienceWriteScopes(options: ExperienceWriteOptions) {
  const scopes: Array<'personal' | 'project'> = [];
  if (options.allowPersonalExperienceWrite) scopes.push('personal');
  if (options.allowProjectExperienceWrite) scopes.push('project');
  return scopes;
}
