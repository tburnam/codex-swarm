import { Codex, type Thread, type RunResult, type SandboxMode } from "@openai/codex-sdk";
import type { AgentInfo, AgentStatus } from "../types.js";

interface AgentEntry {
  name: string;
  teamName: string;
  role: string;
  model: string;
  thread: Thread;
  status: AgentStatus;
  lastResponse: string | null;
  error: string | null;
  runPromise: Promise<RunResult> | null;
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

function toInfo(entry: AgentEntry): AgentInfo {
  return {
    name: entry.name,
    teamName: entry.teamName,
    role: entry.role,
    model: entry.model,
    status: entry.status,
    lastResponse: entry.lastResponse,
    error: entry.error,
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
  initialPrompt?: string;
  waitForResponse?: boolean;
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  if (agents.has(key)) {
    throw new Error(
      `Agent "${opts.agentName}" already exists in team "${opts.teamName}"`,
    );
  }

  const codex = getCodex();
  const model = opts.model ?? "codex-mini-latest";
  const thread = codex.startThread({
    model,
    workingDirectory: opts.cwd ?? process.cwd(),
    skipGitRepoCheck: true,
    sandboxMode: opts.sandbox ?? "workspace-write",
    approvalPolicy: "never",
  });

  const entry: AgentEntry = {
    name: opts.agentName,
    teamName: opts.teamName,
    role: opts.role,
    model,
    thread,
    status: "idle",
    lastResponse: null,
    error: null,
    runPromise: null,
  };

  agents.set(key, entry);

  // Build combined prompt from base instructions + optional initial prompt
  const combinedPrompt = opts.initialPrompt
    ? `${opts.baseInstructions}\n\n---\n\n${opts.initialPrompt}`
    : opts.baseInstructions;

  if (opts.waitForResponse) {
    return await runAndWait(entry, combinedPrompt);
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
}): Promise<AgentInfo> {
  const key = agentKey(opts.teamName, opts.agentName);
  const entry = agents.get(key);
  if (!entry) {
    throw new Error(
      `Agent "${opts.agentName}" not found in team "${opts.teamName}"`,
    );
  }
  if (entry.status === "running") {
    throw new Error(
      `Agent "${opts.agentName}" is currently running. Wait for it to finish before sending another message.`,
    );
  }
  if (entry.status === "shutdown") {
    throw new Error(`Agent "${opts.agentName}" has been shut down.`);
  }

  if (opts.waitForResponse) {
    return await runAndWait(entry, opts.prompt);
  } else {
    runInBackground(entry, opts.prompt);
    return toInfo(entry);
  }
}

export async function broadcastMessage(opts: {
  teamName: string;
  prompt: string;
  waitForResponse?: boolean;
}): Promise<AgentInfo[]> {
  const teamAgents = getTeamAgents(opts.teamName);
  if (teamAgents.length === 0) {
    throw new Error(`No agents found in team "${opts.teamName}"`);
  }

  const results: AgentInfo[] = [];
  for (const entry of teamAgents) {
    if (entry.status === "shutdown") continue;
    if (entry.status === "running") {
      results.push(toInfo(entry));
      continue;
    }
    if (opts.waitForResponse) {
      results.push(await runAndWait(entry, opts.prompt));
    } else {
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
  entry.status = "shutdown";
  entry.runPromise = null;
  agents.delete(key);
  return toInfo(entry);
}

export function shutdownTeamAgents(teamName: string): AgentInfo[] {
  const teamAgents = getTeamAgents(teamName);
  const results: AgentInfo[] = [];
  for (const entry of teamAgents) {
    entry.status = "shutdown";
    entry.runPromise = null;
    agents.delete(agentKey(teamName, entry.name));
    results.push(toInfo(entry));
  }
  return results;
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

async function runAndWait(
  entry: AgentEntry,
  prompt: string,
): Promise<AgentInfo> {
  entry.status = "running";
  entry.error = null;
  try {
    const turn = await entry.thread.run(prompt);
    entry.lastResponse = turn.finalResponse;
    entry.status = "idle";
  } catch (err: unknown) {
    entry.status = "failed";
    entry.error = err instanceof Error ? err.message : String(err);
  }
  return toInfo(entry);
}

function runInBackground(entry: AgentEntry, prompt: string): void {
  entry.status = "running";
  entry.error = null;
  entry.runPromise = entry.thread
    .run(prompt)
    .then((turn) => {
      entry.lastResponse = turn.finalResponse;
      entry.status = "idle";
      entry.runPromise = null;
      return turn;
    })
    .catch((err: unknown) => {
      entry.status = "failed";
      entry.error = err instanceof Error ? err.message : String(err);
      entry.runPromise = null;
      throw err;
    });
}
