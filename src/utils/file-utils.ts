import { mkdir, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const DEFAULT_DATA_DIR = join(homedir(), ".codex-swarm");

export function getDataDir(): string {
  return process.env["CODEX_SWARM_DATA_DIR"] || DEFAULT_DATA_DIR;
}

export function getTeamDir(teamName: string): string {
  return join(getDataDir(), "teams", teamName);
}

export function getTaskDir(teamName: string): string {
  return join(getDataDir(), "tasks", teamName);
}

export async function readJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf-8");
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export async function writeJson<T>(filePath: string, data: T): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = filePath + ".tmp";
  await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  // Atomic rename via overwrite
  await writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
  // Clean up tmp if it still exists
  await rm(tmpPath, { force: true });
}

export async function removeDir(dirPath: string): Promise<void> {
  await rm(dirPath, { recursive: true, force: true });
}

export async function listDirs(parentDir: string): Promise<string[]> {
  try {
    const entries = await readdir(parentDir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}

export async function listJsonFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir);
    return entries.filter((e) => e.endsWith(".json") && e !== "counter.json");
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }
}
