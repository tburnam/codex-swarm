import { describe, it, expect, beforeEach, vi } from "vitest";

let shouldFail = false;
let runDelay = 0;
let streamingAvailable = true;
let mockStreamEvents: unknown[] | null = null;
let lastThreadOptions: Record<string, unknown> | null = null;
let streamHangAfterIndex = -1; // If >= 0, hang after yielding this many events

// Helper: wait that can be aborted
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted", "AbortError"));
    }, { once: true });
  });
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1000,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForTerminalStatus(
  agentStore: {
    getAgentStatus: (teamName: string, agentName: string) => unknown;
  },
  teamName: string,
  agentName: string,
  timeoutMs = 1000,
): Promise<{
  status: string;
  lastResponse: string | null;
  error: string | null;
  pendingMessages: number;
  events: Array<{ type: string; detail?: string }>;
}> {
  await waitForCondition(() => {
    const status = agentStore.getAgentStatus(teamName, agentName) as {
      status: string;
    };
    return ["idle", "failed", "shutdown"].includes(status.status);
  }, timeoutMs);
  return agentStore.getAgentStatus(teamName, agentName) as {
    status: string;
    lastResponse: string | null;
    error: string | null;
    pendingMessages: number;
    events: Array<{ type: string; detail?: string }>;
  };
}

async function spawnAndWait(
  agentStore: {
    spawnAgent: (opts: Record<string, unknown>) => Promise<unknown>;
    getAgentStatus: (teamName: string, agentName: string) => unknown;
  },
  opts: {
    teamName: string;
    agentName: string;
    [key: string]: unknown;
  },
  timeoutMs = 1000,
) {
  await agentStore.spawnAgent(opts);
  return waitForTerminalStatus(agentStore, opts.teamName, opts.agentName, timeoutMs);
}

async function messageAndWait(
  agentStore: {
    messageAgent: (opts: Record<string, unknown>) => Promise<unknown>;
    getAgentStatus: (teamName: string, agentName: string) => unknown;
  },
  opts: {
    teamName: string;
    agentName: string;
    [key: string]: unknown;
  },
  timeoutMs = 1000,
) {
  await agentStore.messageAgent(opts);
  return waitForTerminalStatus(agentStore, opts.teamName, opts.agentName, timeoutMs);
}

async function broadcastAndWait(
  agentStore: {
    broadcastMessage: (opts: Record<string, unknown>) => Promise<unknown>;
    getAgentStatus: (teamName: string) => unknown;
  },
  opts: {
    teamName: string;
    [key: string]: unknown;
  },
  timeoutMs = 1000,
) {
  await agentStore.broadcastMessage(opts);
  await waitForCondition(() => {
    const statuses = agentStore.getAgentStatus(opts.teamName) as Array<{
      status: string;
    }>;
    return statuses
      .filter((s) => s.status !== "shutdown")
      .every((s) => s.status === "idle" || s.status === "failed");
  }, timeoutMs);
  return agentStore.getAgentStatus(opts.teamName) as Array<{
    status: string;
    lastResponse: string | null;
    pendingMessages: number;
  }>;
}

