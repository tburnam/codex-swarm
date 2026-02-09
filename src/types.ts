import type { SandboxMode } from "@openai/codex-sdk";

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

export interface AgentInfo {
  name: string;
  teamName: string;
  role: string;
  model: string;
  status: AgentStatus;
  lastResponse: string | null;
  error: string | null;
}

// ── Tool Inputs ───────────────────────────────────────────────────────

export interface TeamCreateInput {
  team_name: string;
  description: string;
}

export interface TeamDeleteInput {
  team_name: string;
}

export interface AgentSpawnInput {
  team_name: string;
  agent_name: string;
  role: string;
  base_instructions: string;
  model?: string;
  cwd?: string;
  sandbox?: SandboxMode;
  initial_prompt?: string;
  wait_for_response?: boolean;
}

export interface AgentMessageInput {
  team_name: string;
  agent_name: string;
  prompt: string;
  wait_for_response?: boolean;
}

export interface AgentBroadcastInput {
  team_name: string;
  prompt: string;
  wait_for_response?: boolean;
}

export interface AgentStatusInput {
  team_name: string;
  agent_name?: string;
}

export interface AgentShutdownInput {
  team_name: string;
  agent_name: string;
}

export interface TaskCreateInput {
  team_name: string;
  subject: string;
  description: string;
  owner?: string;
  blocked_by?: number[];
}

export interface TaskUpdateInput {
  team_name: string;
  task_id: number;
  status?: TaskStatus;
  owner?: string;
  subject?: string;
  description?: string;
  add_blocks?: number[];
  add_blocked_by?: number[];
}

export interface TaskListInput {
  team_name: string;
  status_filter?: TaskStatus;
}

export interface TaskGetInput {
  team_name: string;
  task_id: number;
}

// ── Tool Response ─────────────────────────────────────────────────────

export type ToolResponse<T = unknown> =
  | { success: true; data: T }
  | { success: false; error: string };
