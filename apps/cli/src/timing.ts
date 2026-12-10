import { performance } from 'node:perf_hooks';
import { timingEnvEnabled } from './env.js';

export interface RequestTimingEntry {
  method: string;
  path: string;
  status: number | null;
  auth_ms: number;
  http_ms: number;
  parse_ms: number;
  total_ms: number;
  error?: string;
}

const cliStart = performance.now();
let enabled = timingEnvEnabled();
const entries: RequestTimingEntry[] = [];

export function enableCliTiming(flag = true): void {
  if (flag) enabled = true;
}

export function isCliTimingEnabled(): boolean {
  return enabled;
}

export function recordRequestTiming(entry: RequestTimingEntry): void {
  if (!enabled) return;
  entries.push(entry);
}

export function getRecordedTimings(): readonly RequestTimingEntry[] {
  return entries;
}

export function elapsedCliMs(): number {
  return Math.round((performance.now() - cliStart) * 10) / 10;
}

export function flushCliTimingReport(): void {
  if (!enabled) return;
  const totalMs = elapsedCliMs();
  const lines = [`[tsp timing] total=${totalMs}ms requests=${entries.length}`];
  for (const item of entries) {
    const statusText = item.status === null ? `error=${item.error ?? 'unreachable'}` : `status=${item.status}`;
    lines.push(
      `[tsp timing]   ${item.method} ${item.path} ${statusText} auth=${item.auth_ms}ms http=${item.http_ms}ms parse=${item.parse_ms}ms total=${item.total_ms}ms`,
    );
  }
  process.stderr.write(lines.join('\n') + '\n');
}
