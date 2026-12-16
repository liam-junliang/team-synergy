import type { RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';

type Portrait = Pick<RegisteredAgentSummary, 'handle' | 'portrait'>;

export const portraitLabels = ['蓝色云团', '橙色火苗', '绿色山丘', '紫色长耳', '珊瑚粉花', '金色星星', '双叶小芽', '翘尾蓝鲸'] as const;

export function portrait(agent: Portrait) {
  const selected = agent.portrait;
  if (selected != null && Number.isInteger(selected) && selected >= 0 && selected < portraitLabels.length) return selected;
  // Preserve existing automatic portraits as more manual choices become available.
  let hash = 0;
  for (const char of agent.handle) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return (hash >>> 4) % 4;
}

export function ownPortrait(agent: Portrait & { owner_user_code: string }, userCode: string) {
  return userCode && agent.owner_user_code === userCode && agent.handle
    ? `/agent/companion-${portrait(agent)}.webp` : undefined;
}
