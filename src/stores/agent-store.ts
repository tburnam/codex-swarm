import { Codex, type Thread, type SandboxMode, type ThreadItem } from "@openai/codex-sdk";
import type { AgentEvent, AgentInfo, AgentStatus } from "../types.js";

export const DEFAULT_MODEL =
  process.env.CODEX_SWARM_DEFAULT_MODEL || "gpt-5-codex";
const MAX_QUEUE_DEPTH = 20;
const EXEC_TIMEOUT_MS = Number(process.env.CODEX_SWARM_EXEC_TIMEOUT_MS) || 300_000; // 5 min

interface QueuedMessage {
  prompt: string;
  resolve: (info: AgentInfo) => void;
  reject: (err: Error) => void;
  onProgress?: () => void;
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
  messageQueue: QueuedMessage[];
  events: AgentEvent[];
  startedAt: number | null;
  lastDurationMs: number | null;
  currentActivity: string | null;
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

function truncate(text: string | null, maxLen: number): string | null {
  if (!text) return text;
  return text.length > maxLen ? text.slice(0, maxLen) + "..." : text;
}

function recordEvent(entry: AgentEntry, type: AgentEvent["type"], detail?: string): void {
  entry.events.push({
    type,
    timestamp: new Date().toISOString(),
    ...(detail !== undefined ? { detail } : {}),
  });
}

function updateActivity(entry: AgentEntry, item: ThreadItem): void {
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
}

async function executePrompt(entry: AgentEntry, prompt: string, signal?: AbortSignal): Promise<string> {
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
    return finalResponse;
  } catch (err) {
    // If runStreamed itself failed to start, fall back to run()
    // But if we already started streaming (got events), rethrow
    if (entry.currentActivity !== null) {
      // We were mid-stream, this is a real error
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
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
  initialPrompt?: string;
  waitForResponse?: boolean;
  onProgress?: () => void;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  if (agents.has(key)) {
    throw new Error(
      `Agent "${opts.agentName}" already exists in team "${opts.teamName}"`,
    );
  }

  // Validate cwd if provided
  const resolvedCwd = opts.cwd ?? process.cwd();
  if (opts.cwd) {
    const { stat } = await import("node:fs/promises");
    try {
      const s = await stat(opts.cwd);
      if (!s.isDirectory()) {
        throw new Error(`cwd "${opts.cwd}" is not a directory`);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`cwd "${opts.cwd}" does not exist`);
      }
      throw err;
    }
  }

  const codex = getCodex();
  const model = opts.model ?? DEFAULT_MODEL;
  const thread = codex.startThread({
    model,
    workingDirectory: resolvedCwd,
    skipGitRepoCheck: true,
    sandboxMode: opts.sandbox ?? "workspace-write",
    approvalPolicy: "never",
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
    messageQueue: [],
    events: [],
    startedAt: null,
    lastDurationMs: null,
    currentActivity: null,
  };

  agents.set(key, entry);
  recordEvent(entry, "spawned");

  // Build combined prompt from base instructions + optional initial prompt
  const combinedPrompt = opts.initialPrompt
    ? `${opts.baseInstructions}\n\n---\n\n${opts.initialPrompt}`
    : opts.baseInstructions;

  if (opts.waitForResponse) {
    return await runAndWait(entry, combinedPrompt, opts.onProgress);
  } else {
    runInBackground(entry, combinedPrompt);
    return toInfo(entry);
  }
}

export async function messageAgent(opts: {
  teamName: string;
  agentName: string;
  prompt: string;
  waitForResponse?: boolean;
  onProgress?: () => void;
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

  // Queue message if agent is currently running
  if (entry.status === "running") {
    if (entry.messageQueue.length >= MAX_QUEUE_DEPTH) {
      throw new Error(
        `Agent "${opts.agentName}" message queue is full (max ${MAX_QUEUE_DEPTH}). Wait for the agent to process pending messages.`,
      );
    }
    if (opts.waitForResponse) {
      return new Promise<AgentInfo>((resolve, reject) => {
        entry.messageQueue.push({ prompt: opts.prompt, resolve, reject, onProgress: opts.onProgress });
      });
    } else {
      entry.messageQueue.push({
        prompt: opts.prompt,
        resolve: () => {},
        reject: () => {},
      });
      return toInfo(entry);
    }
  }

  // Reset failed agents to idle before running
  if (entry.status === "failed") {
    entry.status = "idle";
    entry.error = null;
  }

  if (opts.waitForResponse) {
    return await runAndWait(entry, opts.prompt, opts.onProgress);
  } else {
    runInBackground(entry, opts.prompt);
    return toInfo(entry);
  }
}

export async function broadcastMessage(opts: {
  teamName: string;
  prompt: string;
  waitForResponse?: boolean;
  onProgress?: () => void;
}): Promise<AgentInfo[]> {
  const teamAgents = getTeamAgents(opts.teamName);
  if (teamAgents.length === 0) {
    throw new Error(`No agents found in team "${opts.teamName}"`);
  }

  const results: AgentInfo[] = [];
  if (opts.waitForResponse) {
    const promises: Promise<AgentInfo>[] = [];
    for (const entry of teamAgents) {
      if (entry.status === "shutdown") {
        results.push(toInfo(entry));
        continue;
      }
      if (entry.status === "running") {
        // Queue to running agents with deferred promise
        promises.push(
          new Promise<AgentInfo>((resolve, reject) => {
            entry.messageQueue.push({ prompt: opts.prompt, resolve, reject, onProgress: opts.onProgress });
          }),
        );
        continue;
      }
      promises.push(runAndWait(entry, opts.prompt, opts.onProgress));
    }
    const settled = await Promise.all(promises);
    results.push(...settled);
  } else {
    for (const entry of teamAgents) {
      if (entry.status === "shutdown") continue;
      if (entry.status === "running") {
        // Queue fire-and-forget to running agents
        entry.messageQueue.push({
          prompt: opts.prompt,
          resolve: () => {},
          reject: () => {},
        });
        results.push(toInfo(entry));
        continue;
      }
      runInBackground(entry, opts.prompt);
      results.push(toInfo(entry));
    }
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
    throw new Error(
      `Agent "${agentName}" not found in team "${teamName}"`,
    );
  }
  entry.abortController?.abort();
  entry.abortController = null;
  rejectQueue(entry, "Agent was shut down");
  entry.status = "shutdown";
  entry.runPromise = null;
  recordEvent(entry, "shutdown");
  agents.delete(key);
  return toInfo(entry);
}

export function shutdownTeamAgents(teamName: string): AgentInfo[] {
  const teamAgents = getTeamAgents(teamName);
  const results: AgentInfo[] = [];
  for (const entry of teamAgents) {
    entry.abortController?.abort();
    entry.abortController = null;
    rejectQueue(entry, "Agent was shut down");
    entry.status = "shutdown";
    entry.runPromise = null;
    recordEvent(entry, "shutdown");
    agents.delete(agentKey(teamName, entry.name));
    results.push(toInfo(entry));
  }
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
    throw new Error(`Agent "${opts.agentName}" not found in team "${opts.teamName}"`);
  }
  if (entry.status !== "failed") {
    throw new Error(
      `Agent "${opts.agentName}" is not in a failed state (current: ${entry.status}). Only failed agents can be restarted.`,
    );
  }

  entry.status = "idle";
  entry.error = null;
  recordEvent(entry, "restarted");

  if (opts.retryLastPrompt && entry.lastPrompt) {
    runInBackground(entry, entry.lastPrompt);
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

function drainQueue(entry: AgentEntry): void {
  if (entry.messageQueue.length === 0 || entry.status !== "idle") return;
  const next = entry.messageQueue.shift()!;
  entry.lastPrompt = next.prompt;
  entry.status = "running";
  entry.error = null;
  entry.startedAt = Date.now();
  entry.currentActivity = null;
  recordEvent(entry, "running");

  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_TIMEOUT_MS)]);
  entry.abortController = controller;

  // Heartbeat: send progress notifications to prevent client timeout
  const heartbeat = next.onProgress
    ? setInterval(() => next.onProgress!(), 10_000)
    : null;

  entry.runPromise = (async () => {
    try {
      const response = await executePrompt(entry, next.prompt, signal);
      entry.lastResponse = response;
      entry.status = "idle";
      entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
      entry.currentActivity = null;
      entry.runPromise = null;
      recordEvent(entry, "idle", truncate(response, 200) ?? undefined);
      next.resolve(toInfo(entry));
      drainQueue(entry);
    } catch (err: unknown) {
      entry.status = "failed";
      entry.error = abortErrorMessage(err, controller);
      entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
      entry.currentActivity = null;
      entry.runPromise = null;
      recordEvent(entry, "failed", entry.error);
      next.reject(err instanceof Error ? err : new Error(String(err)));
      rejectQueue(entry, entry.error!);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      entry.abortController = null;
    }
  })();
}

function abortErrorMessage(err: unknown, controller: AbortController): string {
  if (err instanceof DOMException && err.name === "AbortError") {
    return controller.signal.aborted ? "Agent was shut down" : "Execution timed out";
  }
  if (err instanceof DOMException && err.name === "TimeoutError") {
    return "Execution timed out";
  }
  return err instanceof Error ? err.message : String(err);
}

function rejectQueue(entry: AgentEntry, errorMsg: string): void {
  while (entry.messageQueue.length > 0) {
    const msg = entry.messageQueue.shift()!;
    msg.reject(
      new Error(
        `Agent "${entry.name}" failed: ${errorMsg}. Queued message was not executed.`,
      ),
    );
  }
}

async function runAndWait(
  entry: AgentEntry,
  prompt: string,
  onProgress?: () => void,
): Promise<AgentInfo> {
  entry.lastPrompt = prompt;
  entry.status = "running";
  entry.error = null;
  entry.startedAt = Date.now();
  entry.currentActivity = null;
  recordEvent(entry, "running");

  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_TIMEOUT_MS)]);
  entry.abortController = controller;

  // Heartbeat: send progress notifications to prevent client timeout
  const heartbeat = onProgress
    ? setInterval(() => onProgress(), 10_000)
    : null;

  try {
    const response = await executePrompt(entry, prompt, signal);
    entry.lastResponse = response;
    entry.status = "idle";
    entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
    entry.currentActivity = null;
    recordEvent(entry, "idle", truncate(response, 200) ?? undefined);
    drainQueue(entry);
  } catch (err: unknown) {
    entry.status = "failed";
    entry.error = abortErrorMessage(err, controller);
    entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
    entry.currentActivity = null;
    recordEvent(entry, "failed", entry.error);
    rejectQueue(entry, entry.error);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    entry.abortController = null;
  }
  return toInfo(entry);
}

function runInBackground(entry: AgentEntry, prompt: string): void {
  entry.lastPrompt = prompt;
  entry.status = "running";
  entry.error = null;
  entry.startedAt = Date.now();
  entry.currentActivity = null;
  recordEvent(entry, "running");

  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(EXEC_TIMEOUT_MS)]);
  entry.abortController = controller;

  entry.runPromise = (async () => {
    try {
      const response = await executePrompt(entry, prompt, signal);
      entry.lastResponse = response;
      entry.status = "idle";
      entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
      entry.currentActivity = null;
      entry.runPromise = null;
      recordEvent(entry, "idle", truncate(response, 200) ?? undefined);
      drainQueue(entry);
    } catch (err: unknown) {
      entry.status = "failed";
      entry.error = abortErrorMessage(err, controller);
      entry.lastDurationMs = entry.startedAt ? Date.now() - entry.startedAt : null;
      entry.currentActivity = null;
      entry.runPromise = null;
      recordEvent(entry, "failed", entry.error);
      rejectQueue(entry, entry.error!);
    } finally {
      entry.abortController = null;
    }
  })();
}
