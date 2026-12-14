import type { MemoryModelObservation, MemoryModelStatus } from '@team-synergy/contracts';
import { isMemoryModelId, memoryModelSettings } from './memory-model-config.js';

// Service-process counters only. No source text, actor, URL, key or model output
// is stored; completed capture jobs are never used as model-call evidence.
const observation: MemoryModelObservation = { scope: 'service_process', startedAt: new Date().toISOString(), attempts: 0, successes: 0, errors: 0 };
export function beginMemoryModelRequest() {
  observation.attempts++;
  observation.lastAttemptAt = new Date().toISOString();
  let completed = false;
  return (success: boolean) => {
    if (completed) return;
    completed = true;
    if (success) { observation.successes++; observation.lastSuccessAt = new Date().toISOString(); }
    else { observation.errors++; observation.lastErrorAt = new Date().toISOString(); }
  };
}

export function memoryModelStatus(canViewServiceObservations: boolean, settings = memoryModelSettings()): MemoryModelStatus {
  const { provider, model, source } = settings;
  return { provider,
    model: isMemoryModelId(model) ? model : 'invalid-configuration',
    providerSource: source === 'admin' || process.env.TSP_MEMORY_PROVIDER !== undefined ? 'explicit' : 'default',
    modelSource: source === 'admin' || process.env.TSP_MEMORY_MODEL?.trim() ? 'explicit' : 'default',
    observationScope: 'system_admin_only', ...(canViewServiceObservations ? { observation: { ...observation } } : {}) };
}
