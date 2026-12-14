import type { RegisteredAgentSummary } from '../../../packages/contracts/src/agent-network';

type Portrait = Pick<RegisteredAgentSummary, 'handle' | 'portrait'>;

export function portrait(agent: Portrait) {
  if (agent.portrait != null && [0, 1, 2, 3].includes(agent.portrait)) return agent.portrait;
  let hash = 0;
  for (const char of agent.handle) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return (hash >>> 4) % 4;
}

export function ownPortrait(agent: Portrait & { owner_user_code: string }, userCode: string) {
  return userCode && agent.owner_user_code === userCode && agent.handle
    ? `/agent/companion-${portrait(agent)}.webp` : undefined;
}
