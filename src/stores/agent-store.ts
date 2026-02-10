import {
  Codex,
  type ApprovalMode,
  type SandboxMode,
  type Thread,
  type ThreadItem,
  type WebSearchMode,
} from "@openai/codex-sdk";
import type {
  AgentEvent,
  AgentExitReason,
  AgentInfo,
  AgentStatus,
} from "../types.js";

export const DEFAULT_MODEL =
  process.env.CODEX_SWARM_DEFAULT_MODEL || "gpt-5-codex";
const MAX_QUEUE_DEPTH = 20;

const DEFAULT_EXEC_TIMEOUT_MS = envPositiveInt(
  "CODEX_SWARM_EXEC_TIMEOUT_MS",
  300_000,
); // 5 min
const MAX_RUN_TIMEOUT_MS = envPositiveInt(
  "CODEX_SWARM_MAX_RUN_TIMEOUT_MS",
  3_600_000,
); // 1 hour hard cap
const DEFAULT_AUTO_RECOVERY = process.env.CODEX_SWARM_AUTO_RECOVERY !== "false";
const DEFAULT_MAX_RETRIES = envNonNegativeInt("CODEX_SWARM_MAX_RETRIES", 3);
const DEFAULT_RETRY_BACKOFF_MS = envPositiveInt(
  "CODEX_SWARM_RETRY_BACKOFF_MS",
  5_000,
); // 5s base
const SUPERVISOR_POLL_MS = envPositiveInt(
  "CODEX_SWARM_SUPERVISOR_POLL_MS",
  2_000,
);
const COMMAND_TIMEOUT_MS = envPositiveInt(
  "CODEX_SWARM_COMMAND_TIMEOUT_MS",
  30_000,
); // 30s
const STUCK_CHECK_INTERVAL_MS = envPositiveInt(
  "CODEX_SWARM_STUCK_CHECK_INTERVAL_MS",
  5_000,
);
const DEFAULT_WAIT_TIMEOUT_MS = 300_000;

const SHUTDOWN_ABORT_REASON = "swarm_shutdown";
const FORCE_RESTART_ABORT_REASON = "force_restart";
const COMMAND_STUCK_ABORT_REASON = "command_stuck";

// Platform-level guardrails prepended to every agent's instructions
const PLATFORM_GUARDRAILS = `PLATFORM RULES (always follow):
- NEVER use shell heredocs (cat <<EOF, cat <<'EOF') to write files. They will hang.
- Use the built-in file editing capabilities instead of shell commands for writing files.
- For multi-file creation, write one file at a time using file edits, not shell pipes.
- Avoid long-running shell commands. If a command takes >10s, break it into smaller steps.
`;

interface QueuedMessage {
  prompt: string;
  maxRunMs: number;
}

interface ActiveRun {
  prompt: string;
  maxRunMs: number;
}

interface AgentEntry {
  name: string;
  teamName: string;
  role: string;
  model: string;
  cwd: string;
  thread: Thread;
  status: AgentStatus;
  lastResponse: string | null;
  error: string | null;
  runPromise: Promise<unknown> | null;
  abortController: AbortController | null;
  lastPrompt: string | null;
  lastPromptMaxRunMs: number | null;
  messageQueue: QueuedMessage[];
  events: AgentEvent[];
  startedAt: number | null;
  lastDurationMs: number | null;
  currentActivity: string | null;
  activityStartedAt: number | null;

  // Recovery policy
  maxRunMs: number;
  autoRestart: boolean;
  maxRetries: number;
  retryBackoffMs: number;

  // Recovery state
  attemptCount: number;
  lastFailureAt: number | null;
  nextRetryAt: number | null;
  lastExitReason: AgentExitReason | null;
  lastFailureRetryable: boolean;

  // Active run state
  activeRun: ActiveRun | null;
  attemptSeq: number;
  activeAttemptId: number | null;
  bootstrapPrompt: string | null;
}

interface RunFailure {
  message: string;
  exitReason: AgentExitReason;
  retryable: boolean;
}

interface CommandStuckAbortReason {
  type: typeof COMMAND_STUCK_ABORT_REASON;
  activity: string;
  elapsedMs: number;
}

interface SpawnInheritanceContext {
  cwd?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalMode;
  additionalDirectories?: string[];
  networkAccessEnabled?: boolean;
  webSearchMode?: WebSearchMode;
}

// Singleton Codex instance (shared across all agents)
let codexInstance: Codex | null = null;

function getCodex(): Codex {
  if (!codexInstance) {
    codexInstance = new Codex();
  }
  return codexInstance;
}

// In-memory map: "teamName/agentName" -> AgentEntry
const agents = new Map<string, AgentEntry>();

