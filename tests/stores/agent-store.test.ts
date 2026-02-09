import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the Codex SDK before importing the store
vi.mock("@openai/codex-sdk", () => {
  class MockThread {
    async run(input: string) {
      return {
        finalResponse: `Response to: ${input}`,
        items: [],
        usage: null,
      };
    }
  }

  class MockCodex {
    startThread() {
      return new MockThread();
    }
  }

  return { Codex: MockCodex, Thread: MockThread };
});

describe("agent-store", () => {
  beforeEach(() => {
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
});
