// ── Team ──────────────────────────────────────────────────────────────

export interface TeamMember {
  name: string;
  role: string;
  model?: string;
}

export interface TeamConfig {
  name: string;
  description: string;
  createdAt: string;
  members: TeamMember[];
}

// ── Task ──────────────────────────────────────────────────────────────

export type TaskStatus = "pending" | "in_progress" | "completed";

export interface TaskData {
  id: number;
  subject: string;
  description: string;
  status: TaskStatus;
  owner: string | null;
  blocks: number[];
  blockedBy: number[];
  createdAt: string;
  updatedAt: string;
}

export interface TaskCounter {
  nextId: number;
}

// ── Agent ─────────────────────────────────────────────────────────────

export type AgentStatus = "idle" | "running" | "failed" | "shutdown";
export type AgentExitReason = "success" | "timeout" | "error" | "shutdown";

export interface AgentEvent {
  type:
    | "spawned"
    | "running"
    | "idle"
    | "failed"
    | "shutdown"
    | "restarted"
    | "warning"
    | "retrying"
    | "policy_updated";
  timestamp: string;        // ISO 8601
  detail?: string;          // optional context (e.g. error message, prompt snippet)
}

export interface AgentInfo {
  name: string;
  teamName: string;
  role: string;
  model: string;
  cwd: string;
  status: AgentStatus;
  lastResponse: string | null;
  error: string | null;
  pendingMessages: number;
  events: AgentEvent[];           // full timeline
  startedAt: string | null;       // when current/last run started
  durationMs: number | null;      // elapsed ms for current/last run
  currentActivity: string | null; // what agent is actively doing (from streaming)
  activityDurationMs: number | null; // how long current activity has been running
  attemptCount: number;
  maxRetries: number;
  lastFailureAt: string | null;
  nextRetryAt: string | null;
  lastExitReason: AgentExitReason | null;
}

// ── Tool Response ─────────────────────────────────────────────────────

export type ToolResponse<T = unknown> =
  | { success: true; data: T }
  | { success: false; error: string };