function agentKey(teamName: string, agentName: string): string {
  return `${teamName}/${agentName}`;
}

function envPositiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function envNonNegativeInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function truncate(text: string | null, maxLen: number): string | null {
  if (!text) return text;
  return text.length > maxLen ? text.slice(0, maxLen) + "..." : text;
}

function recordEvent(
  entry: AgentEntry,
  type: AgentEvent["type"],
  detail?: string,
): void {
  entry.events.push({
    type,
    timestamp: new Date().toISOString(),
    ...(detail !== undefined ? { detail } : {}),
  });
}

function updateActivity(entry: AgentEntry, item: ThreadItem): void {
  const previous = entry.currentActivity;
  switch (item.type) {
    case "command_execution":
      entry.currentActivity = `Executing: ${item.command}`;
      break;
    case "file_change":
      entry.currentActivity = `Editing: ${item.changes.map((c) => c.path).join(", ")}`;
      break;
    case "mcp_tool_call":
      entry.currentActivity = `Calling tool: ${item.tool}`;
      break;
    case "reasoning":
      entry.currentActivity = "Thinking...";
      break;
    default:
      break;
  }
  if (entry.currentActivity !== previous) {
    entry.activityStartedAt = Date.now();
  }
}

function normalizeMaxRunMs(maxRunMs: number | undefined, fallback: number): number {
  const value = maxRunMs ?? fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("max_run_ms must be a positive integer");
  }
  return Math.min(Math.floor(value), MAX_RUN_TIMEOUT_MS);
}

function normalizeMaxRetries(maxRetries: number | undefined, fallback: number): number {
  const value = maxRetries ?? fallback;
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("max_retries must be a non-negative integer");
  }
  return Math.floor(value);
}

function normalizeRetryBackoffMs(
  retryBackoffMs: number | undefined,
  fallback: number,
): number {
  const value = retryBackoffMs ?? fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("retry_backoff_ms must be a positive integer");
  }
  return Math.floor(value);
}

function computeRetryDelayMs(baseMs: number, retryNumber: number): number {
  const exponent = Math.min(Math.max(retryNumber - 1, 0), 10);
  const baseDelay = baseMs * 2 ** exponent;
  const jitter = Math.floor(baseDelay * 0.2 * Math.random());
  return Math.min(baseDelay + jitter, MAX_RUN_TIMEOUT_MS);
}

function isCommandStuckAbortReason(reason: unknown): reason is CommandStuckAbortReason {
  return typeof reason === "object"
    && reason !== null
    && (reason as { type?: unknown }).type === COMMAND_STUCK_ABORT_REASON
    && typeof (reason as { activity?: unknown }).activity === "string"
    && typeof (reason as { elapsedMs?: unknown }).elapsedMs === "number";
}

async function executePrompt(
  entry: AgentEntry,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  // Try streaming for real-time activity tracking; fall back to run() if unavailable
  try {
    const streamed = await entry.thread.runStreamed(prompt, { signal });
    let finalResponse = "";
    for await (const event of streamed.events) {
      if (event.type === "item.started") {
        updateActivity(entry, event.item);
      } else if (
        event.type === "item.completed" &&
        event.item.type === "agent_message"
      ) {
        finalResponse = event.item.text;
      }
    }
    entry.currentActivity = null;
    entry.activityStartedAt = null;
    return finalResponse;
  } catch (err) {
    // If runStreamed failed after emitting activity, treat as real failure.
    if (entry.currentActivity !== null) {
      throw err;
    }
    const turn = await entry.thread.run(prompt, { signal });
    return turn.finalResponse;
  }
}

function toInfo(entry: AgentEntry): AgentInfo {
  return {
    name: entry.name,
    teamName: entry.teamName,
    role: entry.role,
    model: entry.model,
    cwd: entry.cwd,
    status: entry.status,
    lastResponse: entry.lastResponse,
    error: entry.error,
    pendingMessages: entry.messageQueue.length,
    events: entry.events,
    startedAt: entry.startedAt ? new Date(entry.startedAt).toISOString() : null,
    durationMs:
      entry.status === "running" && entry.startedAt
        ? Date.now() - entry.startedAt
        : entry.lastDurationMs,
    currentActivity: entry.currentActivity,
    activityDurationMs:
      entry.activityStartedAt && entry.currentActivity
        ? Date.now() - entry.activityStartedAt
        : null,
    attemptCount: entry.attemptCount,
    maxRetries: entry.maxRetries,
    lastFailureAt: entry.lastFailureAt
      ? new Date(entry.lastFailureAt).toISOString()
      : null,
    nextRetryAt: entry.nextRetryAt ? new Date(entry.nextRetryAt).toISOString() : null,
    lastExitReason: entry.lastExitReason,
  };
}