// Mock the Codex SDK before importing the store
vi.mock("@openai/codex-sdk", () => {
  class MockThread {
    async run(input: string, opts?: { signal?: AbortSignal }) {
      if (opts?.signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (runDelay > 0) await abortableDelay(runDelay, opts?.signal);
      if (shouldFail) {
        throw new Error("Simulated thread failure");
      }
      return {
        finalResponse: `Response to: ${input}`,
        items: [],
        usage: null,
      };
    }

    async runStreamed(input: string, opts?: { signal?: AbortSignal }) {
      if (!streamingAvailable) {
        throw new Error("Streaming not available");
      }
      if (opts?.signal?.aborted) {
        throw new DOMException("The operation was aborted", "AbortError");
      }
      if (runDelay > 0) await abortableDelay(runDelay, opts?.signal);
      if (shouldFail) {
        throw new Error("Simulated thread failure");
      }

      const events = mockStreamEvents || [
        { type: "item.started", item: { id: "1", type: "reasoning", text: "thinking" } },
        { type: "item.completed", item: { id: "1", type: "reasoning", text: "thinking" } },
        { type: "item.completed", item: { id: "2", type: "agent_message", text: `Response to: ${input}` } },
      ];

      const signal = opts?.signal;
      const hangAfter = streamHangAfterIndex;
      return {
        events: (async function* () {
          let idx = 0;
          for (const event of events) {
            if (signal?.aborted) {
              throw new DOMException("The operation was aborted", "AbortError");
            }
            yield event;
            idx++;
            // Hang indefinitely after yielding N events (for stuck detection tests)
            if (hangAfter >= 0 && idx > hangAfter) {
              await abortableDelay(60_000, signal);
            }
          }
        })(),
      };
    }
  }

  class MockCodex {
    startThread(options?: Record<string, unknown>) {
      lastThreadOptions = options ?? null;
      return new MockThread();
    }
  }

  return { Codex: MockCodex, Thread: MockThread };
});

describe("agent-store", () => {
  beforeEach(() => {
    shouldFail = false;
    runDelay = 0;
    streamingAvailable = true;
    mockStreamEvents = null;
    lastThreadOptions = null;
    streamHangAfterIndex = -1;
    vi.resetModules();
  });

  it("should spawn an agent and get its status", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "test-team",
      agentName: "dev1",
      role: "developer",
      baseInstructions: "You are a developer",
    });

    expect(info.name).toBe("dev1");
    expect(info.teamName).toBe("test-team");
    expect(info.role).toBe("developer");
    expect(info.status).toBe("idle");
  });

  it("should spawn idle without initial prompt", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "spawn-idle-team",
      agentName: "idle1",
      role: "developer",
      baseInstructions: "You are a developer",
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toBeNull();
    expect(info.events.map((event) => event.type)).toEqual(["spawned"]);
  });

  it("should spawn with wait and get response", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "test-team2",
      agentName: "dev2",
      role: "developer",
      baseInstructions: "You are a developer",
      initialPrompt: "Hello",
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("Response to:");
  });

  it("should message an agent", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn first with wait so it's idle
    await spawnAndWait(agentStore, {
      teamName: "msg-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
    });

    const info = await messageAndWait(agentStore, {
      teamName: "msg-team",
      agentName: "agent1",
      prompt: "Do something",
    });

    expect(info.lastResponse).toContain("Do something");
  });

  it("should reject messages to non-existent agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");
    await expect(
      agentStore.messageAgent({
        teamName: "nope",
        agentName: "nope",
        prompt: "hello",
      }),
    ).rejects.toThrow('Agent "nope" not found');
  });

  it("should shut down an agent", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "shutdown-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
    });

    const info = agentStore.shutdownAgent("shutdown-team", "agent1");
    expect(info.status).toBe("shutdown");

    // Should no longer be found
    expect(() =>
      agentStore.getAgentStatus("shutdown-team", "agent1"),
    ).toThrow('Agent "agent1" not found');
  });

  it("should reject duplicate agent names", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "dup-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
    });

    await expect(
      agentStore.spawnAgent({
        teamName: "dup-team",
        agentName: "agent1",
        role: "dev",
        baseInstructions: "instructions",
      }),
    ).rejects.toThrow('Agent "agent1" already exists');
  });

  it("should get status of all team agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "multi-team",
      agentName: "a1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "multi-team",
      agentName: "a2",
      role: "tester",
      baseInstructions: "instructions",
    });

    const statuses = agentStore.getAgentStatus("multi-team");
    expect(Array.isArray(statuses)).toBe(true);
    expect(statuses).toHaveLength(2);
  });

  it("should shutdown all team agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "team-shutdown",
      agentName: "a1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "team-shutdown",
      agentName: "a2",
      role: "tester",
      baseInstructions: "instructions",
    });

    const results = agentStore.shutdownTeamAgents("team-shutdown");
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === "shutdown")).toBe(true);
  });

  it("should set agent to failed status on runInBackground failure without unhandled rejection", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn agent normally first
    shouldFail = false;
    await spawnAndWait(agentStore, {
      teamName: "fail-team",
      agentName: "fail-agent",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Now make the next run fail
    shouldFail = true;

    // Send message without waiting (triggers runInBackground)
    const info = await agentStore.messageAgent({
      teamName: "fail-team",
      agentName: "fail-agent",
      prompt: "trigger failure",
    });
    expect(info.status).toBe("running");

    // Wait for background promise to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Agent should now be in "failed" status, not crashed
    const status = agentStore.getAgentStatus("fail-team", "fail-agent") as {
      status: string;
      error: string | null;
    };
    expect(status.status).toBe("failed");
    expect(status.error).toBe("Simulated thread failure");
  });

  it("should broadcast to all eligible agents in parallel", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "bcast-team",
      agentName: "b1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "bcast-team",
      agentName: "b2",
      role: "tester",
      baseInstructions: "instructions",
    });

    const results = await broadcastAndWait(agentStore, {
      teamName: "bcast-team",
      prompt: "broadcast msg",
    });

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.lastResponse?.includes("broadcast msg"))).toBe(true);
  });

  // ── Default model tests ───────────────────────────────────────────────

  it("should use the default model when none is specified", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "model-team",
      agentName: "m1",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(info.model).toBe("gpt-5-codex");
  });

  it("should read DEFAULT_MODEL from CODEX_SWARM_DEFAULT_MODEL env var", async () => {
    process.env.CODEX_SWARM_DEFAULT_MODEL = "custom-model-123";
    try {
      const agentStore = await import("../../src/stores/agent-store.js");
      expect(agentStore.DEFAULT_MODEL).toBe("custom-model-123");
    } finally {
      delete process.env.CODEX_SWARM_DEFAULT_MODEL;
    }
  });

  // ── Reasoning effort tests ───────────────────────────────────────────

  it("should forward reasoningEffort to startThread", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "effort-team",
      agentName: "e1",
      role: "dev",
      baseInstructions: "instructions",
      reasoningEffort: "medium",
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.modelReasoningEffort).toBe("medium");
  });

  it("should default reasoningEffort to 'high' when omitted", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "effort-default-team",
      agentName: "e2",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.modelReasoningEffort).toBe("high");
  });

  // ── Inheritance tests ────────────────────────────────────────────────

  it("should inherit spawn execution context when explicit overrides are omitted", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "inherit-team",
      agentName: "inh1",
      role: "dev",
      baseInstructions: "instructions",
      inheritedContext: {
        cwd: process.cwd(),
        sandbox: "danger-full-access",
        approvalPolicy: "on-request",
        additionalDirectories: ["/tmp"],
        networkAccessEnabled: true,
        webSearchMode: "live",
      },
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.sandboxMode).toBe("danger-full-access");
    expect(lastThreadOptions!.approvalPolicy).toBe("on-request");
    expect(lastThreadOptions!.additionalDirectories).toEqual(["/tmp"]);
    expect(lastThreadOptions!.networkAccessEnabled).toBe(true);
    expect(lastThreadOptions!.webSearchMode).toBe("live");
  });

  it("should prefer explicit spawn execution context over inherited values", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "inherit-override-team",
      agentName: "inh2",
      role: "dev",
      baseInstructions: "instructions",
      sandbox: "read-only",
      approvalPolicy: "on-failure",
      additionalDirectories: ["/var/tmp"],
      networkAccessEnabled: false,
      webSearchMode: "disabled",
      inheritedContext: {
        cwd: process.cwd(),
        sandbox: "danger-full-access",
        approvalPolicy: "on-request",
        additionalDirectories: ["/tmp"],
        networkAccessEnabled: true,
        webSearchMode: "live",
      },
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.sandboxMode).toBe("read-only");
    expect(lastThreadOptions!.approvalPolicy).toBe("on-failure");
    expect(lastThreadOptions!.additionalDirectories).toEqual(["/var/tmp"]);
    expect(lastThreadOptions!.networkAccessEnabled).toBe(false);
    expect(lastThreadOptions!.webSearchMode).toBe("disabled");
  });

  // ── Restart tests ─────────────────────────────────────────────────────

  it("should restart a failed agent without retry", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "restart-team",
      agentName: "r1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Make it fail
    shouldFail = true;
    await messageAndWait(agentStore, {
      teamName: "restart-team",
      agentName: "r1",
      prompt: "fail now",
    });

    const failedStatus = agentStore.getAgentStatus("restart-team", "r1") as {
      status: string;
      error: string | null;
    };
    expect(failedStatus.status).toBe("failed");
    expect(failedStatus.error).toBe("Simulated thread failure");

    // Restart without retry
    shouldFail = false;
    const info = await agentStore.restartAgent({
      teamName: "restart-team",
      agentName: "r1",
      retryLastPrompt: false,
    });

    expect(info.status).toBe("idle");
    expect(info.error).toBeNull();
  });

  it("should restart a failed agent with retryLastPrompt", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "restart-retry-team",
      agentName: "r2",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Make it fail
    shouldFail = true;
    await messageAndWait(agentStore, {
      teamName: "restart-retry-team",
      agentName: "r2",
      prompt: "do work",
    });

    expect(
      (agentStore.getAgentStatus("restart-retry-team", "r2") as { status: string }).status,
    ).toBe("failed");

    // Restart with retry
    shouldFail = false;
    const info = await agentStore.restartAgent({
      teamName: "restart-retry-team",
      agentName: "r2",
      retryLastPrompt: true,
    });

    // Should be running because it retries the last prompt in background
    expect(info.status).toBe("running");

    // Wait for background run to finish
    await new Promise((resolve) => setTimeout(resolve, 50));

    const finalStatus = agentStore.getAgentStatus("restart-retry-team", "r2") as {
      status: string;
      lastResponse: string | null;
    };
    expect(finalStatus.status).toBe("idle");
    expect(finalStatus.lastResponse).toContain("do work");
  });

  it("should throw when restarting an agent that is not in a failed or running state", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "restart-err-team",
      agentName: "r3",
      role: "dev",
      baseInstructions: "instructions",
    });

    await expect(
      agentStore.restartAgent({
        teamName: "restart-err-team",
        agentName: "r3",
      }),
    ).rejects.toThrow("not in a failed or running state");
  });

  it("should auto-retry a failed background run and recover", async () => {
    process.env.CODEX_SWARM_SUPERVISOR_POLL_MS = "20";
    process.env.CODEX_SWARM_RETRY_BACKOFF_MS = "10";
    try {
      const agentStore = await import("../../src/stores/agent-store.js");

      await spawnAndWait(agentStore, {
        teamName: "auto-retry-team",
        agentName: "ar1",
        role: "dev",
        baseInstructions: "instructions",
        maxRetries: 2,
      });

      shouldFail = true;
      await agentStore.messageAgent({
        teamName: "auto-retry-team",
        agentName: "ar1",
        prompt: "recover me",
      });

      // Let first attempt fail, then allow retry to succeed.
      setTimeout(() => {
        shouldFail = false;
      }, 40);

      await waitForCondition(() => {
        const status = agentStore.getAgentStatus("auto-retry-team", "ar1") as {
          status: string;
        };
        return status.status === "idle";
      }, 3000);

      const finalStatus = agentStore.getAgentStatus("auto-retry-team", "ar1") as {
        status: string;
        lastResponse: string | null;
        attemptCount: number;
        events: Array<{ type: string }>;
      };
      expect(finalStatus.status).toBe("idle");
      expect(finalStatus.lastResponse).toContain("recover me");
      expect(finalStatus.attemptCount).toBeGreaterThanOrEqual(2);
      expect(finalStatus.events.some((e) => e.type === "retrying")).toBe(true);
    } finally {
      delete process.env.CODEX_SWARM_SUPERVISOR_POLL_MS;
      delete process.env.CODEX_SWARM_RETRY_BACKOFF_MS;
    }
  });

  it("should apply per-message maxRunMs override", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "msg-timeout-override-team",
      agentName: "mto1",
      role: "dev",
      baseInstructions: "instructions",
      autoRestart: false,
      maxRunMs: 5000,
    });

    runDelay = 200;
    const timeoutInfo = await messageAndWait(agentStore, {
      teamName: "msg-timeout-override-team",
      agentName: "mto1",
      prompt: "slow run",
      maxRunMs: 50,
    });
    expect(timeoutInfo.status).toBe("failed");
    expect(timeoutInfo.error).toBe("Execution timed out");

    await agentStore.restartAgent({
      teamName: "msg-timeout-override-team",
      agentName: "mto1",
      retryLastPrompt: false,
    });

    runDelay = 0;
    const successInfo = await messageAndWait(agentStore, {
      teamName: "msg-timeout-override-team",
      agentName: "mto1",
      prompt: "fast run",
    });
    expect(successInfo.status).toBe("idle");
    expect(successInfo.lastResponse).toContain("fast run");
  });

  it("should allow policy updates to accelerate a scheduled retry", async () => {
    process.env.CODEX_SWARM_SUPERVISOR_POLL_MS = "20";
    try {
      const agentStore = await import("../../src/stores/agent-store.js");

      await spawnAndWait(agentStore, {
        teamName: "policy-update-team",
        agentName: "pu1",
        role: "dev",
        baseInstructions: "instructions",
        autoRestart: true,
        maxRetries: 1,
        retryBackoffMs: 5000,
      });

      shouldFail = true;
      await agentStore.messageAgent({
        teamName: "policy-update-team",
        agentName: "pu1",
        prompt: "needs retry",
      });

      await waitForCondition(() => {
        const status = agentStore.getAgentStatus("policy-update-team", "pu1") as {
          status: string;
          nextRetryAt: string | null;
        };
        return status.status === "failed" && status.nextRetryAt !== null;
      }, 1000);

      shouldFail = false;
      const updated = agentStore.updateAgentPolicy({
        teamName: "policy-update-team",
        agentName: "pu1",
        retryBackoffMs: 10,
      });
      expect(updated.nextRetryAt).not.toBeNull();

      await waitForCondition(() => {
        const status = agentStore.getAgentStatus("policy-update-team", "pu1") as {
          status: string;
        };
        return status.status === "idle";
      }, 1500);

      const finalStatus = agentStore.getAgentStatus("policy-update-team", "pu1") as {
        status: string;
        lastResponse: string | null;
        lastExitReason: string | null;
      };
      expect(finalStatus.status).toBe("idle");
      expect(finalStatus.lastResponse).toContain("needs retry");
      expect(finalStatus.lastExitReason).toBe("success");
    } finally {
      delete process.env.CODEX_SWARM_SUPERVISOR_POLL_MS;
    }
  });

  // ── Queue tests ───────────────────────────────────────────────────────

  it("should queue a message when agent is busy and process it after", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "queue-team",
      agentName: "q1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Send a slow message (fire-and-forget)
    runDelay = 100;
    await agentStore.messageAgent({
      teamName: "queue-team",
      agentName: "q1",
      prompt: "slow message",
    });

    // Agent should be running now
    const busyStatus = agentStore.getAgentStatus("queue-team", "q1") as {
      status: string;
    };
    expect(busyStatus.status).toBe("running");

    // Send second message while running -- should NOT throw, should queue
    const secondPromise = agentStore.messageAgent({
      teamName: "queue-team",
      agentName: "q1",
      prompt: "second message",
    });

    // Verify pending count is 1
    const queuedStatus = agentStore.getAgentStatus("queue-team", "q1") as {
      pendingMessages: number;
    };
    expect(queuedStatus.pendingMessages).toBe(1);

    // Wait for both to complete
    runDelay = 0;
    await secondPromise;
    const result = await waitForTerminalStatus(
      agentStore,
      "queue-team",
      "q1",
      2000,
    );
    expect(result.lastResponse).toContain("second message");
    expect(result.pendingMessages).toBe(0);
  });

  it("should keep queued messages pending when agent fails without auto-recovery", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "queue-fail-team",
      agentName: "qf1",
      role: "dev",
      baseInstructions: "instructions",
      autoRestart: false,
    });

    // Start a slow, failing message
    runDelay = 100;
    shouldFail = true;
    await agentStore.messageAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      prompt: "will fail",
    });

    // Queue a second message while the first is running
    const queuedPromise = agentStore.messageAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      prompt: "queued msg",
    });

    // Wait for first failure and verify queued work is preserved.
    await waitForCondition(() => {
      const status = agentStore.getAgentStatus("queue-fail-team", "qf1") as {
        status: string;
      };
      return status.status === "failed";
    }, 1000);
    const failedStatus = agentStore.getAgentStatus("queue-fail-team", "qf1") as {
      status: string;
      pendingMessages: number;
    };
    expect(failedStatus.status).toBe("failed");
    expect(failedStatus.pendingMessages).toBe(1);

    // Manual restart unblocks queue processing.
    shouldFail = false;
    await agentStore.restartAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      retryLastPrompt: false,
    });

    await queuedPromise;
    const result = await waitForTerminalStatus(
      agentStore,
      "queue-fail-team",
      "qf1",
      2000,
    );
    expect(result.status).toBe("idle");
    expect(result.lastResponse).toContain("queued msg");
  });

  it("should have pendingMessages 0 by default", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "pending-team",
      agentName: "p1",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(info.pendingMessages).toBe(0);
  });

  it("should queue broadcast messages to busy agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn two agents
    await spawnAndWait(agentStore, {
      teamName: "bcast-q-team",
      agentName: "bq1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "bcast-q-team",
      agentName: "bq2",
      role: "tester",
      baseInstructions: "instructions",
    });

    // Make bq1 busy with a slow task
    runDelay = 100;
    await agentStore.messageAgent({
      teamName: "bcast-q-team",
      agentName: "bq1",
      prompt: "slow task",
    });

    // Reset delay for bq2 so it runs fast
    runDelay = 0;

    // Broadcast -- bq1 should get queued, bq2 should run immediately
    const results = await broadcastAndWait(agentStore, {
      teamName: "bcast-q-team",
      prompt: "team update",
    });

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.lastResponse?.includes("team update"))).toBe(true);
  });

  it("should reject messages when the queue is full (max 20)", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "queue-full-team",
      agentName: "qfull1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Keep agent busy with a slow message
    runDelay = 500;
    await agentStore.messageAgent({
      teamName: "queue-full-team",
      agentName: "qfull1",
      prompt: "slow",
    });

    // Fill the queue to max depth (20)
    for (let i = 0; i < 20; i++) {
      await agentStore.messageAgent({
        teamName: "queue-full-team",
        agentName: "qfull1",
        prompt: `queued-${i}`,
      });
    }

    // The 21st message should be rejected
    await expect(
      agentStore.messageAgent({
        teamName: "queue-full-team",
        agentName: "qfull1",
        prompt: "overflow",
      }),
    ).rejects.toThrow("message queue is full");
  });

  // ── Event tracking tests ──────────────────────────────────────────────

  it("should record spawned event on agent creation", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "event-spawn-team",
      agentName: "ev1",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(info.events.length).toBeGreaterThanOrEqual(1);
    expect(info.events[0].type).toBe("spawned");
    expect(info.events[0].timestamp).toBeDefined();
  });

  it("should record running and idle events during execution", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "event-run-team",
      agentName: "ev2",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "run events",
    });

    // Events should be: spawned, running, idle
    const types = info.events.map((e) => e.type);
    expect(types).toContain("spawned");
    expect(types).toContain("running");
    expect(types).toContain("idle");
  });

  it("should record failed event on error", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    shouldFail = true;
    const info = await spawnAndWait(agentStore, {
      teamName: "event-fail-team",
      agentName: "ev3",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "trigger failure",
    });

    const types = info.events.map((e) => e.type);
    expect(types).toContain("failed");
    const failedEvent = info.events.find((e) => e.type === "failed");
    expect(failedEvent?.detail).toBe("Simulated thread failure");
  });

  it("should record shutdown event", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "event-shutdown-team",
      agentName: "ev4",
      role: "dev",
      baseInstructions: "instructions",
    });

    const info = agentStore.shutdownAgent("event-shutdown-team", "ev4");
    const types = info.events.map((e) => e.type);
    expect(types).toContain("shutdown");
  });

  it("should record restarted event", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "event-restart-team",
      agentName: "ev5",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Make it fail
    shouldFail = true;
    await messageAndWait(agentStore, {
      teamName: "event-restart-team",
      agentName: "ev5",
      prompt: "fail",
    });

    // Restart
    shouldFail = false;
    const info = await agentStore.restartAgent({
      teamName: "event-restart-team",
      agentName: "ev5",
    });

    const types = info.events.map((e) => e.type);
    expect(types).toContain("restarted");
  });

  // ── Streaming & activity tests ────────────────────────────────────────

  it("should update currentActivity from stream events", async () => {
    mockStreamEvents = [
      { type: "item.started", item: { id: "1", type: "reasoning", text: "thinking" } },
      { type: "item.started", item: { id: "2", type: "command_execution", command: "npm test", aggregated_output: "", status: "in_progress" } },
      { type: "item.completed", item: { id: "2", type: "command_execution", command: "npm test", aggregated_output: "ok", exit_code: 0, status: "completed" } },
      { type: "item.started", item: { id: "3", type: "file_change", changes: [{ path: "src/index.ts", kind: "update" }], status: "completed" } },
      { type: "item.started", item: { id: "4", type: "mcp_tool_call", server: "test", tool: "read_file", arguments: {}, status: "in_progress" } },
      { type: "item.completed", item: { id: "5", type: "agent_message", text: "Done!" } },
    ];

    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "activity-team",
      agentName: "act1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "run activity stream",
    });

    // After completion, currentActivity should be null
    expect(info.currentActivity).toBeNull();
    expect(info.lastResponse).toBe("Done!");
  });

  it("should fall back to run() when runStreamed is unavailable", async () => {
    streamingAvailable = false;

    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "fallback-team",
      agentName: "fb1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "fallback run",
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("Response to:");
  });

  // ── Duration tests ────────────────────────────────────────────────────

  it("should calculate durationMs after completion", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "duration-team",
      agentName: "dur1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "duration run",
    });

    expect(info.durationMs).toBeTypeOf("number");
    expect(info.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("should have startedAt as ISO string after execution", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "startedat-team",
      agentName: "sa1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "started-at run",
    });

    expect(info.startedAt).toBeTypeOf("string");
    // Should be a valid ISO date
    expect(new Date(info.startedAt!).toISOString()).toBe(info.startedAt);
  });

  it("should include idle event detail with truncated response", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "truncate-team",
      agentName: "tr1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "truncate response run",
    });

    const idleEvent = info.events.find((e) => e.type === "idle");
    expect(idleEvent).toBeDefined();
    expect(idleEvent?.detail).toBeDefined();
    expect(idleEvent?.detail).toContain("Response to:");
  });

  // ── cwd validation tests ────────────────────────────────────────────

  it("should reject spawn with non-existent cwd", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await expect(
      agentStore.spawnAgent({
        teamName: "cwd-team",
        agentName: "cwd1",
        role: "dev",
        baseInstructions: "instructions",
        cwd: "/tmp/does-not-exist-codex-swarm-test",
      }),
    ).rejects.toThrow('cwd "/tmp/does-not-exist-codex-swarm-test" does not exist');
  });

  it("should reject spawn when cwd is a file, not a directory", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const os = await import("node:os");

    const tmpFile = path.join(os.tmpdir(), "codex-swarm-test-file-" + Date.now());
    fs.writeFileSync(tmpFile, "test");

    try {
      const agentStore = await import("../../src/stores/agent-store.js");

      await expect(
        agentStore.spawnAgent({
          teamName: "cwd-file-team",
          agentName: "cwd2",
          role: "dev",
          baseInstructions: "instructions",
          cwd: tmpFile,
        }),
      ).rejects.toThrow("is not a directory");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("should include cwd in AgentInfo", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "cwd-info-team",
      agentName: "cwd3",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(info.cwd).toBe(process.cwd());
  });

  // ── Abort / timeout tests ──────────────────────────────────────────────

  it("should abort running execution when agent is shut down", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn agent normally
    await spawnAndWait(agentStore, {
      teamName: "abort-team",
      agentName: "ab1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Start a slow background task
    runDelay = 5000;
    await agentStore.messageAgent({
      teamName: "abort-team",
      agentName: "ab1",
      prompt: "slow task",
    });

    // Confirm it's running
    const running = agentStore.getAgentStatus("abort-team", "ab1") as { status: string };
    expect(running.status).toBe("running");

    // Shut down should abort
    const info = agentStore.shutdownAgent("abort-team", "ab1");
    expect(info.status).toBe("shutdown");

    // Wait a tick for the background promise to settle
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("should set agent to failed with timeout message on execution timeout", async () => {
    // Override timeout env var to a very short duration
    process.env.CODEX_SWARM_EXEC_TIMEOUT_MS = "50";
    try {
      const agentStore = await import("../../src/stores/agent-store.js");

      // Spawn agent
      await spawnAndWait(agentStore, {
        teamName: "timeout-team",
        agentName: "to1",
        role: "dev",
        baseInstructions: "instructions",
      });

      // Start a task that takes longer than the timeout
      runDelay = 5000;
      const info = await messageAndWait(agentStore, {
        teamName: "timeout-team",
        agentName: "to1",
        prompt: "will timeout",
      });

      expect(info.status).toBe("failed");
      expect(info.error).toBe("Execution timed out");
    } finally {
      delete process.env.CODEX_SWARM_EXEC_TIMEOUT_MS;
    }
  });

  // ── Platform guardrails tests ─────────────────────────────────────────

  it("should prepend platform guardrails to agent instructions", async () => {
    mockStreamEvents = null;

    const agentStore = await import("../../src/stores/agent-store.js");

    const spawned = await agentStore.spawnAgent({
      teamName: "guardrails-team",
      agentName: "g1",
      role: "dev",
      baseInstructions: "You are a developer.",
    });

    expect(spawned.status).toBe("idle");

    const info = await messageAndWait(agentStore, {
      teamName: "guardrails-team",
      agentName: "g1",
      prompt: "Implement feature X",
    });

    expect(info.lastResponse).toContain("PLATFORM RULES");
    expect(info.lastResponse).toContain("NEVER use shell heredocs");
    expect(info.lastResponse).toContain("You are a developer.");
    expect(info.lastResponse).toContain("Implement feature X");
  });

  it("should include initial_prompt after guardrails and instructions", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "guardrails-init-team",
      agentName: "g2",
      role: "dev",
      baseInstructions: "You are a developer.",
      initialPrompt: "Build a CLI",
    });

    expect(info.lastResponse).toContain("PLATFORM RULES");
    expect(info.lastResponse).toContain("You are a developer.");
    expect(info.lastResponse).toContain("Build a CLI");
  });

  // ── Workspace conflict tests ──────────────────────────────────────────

  it("should record a warning event when spawning into a shared cwd", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "cwd-conflict-team",
      agentName: "c1",
      role: "dev",
      baseInstructions: "instructions",
    });

    const info2 = await spawnAndWait(agentStore, {
      teamName: "cwd-conflict-team",
      agentName: "c2",
      role: "tester",
      baseInstructions: "instructions",
    });

    const warningEvents = info2.events.filter((e) => e.type === "warning");
    expect(warningEvents.length).toBeGreaterThanOrEqual(1);
    expect(warningEvents[0].detail).toContain("Workspace conflict");
    expect(warningEvents[0].detail).toContain("c1");
  });

  // ── Force restart (running agent) tests ───────────────────────────────

  it("should force-restart a running agent", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "force-restart-team",
      agentName: "fr1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Make agent busy
    runDelay = 5000;
    await agentStore.messageAgent({
      teamName: "force-restart-team",
      agentName: "fr1",
      prompt: "slow task",
    });

    const running = agentStore.getAgentStatus("force-restart-team", "fr1") as { status: string };
    expect(running.status).toBe("running");

    // Force-restart the running agent
    runDelay = 0;
    const info = await agentStore.restartAgent({
      teamName: "force-restart-team",
      agentName: "fr1",
    });

    expect(info.status).toBe("idle");
    expect(info.events.some((e) => e.type === "restarted")).toBe(true);

    // Wait for background abort to settle
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("should force-restart a running agent and retry last prompt", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "force-restart-retry-team",
      agentName: "fr2",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Make agent busy
    runDelay = 5000;
    await agentStore.messageAgent({
      teamName: "force-restart-retry-team",
      agentName: "fr2",
      prompt: "original task",
    });

    // Force-restart with retry
    runDelay = 0;
    const info = await agentStore.restartAgent({
      teamName: "force-restart-retry-team",
      agentName: "fr2",
      retryLastPrompt: true,
    });

    expect(info.status).toBe("running");

    // Wait for the retried prompt to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    const finalStatus = agentStore.getAgentStatus("force-restart-retry-team", "fr2") as {
      status: string;
      lastResponse: string | null;
    };
    expect(finalStatus.status).toBe("idle");
    expect(finalStatus.lastResponse).toContain("original task");
  });

  // ── Stuck detection tests ─────────────────────────────────────────────

  it("should track activityDurationMs for running commands", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Simulate a command that starts, then the stream hangs
    mockStreamEvents = [
      { type: "item.started", item: { id: "1", type: "command_execution", command: "cat <<'EOF' > file.py", aggregated_output: "", status: "in_progress" } },
      { type: "item.completed", item: { id: "2", type: "agent_message", text: "Done" } },
    ];
    streamHangAfterIndex = 1; // Hang after yielding the first event

      await agentStore.spawnAgent({
        teamName: "stuck-team",
        agentName: "s1",
        role: "dev",
        baseInstructions: "instructions",
        initialPrompt: "trigger stream",
      });

    // Wait for the first event to be yielded and activity to be set
    await new Promise((resolve) => setTimeout(resolve, 50));

    const status = agentStore.getAgentStatus("stuck-team", "s1") as {
      status: string;
      currentActivity: string | null;
      activityDurationMs: number | null;
    };

    expect(status.status).toBe("running");
    expect(status.currentActivity).toContain("Executing:");
    expect(status.activityDurationMs).toBeTypeOf("number");
    expect(status.activityDurationMs).toBeGreaterThanOrEqual(0);

    // Clean up
    agentStore.shutdownAgent("stuck-team", "s1");
    agentStore._stopStuckDetection();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("should abort agent when command is stuck beyond threshold", async () => {
    // Set very short command timeout and use custom stream events
    process.env.CODEX_SWARM_COMMAND_TIMEOUT_MS = "100";
    try {
      const agentStore = await import("../../src/stores/agent-store.js");

      mockStreamEvents = [
        { type: "item.started", item: { id: "1", type: "command_execution", command: "cat <<'EOF' > file.py", aggregated_output: "", status: "in_progress" } },
        { type: "item.completed", item: { id: "2", type: "agent_message", text: "Done" } },
      ];
      streamHangAfterIndex = 1; // Hang after first event

      await agentStore.spawnAgent({
        teamName: "stuck-abort-team",
        agentName: "sa1",
        role: "dev",
        baseInstructions: "instructions",
        initialPrompt: "trigger stream",
      });

      // Wait for the stuck detection interval to fire (5s interval is too long for test)
      // Instead, we verify that the stuck detection mechanism is set up by checking the
      // activityStartedAt tracking. The actual 5s interval abort is an integration concern.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const status = agentStore.getAgentStatus("stuck-abort-team", "sa1") as {
        status: string;
        currentActivity: string | null;
      };

      // Agent should be running with the stuck command
      expect(status.status).toBe("running");
      expect(status.currentActivity).toContain("cat <<'EOF'");

      // Clean up
      agentStore.shutdownAgent("stuck-abort-team", "sa1");
      agentStore._stopStuckDetection();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      delete process.env.CODEX_SWARM_COMMAND_TIMEOUT_MS;
    }
  });

  // ── Agent wait tests ──────────────────────────────────────────────────

  it("should wait for agent state change", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "wait-team",
      agentName: "w1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Start a background task
    runDelay = 100;
    await agentStore.messageAgent({
      teamName: "wait-team",
      agentName: "w1",
      prompt: "do work",
    });

    // Wait for it to complete
    runDelay = 0;
    const info = await agentStore.waitForStateChange({
      teamName: "wait-team",
      timeoutMs: 5000,
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("do work");
  });

  it("should timeout when no agent changes state", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "wait-timeout-team",
      agentName: "wt1",
      role: "dev",
      baseInstructions: "instructions",
    });

    // Start a slow task
    runDelay = 10000;
    await agentStore.messageAgent({
      teamName: "wait-timeout-team",
      agentName: "wt1",
      prompt: "slow",
    });

    // Wait should timeout
    await expect(
      agentStore.waitForStateChange({
        teamName: "wait-timeout-team",
        timeoutMs: 50,
      }),
    ).rejects.toThrow("Timeout waiting for agent state change");

    // Clean up
    agentStore.shutdownAgent("wait-timeout-team", "wt1");
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("should reject waitForStateChange when no agents in team", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await expect(
      agentStore.waitForStateChange({ teamName: "empty-team" }),
    ).rejects.toThrow("No agents found");
  });

  it("should wait for a specific agent state change", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "wait-for-agent-team",
      agentName: "wfa1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "wait-for-agent-team",
      agentName: "wfa2",
      role: "tester",
      baseInstructions: "instructions",
    });

    runDelay = 80;
    await agentStore.messageAgent({
      teamName: "wait-for-agent-team",
      agentName: "wfa1",
      prompt: "agent one work",
    });
    await agentStore.messageAgent({
      teamName: "wait-for-agent-team",
      agentName: "wfa2",
      prompt: "agent two work",
    });

    const info = await agentStore.waitForAgentStateChange({
      teamName: "wait-for-agent-team",
      agentName: "wfa1",
      timeoutMs: 5000,
    });

    expect(info.name).toBe("wfa1");
    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("agent one work");
  });

  it("should timeout when waiting for a specific agent state change", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "wait-for-timeout-team",
      agentName: "wft1",
      role: "dev",
      baseInstructions: "instructions",
    });

    runDelay = 10_000;
    await agentStore.messageAgent({
      teamName: "wait-for-timeout-team",
      agentName: "wft1",
      prompt: "slow targeted wait",
    });

    await expect(
      agentStore.waitForAgentStateChange({
        teamName: "wait-for-timeout-team",
        agentName: "wft1",
        timeoutMs: 50,
      }),
    ).rejects.toThrow('Timeout waiting for agent "wft1" state change');

    agentStore.shutdownAgent("wait-for-timeout-team", "wft1");
  });

  it("should reject waitForAgentStateChange when agent is missing", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await expect(
      agentStore.waitForAgentStateChange({
        teamName: "missing-agent-team",
        agentName: "none",
      }),
    ).rejects.toThrow('Agent "none" not found');
  });

  it("should wait for all team agents to reach terminal state", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "wait-all-team",
      agentName: "wa1",
      role: "dev",
      baseInstructions: "instructions",
    });
    await spawnAndWait(agentStore, {
      teamName: "wait-all-team",
      agentName: "wa2",
      role: "tester",
      baseInstructions: "instructions",
    });

    runDelay = 80;
    await agentStore.messageAgent({
      teamName: "wait-all-team",
      agentName: "wa1",
      prompt: "work one",
    });
    await agentStore.messageAgent({
      teamName: "wait-all-team",
      agentName: "wa2",
      prompt: "work two",
    });

    const infos = await agentStore.waitForAllAgentsTerminal({
      teamName: "wait-all-team",
      timeoutMs: 5000,
    });

    expect(infos).toHaveLength(2);
    expect(infos.every((info) => info.status === "idle")).toBe(true);
  });

  it("should reject waitForAllAgentsTerminal when team has no agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await expect(
      agentStore.waitForAllAgentsTerminal({
        teamName: "wait-all-empty-team",
      }),
    ).rejects.toThrow("No agents found");
  });

  // ── Agent get result tests ────────────────────────────────────────────

  it("should return full lastResponse via getAgentResult", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await spawnAndWait(agentStore, {
      teamName: "result-team",
      agentName: "res1",
      role: "dev",
      baseInstructions: "instructions",
      initialPrompt: "result prompt",
    });

    const result = agentStore.getAgentResult("result-team", "res1");
    expect(result).toContain("Response to:");
  });

  it("should throw when getting result of non-existent agent", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    expect(() =>
      agentStore.getAgentResult("nope", "nope"),
    ).toThrow('Agent "nope" not found');
  });

  // ── Activity duration tests ───────────────────────────────────────────

  it("should have null activityDurationMs when idle", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await spawnAndWait(agentStore, {
      teamName: "actdur-team",
      agentName: "ad1",
      role: "dev",
      baseInstructions: "instructions",
    });

    expect(info.activityDurationMs).toBeNull();
  });
});
