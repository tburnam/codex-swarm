import { join } from "node:path";
import type { TaskData, TaskCounter, TaskStatus } from "../types.js";
import {
  getTaskDir,
  readJson,
  writeJson,
  listJsonFiles,
  removeFile,
} from "../utils/file-utils.js";

function counterPath(teamName: string): string {
  return join(getTaskDir(teamName), "counter.json");
}

function taskPath(teamName: string, taskId: number): string {
  return join(getTaskDir(teamName), `${taskId}.json`);
}

const counters = new Map<string, number>();

async function nextId(teamName: string): Promise<number> {
  if (!counters.has(teamName)) {
    const saved = await readJson<TaskCounter>(counterPath(teamName));
    counters.set(teamName, saved?.nextId ?? 1);
  }
  const id = counters.get(teamName)!;
  counters.set(teamName, id + 1);
  await writeJson(counterPath(teamName), { nextId: id + 1 });
  return id;
}

async function wouldCreateCycle(
  teamName: string,
  fromId: number,
  toId: number,
): Promise<boolean> {
  // DFS: starting from toId, follow blockedBy chain. If we reach fromId, it's a cycle.
  const visited = new Set<number>();
  const stack = [toId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === fromId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const task = await readJson<TaskData>(taskPath(teamName, current));
    if (task) {
      for (const dep of task.blockedBy) {
        if (!visited.has(dep)) stack.push(dep);
      }
    }
  }
  return false;
}

export async function createTask(
  teamName: string,
  subject: string,
  description: string,
  owner?: string,
  blockedBy?: number[],
): Promise<TaskData> {
  const id = await nextId(teamName);
  const now = new Date().toISOString();
  const task: TaskData = {
    id,
    subject,
    description,
    status: "pending",
    owner: owner ?? null,
    blocks: [],
    blockedBy: blockedBy ?? [],
    createdAt: now,
    updatedAt: now,
  };
  await writeJson(taskPath(teamName, id), task);

  // Update the blockedBy side: each referenced task should list this task in its `blocks`
  if (blockedBy) {
    for (const depId of blockedBy) {
      if (await wouldCreateCycle(teamName, id, depId)) {
        throw new Error(
          `Adding blockedBy dependency from task #${id} to #${depId} would create a circular dependency.`,
        );
      }
      const dep = await readJson<TaskData>(taskPath(teamName, depId));
      if (dep && !dep.blocks.includes(id)) {
        dep.blocks.push(id);
        dep.updatedAt = now;
        await writeJson(taskPath(teamName, depId), dep);
      }
    }
  }

  return task;
}

export async function getTask(
  teamName: string,
  taskId: number,
): Promise<TaskData | null> {
  return readJson<TaskData>(taskPath(teamName, taskId));
}

export async function listTasks(
  teamName: string,
  statusFilter?: TaskStatus,
): Promise<TaskData[]> {
  const files = await listJsonFiles(getTaskDir(teamName));
  const tasks = await Promise.all(
    files.map((file) => readJson<TaskData>(join(getTaskDir(teamName), file))),
  );
  return tasks
    .filter(
      (t): t is TaskData =>
        t !== null && (!statusFilter || t.status === statusFilter),
    )
    .sort((a, b) => a.id - b.id);
}

export async function updateTask(
  teamName: string,
  taskId: number,
  updates: {
    status?: TaskStatus;
    owner?: string;
    subject?: string;
    description?: string;
    addBlocks?: number[];
    addBlockedBy?: number[];
  },
): Promise<TaskData> {
  const task = await readJson<TaskData>(taskPath(teamName, taskId));
  if (!task) {
    throw new Error(`Task #${taskId} not found in team "${teamName}"`);
  }

  const now = new Date().toISOString();

  if (updates.status !== undefined) task.status = updates.status;
  if (updates.owner !== undefined) task.owner = updates.owner;
  if (updates.subject !== undefined) task.subject = updates.subject;
  if (updates.description !== undefined) task.description = updates.description;
  task.updatedAt = now;

  // Add blocks (bidirectional): taskId blocks targetId, meaning targetId is blockedBy taskId
  if (updates.addBlocks) {
    for (const targetId of updates.addBlocks) {
      // Check cycle: targetId would become blockedBy taskId
      if (await wouldCreateCycle(teamName, targetId, taskId)) {
        throw new Error(
          `Adding block from task #${taskId} to #${targetId} would create a circular dependency.`,
        );
      }
      if (!task.blocks.includes(targetId)) {
        task.blocks.push(targetId);
      }
      const target = await readJson<TaskData>(taskPath(teamName, targetId));
      if (target && !target.blockedBy.includes(taskId)) {
        target.blockedBy.push(taskId);
        target.updatedAt = now;
        await writeJson(taskPath(teamName, targetId), target);
      }
    }
  }

  // Add blockedBy (bidirectional): taskId is blockedBy depId
  if (updates.addBlockedBy) {
    for (const depId of updates.addBlockedBy) {
      if (await wouldCreateCycle(teamName, taskId, depId)) {
        throw new Error(
          `Adding blockedBy dependency from task #${taskId} to #${depId} would create a circular dependency.`,
        );
      }
      if (!task.blockedBy.includes(depId)) {
        task.blockedBy.push(depId);
      }
      const dep = await readJson<TaskData>(taskPath(teamName, depId));
      if (dep && !dep.blocks.includes(taskId)) {
        dep.blocks.push(taskId);
        dep.updatedAt = now;
        await writeJson(taskPath(teamName, depId), dep);
      }
    }
  }

  // If marking completed, remove this task from blocked tasks' blockedBy
  if (updates.status === "completed") {
    for (const blockedId of task.blocks) {
      const blocked = await readJson<TaskData>(taskPath(teamName, blockedId));
      if (blocked && blocked.blockedBy.includes(taskId)) {
        blocked.blockedBy = blocked.blockedBy.filter((id) => id !== taskId);
        blocked.updatedAt = now;
        await writeJson(taskPath(teamName, blockedId), blocked);
      }
    }
  }

  await writeJson(taskPath(teamName, taskId), task);
  return task;
}

export async function deleteTask(
  teamName: string,
  taskId: number,
): Promise<void> {
  const task = await readJson<TaskData>(taskPath(teamName, taskId));
  if (!task) {
    throw new Error(`Task #${taskId} not found in team "${teamName}"`);
  }

  const now = new Date().toISOString();

  // Remove this task from the `blocks` array of tasks it's blockedBy
  for (const depId of task.blockedBy) {
    const dep = await readJson<TaskData>(taskPath(teamName, depId));
    if (dep) {
      dep.blocks = dep.blocks.filter((id) => id !== taskId);
      dep.updatedAt = now;
      await writeJson(taskPath(teamName, depId), dep);
    }
  }

  // Remove this task from the `blockedBy` array of tasks it blocks
  for (const blockedId of task.blocks) {
    const blocked = await readJson<TaskData>(taskPath(teamName, blockedId));
    if (blocked) {
      blocked.blockedBy = blocked.blockedBy.filter((id) => id !== taskId);
      blocked.updatedAt = now;
      await writeJson(taskPath(teamName, blockedId), blocked);
    }
  }

  await removeFile(taskPath(teamName, taskId));
}