export async function spawnAgent(opts: {
  teamName: string;
  agentName: string;
  role: string;
  baseInstructions: string;
  model?: string;
  cwd?: string;
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalMode;
  additionalDirectories?: string[];
  networkAccessEnabled?: boolean;
  webSearchMode?: WebSearchMode;
  inheritedContext?: SpawnInheritanceContext;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  initialPrompt?: string;
  maxRunMs?: number;
  autoRestart?: boolean;
  maxRetries?: number;
  retryBackoffMs?: number;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  if (agents.has(key)) {
    throw new Error(
      `Agent "${opts.agentName}" already exists in team "${opts.teamName}"`,
    );
  }

  const resolvedCwd = opts.cwd ?? opts.inheritedContext?.cwd ?? process.cwd();
  const { stat } = await import("node:fs/promises");
  try {
    const cwdStats = await stat(resolvedCwd);
    if (!cwdStats.isDirectory()) {
      throw new Error(`cwd "${resolvedCwd}" is not a directory`);
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`cwd "${resolvedCwd}" does not exist`);
    }
    throw err;
  }

  const codex = getCodex();
  const model = opts.model ?? DEFAULT_MODEL;
  const thread = codex.startThread({
    model,
    workingDirectory: resolvedCwd,
    skipGitRepoCheck: true,
    sandboxMode: opts.sandbox ?? opts.inheritedContext?.sandbox ?? "workspace-write",
    approvalPolicy:
      opts.approvalPolicy ?? opts.inheritedContext?.approvalPolicy ?? "never",
    additionalDirectories:
      opts.additionalDirectories ?? opts.inheritedContext?.additionalDirectories,
    networkAccessEnabled:
      opts.networkAccessEnabled ?? opts.inheritedContext?.networkAccessEnabled,
    webSearchMode: opts.webSearchMode ?? opts.inheritedContext?.webSearchMode,
    modelReasoningEffort: opts.reasoningEffort ?? "high",
  });

  const entry: AgentEntry = {
    name: opts.agentName,
    teamName: opts.teamName,
    role: opts.role,
    model,
    cwd: resolvedCwd,
    thread,
    status: "idle",
    lastResponse: null,
    error: null,
    runPromise: null,
    abortController: null,
    lastPrompt: null,
    lastPromptMaxRunMs: null,
    messageQueue: [],
    events: [],
    startedAt: null,
    lastDurationMs: null,
    currentActivity: null,
    activityStartedAt: null,
    maxRunMs: normalizeMaxRunMs(opts.maxRunMs, DEFAULT_EXEC_TIMEOUT_MS),
    autoRestart: opts.autoRestart ?? DEFAULT_AUTO_RECOVERY,
    maxRetries: normalizeMaxRetries(opts.maxRetries, DEFAULT_MAX_RETRIES),
    retryBackoffMs: normalizeRetryBackoffMs(
      opts.retryBackoffMs,
      DEFAULT_RETRY_BACKOFF_MS,
    ),
    attemptCount: 0,
    lastFailureAt: null,
    nextRetryAt: null,
    lastExitReason: null,
    lastFailureRetryable: false,
    activeRun: null,
    attemptSeq: 0,
    activeAttemptId: null,
    bootstrapPrompt: null,
  };

  agents.set(key, entry);
  recordEvent(entry, "spawned");

  for (const [otherKey, other] of agents) {
    if (
      otherKey !== key &&
      other.cwd === resolvedCwd &&
      other.status !== "shutdown"
    ) {
      recordEvent(
        entry,
        "warning",
        `Workspace conflict: agent "${other.name}" in team "${other.teamName}" shares cwd "${resolvedCwd}". File operations may conflict.`,
      );
      break;
    }
  }

  const guardedInstructions = `${PLATFORM_GUARDRAILS}\n${opts.baseInstructions}`;
  entry.bootstrapPrompt = guardedInstructions;

  ensureStuckDetection();
  ensureSupervisorLoop();

  if (opts.initialPrompt !== undefined) {
    entry.bootstrapPrompt = null;
    const combinedPrompt =
      `${guardedInstructions}\n\n---\n\n${opts.initialPrompt}`;
    runIdleAgentInBackground(entry, combinedPrompt, entry.maxRunMs);
  }
  return toInfo(entry);
}

