import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  readJson,
  writeJson,
  removeDir,
  listDirs,
  listJsonFiles,
} from "../../src/utils/file-utils.js";

describe("file-utils", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "codex-swarm-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe("readJson / writeJson", () => {
    it("should write and read back JSON", async () => {
      const filePath = join(tempDir, "test.json");
      const data = { name: "test", count: 42 };
      await writeJson(filePath, data);
      const result = await readJson<typeof data>(filePath);
      expect(result).toEqual(data);
    });

    it("should return null for non-existent file", async () => {
      const result = await readJson(join(tempDir, "nope.json"));
      expect(result).toBeNull();
    });

    it("should create nested directories", async () => {
      const filePath = join(tempDir, "a", "b", "c", "deep.json");
      await writeJson(filePath, { deep: true });
      const result = await readJson<{ deep: boolean }>(filePath);
      expect(result).toEqual({ deep: true });
    });
  });

  describe("removeDir", () => {
    it("should remove a directory recursively", async () => {
      const dir = join(tempDir, "toremove");
      await writeJson(join(dir, "file.json"), { x: 1 });
      await removeDir(dir);
      const result = await readJson(join(dir, "file.json"));
      expect(result).toBeNull();
    });

    it("should not throw for non-existent directory", async () => {
      await expect(
        removeDir(join(tempDir, "nonexistent")),
      ).resolves.toBeUndefined();
    });
  });

  describe("listDirs", () => {
    it("should list subdirectories", async () => {
      await writeJson(join(tempDir, "alpha", "config.json"), {});
      await writeJson(join(tempDir, "beta", "config.json"), {});
      const dirs = await listDirs(tempDir);
      expect(dirs.sort()).toEqual(["alpha", "beta"]);
    });

    it("should return empty for non-existent parent", async () => {
      const dirs = await listDirs(join(tempDir, "nope"));
      expect(dirs).toEqual([]);
    });
  });

  describe("listJsonFiles", () => {
    it("should list JSON files excluding counter.json", async () => {
      const dir = join(tempDir, "tasks");
      await writeJson(join(dir, "1.json"), {});
      await writeJson(join(dir, "2.json"), {});
      await writeJson(join(dir, "counter.json"), { nextId: 3 });
      const files = await listJsonFiles(dir);
      expect(files.sort()).toEqual(["1.json", "2.json"]);
    });

    it("should return empty for non-existent directory", async () => {
      const files = await listJsonFiles(join(tempDir, "nope"));
      expect(files).toEqual([]);
    });
  });
});
