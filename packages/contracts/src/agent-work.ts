/** A private, bounded progress record. Neither a transcript nor permission to act. */
export type WorkEventKind = 'note' | 'progress' | 'checkpoint' | 'decision' | 'failure' | 'result' | 'pause' | 'complete' | 'reopen';

export interface WorkEventInput {
  thread_key: string;
  event_key: string;
  title: string;
  summary: string;
  project_code?: string;
  host?: string;
  kind?: WorkEventKind;
  /** A host heartbeat contributes timing and artifact references, never intent. */
  activity_only?: boolean;
  occurred_at?: string;
  completed?: string[];
  pending?: string[];
  artifacts?: string[];
  next_step?: string;
}

export interface WorkEvent {
  event_code: string;
  event_key: string;
  kind: WorkEventKind;
  activity_only?: boolean;
  host: string;
  occurred_at: string;
  summary: string;
  completed: string[];
  pending: string[];
  artifacts: string[];
  next_step: string;
}

export interface WorkCheckpoint {
  summary: string;
  completed: string[];
  pending: string[];
  /** Further open items retained in the event history beyond this snapshot's display window. */
  pending_omitted?: number;
  artifacts: string[];
  next_step: string;
  lessons: string[];
  superseded: string[];
  created_at: string;
  source: 'rules' | 'model';
  event_count: number;
}

export interface WorkThread {
  thread_code: string;
  thread_key: string;
  title: string;
  project_code: string | null;
  status: 'active' | 'paused' | 'done';
  last_event_at: string;
  event_count: number;
  summary: string;
  host: string;
  sleep_pending: boolean;
  checkpoint: WorkCheckpoint | null;
}

export interface WorkThreadDetail {
  thread: WorkThread;
  events: WorkEvent[];
  has_more: boolean;
  /** Suggestions from other authorized projects, only in an unscoped owner view. */
  related?: Array<{ thread_code: string; title: string; project_code: string | null; reason: 'thread_key' | 'git' }>;
  changes: {
    project_changed: boolean;
    current_snapshot: number | null;
    checkpoint_snapshot: number | null;
    new_events: number;
  };
}