export async function messageAgent(opts: {
  teamName: string;
  agentName: string;
  prompt: string;
  maxRunMs?: number;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(
      `Agent "${opts.agentName}" not found in team "${opts.teamName}"`,
    );
  }
  if (entry.status === "shutdown") {
    throw new Error(`Agent "${opts.agentName}" has been shut down.`);
  }

  const maxRunMs = normalizeMaxRunMs(opts.maxRunMs, entry.maxRunMs);

  if (entry.status === "running" || entry.status === "failed") {
    queueMessage(entry, opts.prompt, maxRunMs);
    return toInfo(entry);
  }

  runIdleAgentInBackground(entry, withBootstrapPrompt(entry, opts.prompt), maxRunMs);
  return toInfo(entry);
}

export async function broadcastMessage(opts: {
  teamName: string;
  prompt: string;
  maxRunMs?: number;
}): Promise<AgentInfo[]> {
  const teamAgents = getTeamAgents(opts.teamName);
  if (teamAgents.length === 0) {
    throw new Error(`No agents found in team "${opts.teamName}"`);
  }

  const results: AgentInfo[] = [];
  for (const entry of teamAgents) {
    if (entry.status === "shutdown") continue;
    const maxRunMs = normalizeMaxRunMs(opts.maxRunMs, entry.maxRunMs);
    if (entry.status === "running" || entry.status === "failed") {
      queueMessage(entry, opts.prompt, maxRunMs);
      results.push(toInfo(entry));
      continue;
    }
    runIdleAgentInBackground(
      entry,
      withBootstrapPrompt(entry, opts.prompt),
      maxRunMs,
    );
    results.push(toInfo(entry));
  }
  return results;
}

export function getAgentStatus(
  teamName: string,
  agentName?: string,
): AgentInfo | AgentInfo[] {
  if (agentName) {
    const key = agentKey(teamName, agentName);
    const entry = agents.get(key);
    if (!entry) {
      throw new Error(
        `Agent "${agentName}" not found in team "${teamName}"`,
      );
    }
    return toInfo(entry);
  }
  return getTeamAgents(teamName).map(toInfo);
}

export function shutdownAgent(teamName: string, agentName: string): AgentInfo {
  const key = agentKey(teamName, agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(`Agent "${agentName}" not found in team "${teamName}"`);
  }

  entry.activeAttemptId = null;
  entry.abortController?.abort(SHUTDOWN_ABORT_REASON);
  entry.abortController = null;
  entry.runPromise = null;
  entry.status = "shutdown";
  entry.error = "Agent was shut down";
  entry.lastExitReason = "shutdown";
  entry.nextRetryAt = null;
  entry.currentActivity = null;
  entry.activityStartedAt = null;

  clearActiveRun(entry);
  entry.messageQueue = [];
  notifyWaiters(entry);
  recordEvent(entry, "shutdown");

  agents.delete(key);
  stopIdleBackgroundLoops();
  return toInfo(entry);
}

export function shutdownTeamAgents(teamName: string): AgentInfo[] {
  const teamAgents = getTeamAgents(teamName);
  const results: AgentInfo[] = [];
  for (const entry of teamAgents) {
    entry.activeAttemptId = null;
    entry.abortController?.abort(SHUTDOWN_ABORT_REASON);
    entry.abortController = null;
    entry.runPromise = null;
    entry.status = "shutdown";
    entry.error = "Agent was shut down";
    entry.lastExitReason = "shutdown";
    entry.nextRetryAt = null;
    entry.currentActivity = null;
    entry.activityStartedAt = null;

    clearActiveRun(entry);
    entry.messageQueue = [];
    notifyWaiters(entry);
    recordEvent(entry, "shutdown");
    agents.delete(agentKey(teamName, entry.name));
    results.push(toInfo(entry));
  }
  stopIdleBackgroundLoops();
  return results;
}

export async function restartAgent(opts: {
  teamName: string;
  agentName: string;
  retryLastPrompt?: boolean;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(
      `Agent "${opts.agentName}" not found in team "${opts.teamName}"`,
    );
  }

  if (entry.status !== "failed" && entry.status !== "running") {
    throw new Error(
      `Agent "${opts.agentName}" is not in a failed or running state (current: ${entry.status}). Only failed or running agents can be restarted.`,
    );
  }

  if (entry.status === "running") {
    entry.activeAttemptId = null;
    entry.abortController?.abort(FORCE_RESTART_ABORT_REASON);
    entry.abortController = null;
    entry.runPromise = null;
  }

  entry.status = "idle";
  entry.error = null;
  entry.nextRetryAt = null;
  entry.lastFailureAt = null;
  entry.lastFailureRetryable = false;
  entry.currentActivity = null;
  entry.activityStartedAt = null;
  recordEvent(entry, "restarted");

  if (opts.retryLastPrompt) {
    if (entry.activeRun) {
      entry.attemptCount = 0;
      runAttempt(entry, true);
      return toInfo(entry);
    }
    if (entry.lastPrompt) {
      const maxRunMs = entry.lastPromptMaxRunMs ?? entry.maxRunMs;
      runIdleAgentInBackground(entry, entry.lastPrompt, maxRunMs);
      return toInfo(entry);
    }
    drainQueue(entry);
    return toInfo(entry);
  }

  clearActiveRun(entry);
  entry.attemptCount = 0;
  drainQueue(entry);
  return toInfo(entry);
}

