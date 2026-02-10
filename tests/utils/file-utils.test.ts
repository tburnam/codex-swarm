import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  readJson,
  writeJson,
  removeDir,
  listDirs,
  listJsonFiles,
} from "../../src/utils/file-utils.js";
import { validateName } from "../../src/utils/validation.js";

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

  describe("writeJson atomic behavior", () => {
    it("should write file with correct content", async () => {
      const filePath = join(tempDir, "atomic.json");
      const data = { key: "value", num: 123 };
      await writeJson(filePath, data);
      const raw = await readFile(filePath, "utf-8");
      expect(JSON.parse(raw)).toEqual(data);
    });

    it("should not leave .tmp file after successful write", async () => {
      const filePath = join(tempDir, "clean.json");
      await writeJson(filePath, { ok: true });
      await expect(readFile(filePath + ".tmp", "utf-8")).rejects.toThrow();
    });
  });

  describe("readJson with malformed JSON", () => {
    it("should throw error with file path context", async () => {
      const filePath = join(tempDir, "bad.json");
      await writeFile(filePath, "not valid json{{{", "utf-8");
      await expect(readJson(filePath)).rejects.toThrow(
        `Invalid JSON in ${filePath}`,
      );
    });
  });

  describe("validateName", () => {
    it("should accept valid names", () => {
      expect(() => validateName("my-team", "team")).not.toThrow();
      expect(() => validateName("agent_1", "agent")).not.toThrow();
      expect(() => validateName("A", "name")).not.toThrow();
      expect(() => validateName("a1b2c3", "name")).not.toThrow();
    });

    it("should reject path traversal attempts", () => {
      expect(() => validateName("../etc/passwd", "team")).toThrow("Invalid team");
      expect(() => validateName("foo/bar", "team")).toThrow("Invalid team");
      expect(() => validateName("foo\\bar", "team")).toThrow("Invalid team");
    });

    it("should reject special characters", () => {
      expect(() => validateName("my team", "name")).toThrow("Invalid name");
      expect(() => validateName("team@home", "name")).toThrow("Invalid name");
      expect(() => validateName("name!", "name")).toThrow("Invalid name");
    });

    it("should reject empty string", () => {
      expect(() => validateName("", "name")).toThrow("Invalid name");
    });

    it("should reject names starting with non-alphanumeric", () => {
      expect(() => validateName("-team", "name")).toThrow("Invalid name");
      expect(() => validateName("_team", "name")).toThrow("Invalid name");
    });
  });
});
