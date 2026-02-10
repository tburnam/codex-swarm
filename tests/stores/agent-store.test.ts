import { describe, it, expect, beforeEach, vi } from "vitest";

let shouldFail = false;
let runDelay = 0;
let streamingAvailable = true;
let mockStreamEvents: unknown[] | null = null;
let lastThreadOptions: Record<string, unknown> | null = null;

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
      return {
        events: (async function* () {
          for (const event of events) {
            if (signal?.aborted) {
              throw new DOMException("The operation was aborted", "AbortError");
            }
            yield event;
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
    vi.resetModules();
  });

  it("should spawn an agent and get its status", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "test-team",
      agentName: "dev1",
      role: "developer",
      baseInstructions: "You are a developer",
      waitForResponse: false,
    });

    expect(info.name).toBe("dev1");
    expect(info.teamName).toBe("test-team");
    expect(info.role).toBe("developer");
    // Status may be running or idle depending on timing
    expect(["running", "idle"]).toContain(info.status);
  });

  it("should spawn with wait and get response", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "test-team2",
      agentName: "dev2",
      role: "developer",
      baseInstructions: "You are a developer",
      initialPrompt: "Hello",
      waitForResponse: true,
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("Response to:");
  });

  it("should message an agent", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn first with wait so it's idle
    await agentStore.spawnAgent({
      teamName: "msg-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const info = await agentStore.messageAgent({
      teamName: "msg-team",
      agentName: "agent1",
      prompt: "Do something",
      waitForResponse: true,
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

    await agentStore.spawnAgent({
      teamName: "shutdown-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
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

    await agentStore.spawnAgent({
      teamName: "dup-team",
      agentName: "agent1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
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

    await agentStore.spawnAgent({
      teamName: "multi-team",
      agentName: "a1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });
    await agentStore.spawnAgent({
      teamName: "multi-team",
      agentName: "a2",
      role: "tester",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const statuses = agentStore.getAgentStatus("multi-team");
    expect(Array.isArray(statuses)).toBe(true);
    expect(statuses).toHaveLength(2);
  });

  it("should shutdown all team agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "team-shutdown",
      agentName: "a1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });
    await agentStore.spawnAgent({
      teamName: "team-shutdown",
      agentName: "a2",
      role: "tester",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const results = agentStore.shutdownTeamAgents("team-shutdown");
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === "shutdown")).toBe(true);
  });

  it("should set agent to failed status on runInBackground failure without unhandled rejection", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn agent normally first
    shouldFail = false;
    await agentStore.spawnAgent({
      teamName: "fail-team",
      agentName: "fail-agent",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Now make the next run fail
    shouldFail = true;

    // Send message without waiting (triggers runInBackground)
    const info = await agentStore.messageAgent({
      teamName: "fail-team",
      agentName: "fail-agent",
      prompt: "trigger failure",
      waitForResponse: false,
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

    await agentStore.spawnAgent({
      teamName: "bcast-team",
      agentName: "b1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });
    await agentStore.spawnAgent({
      teamName: "bcast-team",
      agentName: "b2",
      role: "tester",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const results = await agentStore.broadcastMessage({
      teamName: "bcast-team",
      prompt: "broadcast msg",
      waitForResponse: true,
    });

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.lastResponse?.includes("broadcast msg"))).toBe(true);
  });

  // ── Default model tests ───────────────────────────────────────────────

  it("should use the default model when none is specified", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "model-team",
      agentName: "m1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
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

    await agentStore.spawnAgent({
      teamName: "effort-team",
      agentName: "e1",
      role: "dev",
      baseInstructions: "instructions",
      reasoningEffort: "medium",
      waitForResponse: true,
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.modelReasoningEffort).toBe("medium");
  });

  it("should default reasoningEffort to 'high' when omitted", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "effort-default-team",
      agentName: "e2",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(lastThreadOptions).toBeDefined();
    expect(lastThreadOptions!.modelReasoningEffort).toBe("high");
  });

  // ── Restart tests ─────────────────────────────────────────────────────

  it("should restart a failed agent without retry", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "restart-team",
      agentName: "r1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Make it fail
    shouldFail = true;
    await agentStore.messageAgent({
      teamName: "restart-team",
      agentName: "r1",
      prompt: "fail now",
      waitForResponse: true,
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

    await agentStore.spawnAgent({
      teamName: "restart-retry-team",
      agentName: "r2",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Make it fail
    shouldFail = true;
    await agentStore.messageAgent({
      teamName: "restart-retry-team",
      agentName: "r2",
      prompt: "do work",
      waitForResponse: true,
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

  it("should throw when restarting an agent that is not in a failed state", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "restart-err-team",
      agentName: "r3",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    await expect(
      agentStore.restartAgent({
        teamName: "restart-err-team",
        agentName: "r3",
      }),
    ).rejects.toThrow("not in a failed state");
  });

  // ── Queue tests ───────────────────────────────────────────────────────

  it("should queue a message when agent is busy and process it after", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "queue-team",
      agentName: "q1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Send a slow message (fire-and-forget)
    runDelay = 100;
    await agentStore.messageAgent({
      teamName: "queue-team",
      agentName: "q1",
      prompt: "slow message",
      waitForResponse: false,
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
      waitForResponse: true,
    });

    // Verify pending count is 1
    const queuedStatus = agentStore.getAgentStatus("queue-team", "q1") as {
      pendingMessages: number;
    };
    expect(queuedStatus.pendingMessages).toBe(1);

    // Wait for both to complete
    runDelay = 0;
    const result = await secondPromise;
    expect(result.lastResponse).toContain("second message");
    expect(result.pendingMessages).toBe(0);
  });

  it("should reject queued messages when agent fails", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Start a slow, failing message
    runDelay = 100;
    shouldFail = true;
    await agentStore.messageAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      prompt: "will fail",
      waitForResponse: false,
    });

    // Queue a second message while the first is running
    const queuedPromise = agentStore.messageAgent({
      teamName: "queue-fail-team",
      agentName: "qf1",
      prompt: "queued msg",
      waitForResponse: true,
    });

    // The queued message should be rejected when the agent fails
    await expect(queuedPromise).rejects.toThrow("Queued message was not executed");
  });

  it("should have pendingMessages 0 by default", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "pending-team",
      agentName: "p1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.pendingMessages).toBe(0);
  });

  it("should queue broadcast messages to busy agents", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn two agents
    await agentStore.spawnAgent({
      teamName: "bcast-q-team",
      agentName: "bq1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });
    await agentStore.spawnAgent({
      teamName: "bcast-q-team",
      agentName: "bq2",
      role: "tester",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Make bq1 busy with a slow task
    runDelay = 100;
    await agentStore.messageAgent({
      teamName: "bcast-q-team",
      agentName: "bq1",
      prompt: "slow task",
      waitForResponse: false,
    });

    // Reset delay for bq2 so it runs fast
    runDelay = 0;

    // Broadcast -- bq1 should get queued, bq2 should run immediately
    const results = await agentStore.broadcastMessage({
      teamName: "bcast-q-team",
      prompt: "team update",
      waitForResponse: true,
    });

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.lastResponse?.includes("team update"))).toBe(true);
  });

  it("should reject messages when the queue is full (max 20)", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "queue-full-team",
      agentName: "qfull1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Keep agent busy with a slow message
    runDelay = 500;
    await agentStore.messageAgent({
      teamName: "queue-full-team",
      agentName: "qfull1",
      prompt: "slow",
      waitForResponse: false,
    });

    // Fill the queue to max depth (20)
    for (let i = 0; i < 20; i++) {
      await agentStore.messageAgent({
        teamName: "queue-full-team",
        agentName: "qfull1",
        prompt: `queued-${i}`,
        waitForResponse: false,
      });
    }

    // The 21st message should be rejected
    await expect(
      agentStore.messageAgent({
        teamName: "queue-full-team",
        agentName: "qfull1",
        prompt: "overflow",
        waitForResponse: false,
      }),
    ).rejects.toThrow("message queue is full");
  });

  // ── Event tracking tests ──────────────────────────────────────────────

  it("should record spawned event on agent creation", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "event-spawn-team",
      agentName: "ev1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.events.length).toBeGreaterThanOrEqual(1);
    expect(info.events[0].type).toBe("spawned");
    expect(info.events[0].timestamp).toBeDefined();
  });

  it("should record running and idle events during execution", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "event-run-team",
      agentName: "ev2",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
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
    const info = await agentStore.spawnAgent({
      teamName: "event-fail-team",
      agentName: "ev3",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const types = info.events.map((e) => e.type);
    expect(types).toContain("failed");
    const failedEvent = info.events.find((e) => e.type === "failed");
    expect(failedEvent?.detail).toBe("Simulated thread failure");
  });

  it("should record shutdown event", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "event-shutdown-team",
      agentName: "ev4",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    const info = agentStore.shutdownAgent("event-shutdown-team", "ev4");
    const types = info.events.map((e) => e.type);
    expect(types).toContain("shutdown");
  });

  it("should record restarted event", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    await agentStore.spawnAgent({
      teamName: "event-restart-team",
      agentName: "ev5",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Make it fail
    shouldFail = true;
    await agentStore.messageAgent({
      teamName: "event-restart-team",
      agentName: "ev5",
      prompt: "fail",
      waitForResponse: true,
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

    const info = await agentStore.spawnAgent({
      teamName: "activity-team",
      agentName: "act1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // After completion, currentActivity should be null
    expect(info.currentActivity).toBeNull();
    expect(info.lastResponse).toBe("Done!");
  });

  it("should fall back to run() when runStreamed is unavailable", async () => {
    streamingAvailable = false;

    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "fallback-team",
      agentName: "fb1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.status).toBe("idle");
    expect(info.lastResponse).toContain("Response to:");
  });

  // ── Duration tests ────────────────────────────────────────────────────

  it("should calculate durationMs after completion", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "duration-team",
      agentName: "dur1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.durationMs).toBeTypeOf("number");
    expect(info.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("should have startedAt as ISO string after execution", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "startedat-team",
      agentName: "sa1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.startedAt).toBeTypeOf("string");
    // Should be a valid ISO date
    expect(new Date(info.startedAt!).toISOString()).toBe(info.startedAt);
  });

  it("should include idle event detail with truncated response", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "truncate-team",
      agentName: "tr1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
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
        waitForResponse: true,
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
          waitForResponse: true,
        }),
      ).rejects.toThrow("is not a directory");
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it("should include cwd in AgentInfo", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    const info = await agentStore.spawnAgent({
      teamName: "cwd-info-team",
      agentName: "cwd3",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    expect(info.cwd).toBe(process.cwd());
  });

  // ── Abort / timeout tests ──────────────────────────────────────────────

  it("should abort running execution when agent is shut down", async () => {
    const agentStore = await import("../../src/stores/agent-store.js");

    // Spawn agent normally
    await agentStore.spawnAgent({
      teamName: "abort-team",
      agentName: "ab1",
      role: "dev",
      baseInstructions: "instructions",
      waitForResponse: true,
    });

    // Start a slow background task
    runDelay = 5000;
    await agentStore.messageAgent({
      teamName: "abort-team",
      agentName: "ab1",
      prompt: "slow task",
      waitForResponse: false,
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
      await agentStore.spawnAgent({
        teamName: "timeout-team",
        agentName: "to1",
        role: "dev",
        baseInstructions: "instructions",
        waitForResponse: true,
      });

      // Start a task that takes longer than the timeout
      runDelay = 5000;
      const info = await agentStore.messageAgent({
        teamName: "timeout-team",
        agentName: "to1",
        prompt: "will timeout",
        waitForResponse: true,
      });

      expect(info.status).toBe("failed");
      expect(info.error).toBe("Execution timed out");
    } finally {
      delete process.env.CODEX_SWARM_EXEC_TIMEOUT_MS;
    }
  });
});