export function updateAgentPolicy(opts: {
  teamName: string;
  agentName: string;
  maxRunMs?: number;
  autoRestart?: boolean;
  maxRetries?: number;
  retryBackoffMs?: number;
}): AgentInfo {
  const key = agentKey(opts.teamName, opts.agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(
      `Agent "${opts.agentName}" not found in team "${opts.teamName}"`,
    );
  }

  const changes: string[] = [];
  if (opts.maxRunMs !== undefined) {
    entry.maxRunMs = normalizeMaxRunMs(opts.maxRunMs, entry.maxRunMs);
    changes.push(`maxRunMs=${entry.maxRunMs}`);
  }
  if (opts.autoRestart !== undefined) {
    entry.autoRestart = opts.autoRestart;
    changes.push(`autoRestart=${entry.autoRestart}`);
  }
  if (opts.maxRetries !== undefined) {
    entry.maxRetries = normalizeMaxRetries(opts.maxRetries, entry.maxRetries);
    changes.push(`maxRetries=${entry.maxRetries}`);
  }
  if (opts.retryBackoffMs !== undefined) {
    entry.retryBackoffMs = normalizeRetryBackoffMs(
      opts.retryBackoffMs,
      entry.retryBackoffMs,
    );
    changes.push(`retryBackoffMs=${entry.retryBackoffMs}`);
  }

  if (changes.length === 0) {
    throw new Error("At least one policy field must be provided");
  }

  recordEvent(entry, "policy_updated", `Updated policy: ${changes.join(", ")}`);

  // If agent is currently failed and retryable, re-evaluate schedule with new policy.
  if (
    entry.status === "failed" &&
    entry.autoRestart &&
    entry.activeRun &&
    entry.lastFailureRetryable
  ) {
    const retriesUsed = Math.max(entry.attemptCount - 1, 0);
    if (retriesUsed < entry.maxRetries) {
      entry.nextRetryAt = Date.now();
      recordEvent(entry, "retrying", "Retry scheduled immediately after policy update");
    } else {
      entry.nextRetryAt = null;
    }
  }

  return toInfo(entry);
}

// ── Helpers ───────────────────────────────────────────────────────────

function getTeamAgents(teamName: string): AgentEntry[] {
  const result: AgentEntry[] = [];
  for (const [key, entry] of agents) {
    if (key.startsWith(`${teamName}/`)) {
      result.push(entry);
    }
  }
  return result;
}

function queueMessage(entry: AgentEntry, prompt: string, maxRunMs: number): void {
  if (entry.messageQueue.length >= MAX_QUEUE_DEPTH) {
    throw new Error(
      `Agent "${entry.name}" message queue is full (max ${MAX_QUEUE_DEPTH}). Wait for the agent to process pending messages.`,
    );
  }
  entry.messageQueue.push({
    prompt,
    maxRunMs,
  });
}

function withBootstrapPrompt(entry: AgentEntry, prompt: string): string {
  if (!entry.bootstrapPrompt) return prompt;
  const combinedPrompt = `${entry.bootstrapPrompt}\n\n---\n\n${prompt}`;
  entry.bootstrapPrompt = null;
  return combinedPrompt;
}

function runIdleAgentInBackground(
  entry: AgentEntry,
  prompt: string,
  maxRunMs: number,
): void {
  if (entry.status !== "idle" || entry.activeRun) {
    throw new Error(
      `Agent "${entry.name}" is not idle and cannot start a background run.`,
    );
  }
  startRun(entry, {
    prompt,
    maxRunMs,
  });
}

function startRun(entry: AgentEntry, run: ActiveRun): void {
  if (entry.status !== "idle" || entry.activeRun) {
    throw new Error(
      `Agent "${entry.name}" is currently ${entry.status}; cannot start a new run.`,
    );
  }
  entry.activeRun = run;
  entry.attemptCount = 0;
  entry.nextRetryAt = null;
  runAttempt(entry, false);
}

