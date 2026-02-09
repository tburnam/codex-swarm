import { join } from "node:path";
import type { TaskData, TaskCounter, TaskStatus } from "../types.js";
import {
  getTaskDir,
  readJson,
  writeJson,
  listJsonFiles,
} from "../utils/file-utils.js";

function counterPath(teamName: string): string {
  return join(getTaskDir(teamName), "counter.json");
}

function taskPath(teamName: string, taskId: number): string {
  return join(getTaskDir(teamName), `${taskId}.json`);
}

async function nextId(teamName: string): Promise<number> {
  const counter = (await readJson<TaskCounter>(counterPath(teamName))) ?? {
    nextId: 1,
  };
  const id = counter.nextId;
  counter.nextId = id + 1;
  await writeJson(counterPath(teamName), counter);
  return id;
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
  const tasks: TaskData[] = [];
  for (const file of files) {
    const task = await readJson<TaskData>(
      join(getTaskDir(teamName), file),
    );
    if (task) {
      if (!statusFilter || task.status === statusFilter) {
        tasks.push(task);
      }
    }
  }
  return tasks.sort((a, b) => a.id - b.id);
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

  // Add blocks (bidirectional)
  if (updates.addBlocks) {
    for (const targetId of updates.addBlocks) {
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

  // Add blockedBy (bidirectional)
  if (updates.addBlockedBy) {
    for (const depId of updates.addBlockedBy) {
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

  // If marking completed, remove this task from other tasks' blockedBy
  if (updates.status === "completed") {
    const allFiles = await listJsonFiles(getTaskDir(teamName));
    for (const file of allFiles) {
      const other = await readJson<TaskData>(
        join(getTaskDir(teamName), file),
      );
      if (other && other.id !== taskId && other.blockedBy.includes(taskId)) {
        other.blockedBy = other.blockedBy.filter((id) => id !== taskId);
        other.updatedAt = now;
        await writeJson(taskPath(teamName, other.id), other);
      }
    }
  }

  await writeJson(taskPath(teamName, taskId), task);
  return task;
}
