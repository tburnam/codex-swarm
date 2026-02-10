import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Set data dir before importing the store
let tempDir: string;

describe("team-store", () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-swarm-team-test-"));
    process.env["CODEX_SWARM_DATA_DIR"] = tempDir;
  });

  afterEach(async () => {
    delete process.env["CODEX_SWARM_DATA_DIR"];
    await rm(tempDir, { recursive: true, force: true });
    // Clear module cache to pick up new env
    vi.resetModules();
  });

  it("should create and get a team", async () => {
    const { createTeam, getTeam } = await import(
      "../../src/stores/team-store.js"
    );
    const team = await createTeam("test-team", "A test team");
    expect(team.name).toBe("test-team");
    expect(team.description).toBe("A test team");
    expect(team.members).toEqual([]);

    const fetched = await getTeam("test-team");
    expect(fetched).toEqual(team);
  });

  it("should reject duplicate team names", async () => {
    const { createTeam } = await import("../../src/stores/team-store.js");
    await createTeam("dup", "first");
    await expect(createTeam("dup", "second")).rejects.toThrow(
      'Team "dup" already exists',
    );
  });

  it("should list teams", async () => {
    const { createTeam, listTeams } = await import(
      "../../src/stores/team-store.js"
    );
    await createTeam("alpha", "Alpha team");
    await createTeam("beta", "Beta team");
    const teams = await listTeams();
    const names = teams.map((t) => t.name).sort();
    expect(names).toEqual(["alpha", "beta"]);
  });

  it("should add and remove members", async () => {
    const { createTeam, addMember, removeMember, getTeam } = await import(
      "../../src/stores/team-store.js"
    );
    await createTeam("members-test", "test");
    await addMember("members-test", { name: "agent1", role: "dev" });
    await addMember("members-test", { name: "agent2", role: "tester" });

    let team = await getTeam("members-test");
    expect(team!.members).toHaveLength(2);

    await removeMember("members-test", "agent1");
    team = await getTeam("members-test");
    expect(team!.members).toHaveLength(1);
    expect(team!.members[0].name).toBe("agent2");
  });

  it("should reject duplicate member names", async () => {
    const { createTeam, addMember } = await import(
      "../../src/stores/team-store.js"
    );
    await createTeam("dup-member", "test");
    await addMember("dup-member", { name: "agent1", role: "dev" });
    await expect(
      addMember("dup-member", { name: "agent1", role: "other" }),
    ).rejects.toThrow('Member "agent1" already exists');
  });

  it("should delete team and task directories", async () => {
    const { createTeam, deleteTeam, getTeam } = await import(
      "../../src/stores/team-store.js"
    );
    await createTeam("deleteme", "to delete");
    await deleteTeam("deleteme");
    const result = await getTeam("deleteme");
    expect(result).toBeNull();
  });

  it("should fail to add member to non-existent team", async () => {
    const { addMember } = await import("../../src/stores/team-store.js");
    await expect(
      addMember("nonexistent-team", { name: "agent1", role: "dev" }),
    ).rejects.toThrow('Team "nonexistent-team" not found');
  });

  it("should fail to remove member from non-existent team", async () => {
    const { removeMember } = await import("../../src/stores/team-store.js");
    await expect(
      removeMember("nonexistent-team", "agent1"),
    ).rejects.toThrow('Team "nonexistent-team" not found');
  });
});