function runAttempt(entry: AgentEntry, isRetry: boolean): void {
  const activeRun = entry.activeRun;
  if (!activeRun) return;

  const attemptId = ++entry.attemptSeq;
  entry.activeAttemptId = attemptId;
  entry.attemptCount += 1;
  entry.lastPrompt = activeRun.prompt;
  entry.lastPromptMaxRunMs = activeRun.maxRunMs;
  entry.status = "running";
  entry.error = null;
  entry.startedAt = Date.now();
  entry.currentActivity = null;
  entry.activityStartedAt = null;
  entry.nextRetryAt = null;
  if (isRetry) {
    const retryNumber = Math.max(entry.attemptCount - 1, 1);
    recordEvent(
      entry,
      "retrying",
      `Starting retry ${retryNumber}/${entry.maxRetries}`,
    );
  }
  recordEvent(entry, "running");

  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(activeRun.maxRunMs),
  ]);
  entry.abortController = controller;

  const attemptPromise: Promise<void> = (async () => {
    try {
      const response = await executePrompt(entry, activeRun.prompt, signal);
      completeAttemptSuccess(entry, attemptId, response);
    } catch (err: unknown) {
      completeAttemptFailure(entry, attemptId, err, signal);
    }
  })();
  entry.runPromise = attemptPromise;
  void attemptPromise.finally(() => {
    if (entry.abortController === controller) {
      entry.abortController = null;
    }
    if (entry.runPromise === attemptPromise) {
      entry.runPromise = null;
    }
  });
}

function completeAttemptSuccess(
  entry: AgentEntry,
  attemptId: number,
  response: string,
): void {
  if (entry.activeAttemptId !== attemptId) {
    return;
  }
  entry.activeAttemptId = null;
  entry.lastResponse = response;
  entry.status = "idle";
  entry.error = null;
  entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
  entry.currentActivity = null;
  entry.activityStartedAt = null;
  entry.lastExitReason = "success";
  entry.lastFailureAt = null;
  entry.lastFailureRetryable = false;
  entry.nextRetryAt = null;
  recordEvent(entry, "idle", truncate(response, 200) ?? undefined);
  notifyWaiters(entry);
  clearActiveRun(entry);
  drainQueue(entry);
}

function completeAttemptFailure(
  entry: AgentEntry,
  attemptId: number,
  err: unknown,
  signal: AbortSignal,
): void {
  if (entry.activeAttemptId !== attemptId) {
    return;
  }
  entry.activeAttemptId = null;

  const failure = classifyRunError(err, signal);
  entry.status = "failed";
  entry.error = failure.message;
  entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
  entry.currentActivity = null;
  entry.activityStartedAt = null;
  entry.lastFailureAt = Date.now();
  entry.lastFailureRetryable = failure.retryable;
  entry.lastExitReason = failure.exitReason;
  recordEvent(entry, "failed", failure.message);
  notifyWaiters(entry);

  if (shouldAutoRetry(entry, failure)) {
    scheduleRetry(entry);
    return;
  }

  entry.nextRetryAt = null;
  clearActiveRun(entry);
}

function shouldAutoRetry(entry: AgentEntry, failure: RunFailure): boolean {
  if (!entry.autoRestart) return false;
  if (!entry.activeRun) return false;
  if (!failure.retryable) return false;
  const retriesUsed = Math.max(entry.attemptCount - 1, 0);
  return retriesUsed < entry.maxRetries;
}

function scheduleRetry(entry: AgentEntry): void {
  const retriesUsed = Math.max(entry.attemptCount - 1, 0);
  const nextRetryNumber = retriesUsed + 1;
  const delay = computeRetryDelayMs(entry.retryBackoffMs, nextRetryNumber);
  entry.nextRetryAt = Date.now() + delay;
  recordEvent(
    entry,
    "retrying",
    `Retry ${nextRetryNumber}/${entry.maxRetries} scheduled in ${delay}ms`,
  );
}

function clearActiveRun(entry: AgentEntry): void {
  entry.activeRun = null;
}

function drainQueue(entry: AgentEntry): void {
  if (entry.status !== "idle" || entry.activeRun) return;
  const next = entry.messageQueue.shift();
  if (!next) return;

  startRun(entry, {
    prompt: next.prompt,
    maxRunMs: next.maxRunMs,
  });
}

