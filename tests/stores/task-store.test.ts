import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

let tempDir: string;

describe("task-store", () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-swarm-task-test-"));
    process.env["CODEX_SWARM_DATA_DIR"] = tempDir;
  });

  afterEach(async () => {
    delete process.env["CODEX_SWARM_DATA_DIR"];
    await rm(tempDir, { recursive: true, force: true });
    vi.resetModules();
  });

  it("should create tasks with auto-incrementing IDs", async () => {
    const { createTask } = await import("../../src/stores/task-store.js");
    const t1 = await createTask("team1", "First task", "Description 1");
    const t2 = await createTask("team1", "Second task", "Description 2");
    expect(t1.id).toBe(1);
    expect(t2.id).toBe(2);
    expect(t1.status).toBe("pending");
    expect(t1.owner).toBeNull();
  });

  it("should create task with owner and blockedBy", async () => {
    const { createTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    const t1 = await createTask("team1", "Base task", "base");
    const t2 = await createTask("team1", "Dep task", "dep", "agent1", [t1.id]);
    expect(t2.owner).toBe("agent1");
    expect(t2.blockedBy).toEqual([1]);

    // t1 should now have t2 in its blocks
    const updated = await getTask("team1", t1.id);
    expect(updated!.blocks).toEqual([2]);
  });

  it("should list tasks with optional filter", async () => {
    const { createTask, listTasks, updateTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Task A", "a");
    await createTask("team1", "Task B", "b");
    await updateTask("team1", 1, { status: "in_progress" });

    const all = await listTasks("team1");
    expect(all).toHaveLength(2);

    const inProg = await listTasks("team1", "in_progress");
    expect(inProg).toHaveLength(1);
    expect(inProg[0].id).toBe(1);
  });

  it("should update task fields", async () => {
    const { createTask, updateTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Original", "desc");
    const updated = await updateTask("team1", 1, {
      subject: "Updated",
      owner: "agent1",
      status: "in_progress",
    });
    expect(updated.subject).toBe("Updated");
    expect(updated.owner).toBe("agent1");
    expect(updated.status).toBe("in_progress");
  });

  it("should handle bidirectional addBlocks", async () => {
    const { createTask, updateTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Task 1", "one");
    await createTask("team1", "Task 2", "two");
    await updateTask("team1", 1, { addBlocks: [2] });

    const t1 = await getTask("team1", 1);
    const t2 = await getTask("team1", 2);
    expect(t1!.blocks).toContain(2);
    expect(t2!.blockedBy).toContain(1);
  });

  it("should handle bidirectional addBlockedBy", async () => {
    const { createTask, updateTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Task 1", "one");
    await createTask("team1", "Task 2", "two");
    await updateTask("team1", 2, { addBlockedBy: [1] });

    const t1 = await getTask("team1", 1);
    const t2 = await getTask("team1", 2);
    expect(t2!.blockedBy).toContain(1);
    expect(t1!.blocks).toContain(2);
  });

  it("should remove from blockedBy when marking completed", async () => {
    const { createTask, updateTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Blocker", "blocker");
    await createTask("team1", "Blocked", "blocked", undefined, [1]);

    // Verify blocked
    let t2 = await getTask("team1", 2);
    expect(t2!.blockedBy).toEqual([1]);

    // Complete the blocker
    await updateTask("team1", 1, { status: "completed" });

    // t2 should no longer be blocked
    t2 = await getTask("team1", 2);
    expect(t2!.blockedBy).toEqual([]);
  });

  it("should throw for non-existent task update", async () => {
    const { updateTask } = await import("../../src/stores/task-store.js");
    await expect(
      updateTask("team1", 999, { status: "completed" }),
    ).rejects.toThrow('Task #999 not found');
  });

  it("should return null for non-existent task get", async () => {
    const { getTask } = await import("../../src/stores/task-store.js");
    const result = await getTask("team1", 999);
    expect(result).toBeNull();
  });

  it("should detect circular dependency: task blocked by itself", async () => {
    const { createTask, updateTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Self task", "self");
    await expect(
      updateTask("team1", 1, { addBlockedBy: [1] }),
    ).rejects.toThrow("circular dependency");
  });

  it("should detect circular dependency: A blocks B, B tries to block A", async () => {
    const { createTask, updateTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Task A", "a");
    await createTask("team1", "Task B", "b");
    // A blocks B (i.e. B is blockedBy A)
    await updateTask("team1", 1, { addBlocks: [2] });
    // Now try to make A blockedBy B (which would be circular)
    await expect(
      updateTask("team1", 1, { addBlockedBy: [2] }),
    ).rejects.toThrow("circular dependency");
  });

  it("should allow valid non-circular dependencies", async () => {
    const { createTask, updateTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    await createTask("team1", "Task A", "a");
    await createTask("team1", "Task B", "b");
    await createTask("team1", "Task C", "c");
    // A blocks B, B blocks C -- no cycle
    await updateTask("team1", 1, { addBlocks: [2] });
    await updateTask("team1", 2, { addBlocks: [3] });

    const tA = await getTask("team1", 1);
    const tB = await getTask("team1", 2);
    const tC = await getTask("team1", 3);
    expect(tA!.blocks).toContain(2);
    expect(tB!.blockedBy).toContain(1);
    expect(tB!.blocks).toContain(3);
    expect(tC!.blockedBy).toContain(2);
  });

  it("should delete a task and clean up bidirectional references", async () => {
    const { createTask, deleteTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    // Create 3 tasks: 1 blocks 2, 2 blocks 3
    await createTask("team1", "Task 1", "one");
    await createTask("team1", "Task 2", "two", undefined, [1]);
    await createTask("team1", "Task 3", "three", undefined, [2]);

    // Delete task 2 (the middle one)
    await deleteTask("team1", 2);

    // Task 2 should be gone
    const t2 = await getTask("team1", 2);
    expect(t2).toBeNull();

    // Task 1 should no longer list task 2 in blocks
    const t1 = await getTask("team1", 1);
    expect(t1!.blocks).not.toContain(2);

    // Task 3 should no longer list task 2 in blockedBy
    const t3 = await getTask("team1", 3);
    expect(t3!.blockedBy).not.toContain(2);
  });

  it("should throw when deleting a non-existent task", async () => {
    const { deleteTask } = await import("../../src/stores/task-store.js");
    await expect(deleteTask("team1", 999)).rejects.toThrow(
      'Task #999 not found',
    );
  });

  it("should only update blocked tasks in the blocks array on completion", async () => {
    const { createTask, updateTask, getTask } = await import(
      "../../src/stores/task-store.js"
    );
    // Task 1 blocks task 2, but task 3 is independent
    await createTask("team1", "Blocker", "blocker");
    await createTask("team1", "Blocked by 1", "blocked", undefined, [1]);
    await createTask("team1", "Independent", "independent");

    // Complete the blocker
    await updateTask("team1", 1, { status: "completed" });

    // Task 2 should be unblocked
    const t2 = await getTask("team1", 2);
    expect(t2!.blockedBy).toEqual([]);

    // Task 3 should remain unchanged (still pending, no blockedBy changes)
    const t3 = await getTask("team1", 3);
    expect(t3!.blockedBy).toEqual([]);
    expect(t3!.status).toBe("pending");
  });
});