function classifyRunError(err: unknown, signal: AbortSignal): RunFailure {
  const reason = signal.reason;
  if (reason === SHUTDOWN_ABORT_REASON) {
    return {
      message: "Agent was shut down",
      exitReason: "shutdown",
      retryable: false,
    };
  }
  if (reason === FORCE_RESTART_ABORT_REASON) {
    return {
      message: "Agent was force-restarted",
      exitReason: "shutdown",
      retryable: false,
    };
  }
  if (isCommandStuckAbortReason(reason)) {
    return {
      message:
        `Command execution stuck — automatically aborted after ${reason.elapsedMs}ms (${reason.activity})`,
      exitReason: "timeout",
      retryable: true,
    };
  }
  if (reason === COMMAND_STUCK_ABORT_REASON) {
    return {
      message: "Command execution stuck — automatically aborted",
      exitReason: "timeout",
      retryable: true,
    };
  }
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return {
      message: "Execution timed out",
      exitReason: "timeout",
      retryable: true,
    };
  }

  if (err instanceof DOMException && err.name === "TimeoutError") {
    return {
      message: "Execution timed out",
      exitReason: "timeout",
      retryable: true,
    };
  }

  if (err instanceof DOMException && err.name === "AbortError") {
    return {
      message: "Agent was shut down",
      exitReason: "shutdown",
      retryable: false,
    };
  }

  const message = err instanceof Error ? err.message : String(err);
  return {
    message,
    exitReason: "error",
    retryable: !isLikelyDeterministicError(message),
  };
}

function isLikelyDeterministicError(message: string): boolean {
  const patterns = [
    /invalid/i,
    /validation/i,
    /already exists/i,
    /not found/i,
    /does not exist/i,
    /is not a directory/i,
    /permission denied/i,
  ];
  return patterns.some((pattern) => pattern.test(message));
}

// ── Supervisor Loop ────────────────────────────────────────────────────

let supervisorInterval: ReturnType<typeof setInterval> | null = null;

function ensureSupervisorLoop(): void {
  if (supervisorInterval) return;
  supervisorInterval = setInterval(() => {
    const now = Date.now();
    for (const entry of agents.values()) {
      if (entry.status !== "failed") continue;
      if (!entry.autoRestart) continue;
      if (!entry.activeRun) continue;
      if (entry.nextRetryAt === null || now < entry.nextRetryAt) continue;
      if (entry.runPromise) continue;

      entry.nextRetryAt = null;
      entry.status = "idle";
      entry.error = null;
      runAttempt(entry, true);
    }

    stopIdleBackgroundLoops();
  }, SUPERVISOR_POLL_MS);
  supervisorInterval.unref?.();
}

export function _stopSupervisorLoop(): void {
  if (supervisorInterval) {
    clearInterval(supervisorInterval);
    supervisorInterval = null;
  }
}

// ── Stuck Detection ────────────────────────────────────────────────────

let stuckCheckInterval: ReturnType<typeof setInterval> | null = null;

function ensureStuckDetection(): void {
  if (stuckCheckInterval) return;
  stuckCheckInterval = setInterval(() => {
    for (const entry of agents.values()) {
      if (
        entry.status !== "running" ||
        !entry.currentActivity ||
        !entry.activityStartedAt
      ) {
        continue;
      }

      if (Date.now() - entry.activityStartedAt <= COMMAND_TIMEOUT_MS) {
        continue;
      }

      const elapsedMs = Date.now() - entry.activityStartedAt;
      const stuckDurationSec = Math.round(elapsedMs / 1_000);
      recordEvent(
        entry,
        "warning",
        `Command stuck for ${stuckDurationSec}s (${elapsedMs}ms), aborting: ${entry.currentActivity}`,
      );
      entry.abortController?.abort({
        type: COMMAND_STUCK_ABORT_REASON,
        activity: entry.currentActivity,
        elapsedMs,
      } satisfies CommandStuckAbortReason);
    }

    stopIdleBackgroundLoops();
  }, STUCK_CHECK_INTERVAL_MS);
  stuckCheckInterval.unref?.();
}

export function _stopStuckDetection(): void {
  if (stuckCheckInterval) {
    clearInterval(stuckCheckInterval);
    stuckCheckInterval = null;
  }
}

function stopIdleBackgroundLoops(): void {
  if (agents.size > 0) return;
  _stopSupervisorLoop();
  _stopStuckDetection();
}

// ── Waiter System (for agent_wait*) ───────────────────────────────────

interface TeamWaiter {
  teamName: string;
  resolve: (info: AgentInfo) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface SpecificAgentWaiter {
  teamName: string;
  agentName: string;
  resolve: (info: AgentInfo) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface TeamAllWaiter {
  teamName: string;
  resolve: (infos: AgentInfo[]) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const teamWaiters: TeamWaiter[] = [];
const specificAgentWaiters: SpecificAgentWaiter[] = [];
const teamAllWaiters: TeamAllWaiter[] = [];

function isTerminalStatus(status: AgentStatus): boolean {
  return status === "idle" || status === "failed" || status === "shutdown";
}

function resolveTeamWaiters(entry: AgentEntry): void {
  const matchingWaiters = teamWaiters.filter(
    (waiter) => waiter.teamName === entry.teamName,
  );
  for (const waiter of matchingWaiters) {
    const index = teamWaiters.indexOf(waiter);
    if (index >= 0) {
      teamWaiters.splice(index, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(toInfo(entry));
    }
  }
}

function resolveSpecificAgentWaiters(entry: AgentEntry): void {
  const matchingWaiters = specificAgentWaiters.filter(
    (waiter) =>
      waiter.teamName === entry.teamName && waiter.agentName === entry.name,
  );
  for (const waiter of matchingWaiters) {
    const index = specificAgentWaiters.indexOf(waiter);
    if (index >= 0) {
      specificAgentWaiters.splice(index, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(toInfo(entry));
    }
  }
}

function resolveTeamAllWaiters(teamName: string): void {
  const matchingWaiters = teamAllWaiters.filter(
    (waiter) => waiter.teamName === teamName,
  );
  if (matchingWaiters.length === 0) return;

  const teamAgents = getTeamAgents(teamName);
  if (teamAgents.length === 0) return;
  if (!teamAgents.every((entry) => isTerminalStatus(entry.status))) return;

  const infos = teamAgents.map(toInfo);
  for (const waiter of matchingWaiters) {
    const index = teamAllWaiters.indexOf(waiter);
    if (index >= 0) {
      teamAllWaiters.splice(index, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(infos);
    }
  }
}

function notifyWaiters(entry: AgentEntry): void {
  resolveTeamWaiters(entry);
  resolveSpecificAgentWaiters(entry);
  resolveTeamAllWaiters(entry.teamName);
}

export function waitForStateChange(opts: {
  teamName: string;
  timeoutMs?: number;
}): Promise<AgentInfo> {
  const teamAgents = getTeamAgents(opts.teamName);
  if (teamAgents.length === 0) {
    return Promise.reject(
      new Error(`No agents found in team "${opts.teamName}"`),
    );
  }

  return new Promise<AgentInfo>((resolve, reject) => {
    const waiter: TeamWaiter = { teamName: opts.teamName, resolve, reject };
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    waiter.timer = setTimeout(() => {
      const index = teamWaiters.indexOf(waiter);
      if (index >= 0) {
        teamWaiters.splice(index, 1);
        reject(new Error("Timeout waiting for agent state change"));
      }
    }, timeoutMs);
    teamWaiters.push(waiter);
  });
}

export function waitForAgentStateChange(opts: {
  teamName: string;
  agentName: string;
  timeoutMs?: number;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  const entry = agents.get(key);
  if (!entry) {
    return Promise.reject(
      new Error(`Agent "${opts.agentName}" not found in team "${opts.teamName}"`),
    );
  }
  if (isTerminalStatus(entry.status)) {
    return Promise.resolve(toInfo(entry));
  }

  return new Promise<AgentInfo>((resolve, reject) => {
    const waiter: SpecificAgentWaiter = {
      teamName: opts.teamName,
      agentName: opts.agentName,
      resolve,
      reject,
    };
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    waiter.timer = setTimeout(() => {
      const index = specificAgentWaiters.indexOf(waiter);
      if (index >= 0) {
        specificAgentWaiters.splice(index, 1);
        reject(
          new Error(
            `Timeout waiting for agent "${opts.agentName}" state change`,
          ),
        );
      }
    }, timeoutMs);
    specificAgentWaiters.push(waiter);
  });
}

export function waitForAllAgentsTerminal(opts: {
  teamName: string;
  timeoutMs?: number;
}): Promise<AgentInfo[]> {
  const teamAgents = getTeamAgents(opts.teamName);
  if (teamAgents.length === 0) {
    return Promise.reject(
      new Error(`No agents found in team "${opts.teamName}"`),
    );
  }
  if (teamAgents.every((entry) => isTerminalStatus(entry.status))) {
    return Promise.resolve(teamAgents.map(toInfo));
  }

  return new Promise<AgentInfo[]>((resolve, reject) => {
    const waiter: TeamAllWaiter = { teamName: opts.teamName, resolve, reject };
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    waiter.timer = setTimeout(() => {
      const index = teamAllWaiters.indexOf(waiter);
      if (index >= 0) {
        teamAllWaiters.splice(index, 1);
        reject(new Error("Timeout waiting for all agents to reach terminal state"));
      }
    }, timeoutMs);
    teamAllWaiters.push(waiter);
    resolveTeamAllWaiters(opts.teamName);
  });
}

// ── Agent Result Relay ─────────────────────────────────────────────────

export function getAgentResult(
  teamName: string,
  agentName: string,
): string | null {
  const key = agentKey(teamName, agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(
      `Agent "${agentName}" not found in team "${teamName}"`,
    );
  }
  return entry.lastResponse;
}
