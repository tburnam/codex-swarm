# Code Review: codex-swarm

**Reviewer:** Code Review Agent
**Date:** 2026-02-09
**Scope:** All files in `src/` and `tests/`

---

## Severity Legend

| Level | Meaning |
|-------|---------|
| **CRITICAL** | Bug or vulnerability that will cause failures or security issues in production |
| **HIGH** | Significant issue that should be fixed before release |
| **MEDIUM** | Code quality issue or potential problem under edge cases |
| **LOW** | Style, readability, or minor improvement |

---

## src/utils/file-utils.ts

### CRITICAL: `writeJson` is not atomic despite comment claiming it is

**Lines 31-38**

The comment says "Atomic rename via overwrite" but the code writes the full JSON to `filePath` directly using `writeFile` instead of using `rename()` from the tmp file. The tmp file is written and then immediately the real file is written again separately. If the process crashes during the second `writeFile`, the file could be left in a partially-written state.

Additionally, the data is serialized twice (two separate `JSON.stringify` calls), which is wasteful.

```typescript
// Current (broken):
const tmpPath = filePath + ".tmp";
await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
await writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
await rm(tmpPath, { force: true });

// Fix: use rename for actual atomic write
import { rename } from "node:fs/promises";

const tmpPath = filePath + ".tmp";
await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
await rename(tmpPath, filePath);
```

### HIGH: No path traversal protection

**Lines 11-17**

`getTeamDir` and `getTaskDir` join user-supplied `teamName` directly into a path. A team name like `../../etc` would escape the data directory. This could allow reading/writing arbitrary files on the filesystem.

```typescript
// Fix: sanitize the team name
export function getTeamDir(teamName: string): string {
  const sanitized = teamName.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!sanitized || sanitized !== teamName) {
    throw new Error(`Invalid team name: "${teamName}". Only alphanumeric, hyphens, and underscores allowed.`);
  }
  return join(getDataDir(), "teams", sanitized);
}
```

### MEDIUM: `readJson` swallows JSON parse errors silently

**Lines 19-29**

If a `.json` file exists but contains malformed JSON, `JSON.parse` will throw a `SyntaxError`. This error is not caught (only `ENOENT` is handled), so it propagates as an unhandled exception. This is technically correct behavior but the error message will be a raw JSON parse error with no file path context.

```typescript
// Improvement: wrap with file context
try {
  const raw = await readFile(filePath, "utf-8");
  return JSON.parse(raw) as T;
} catch (err: unknown) {
  if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
  if (err instanceof SyntaxError) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
  throw err;
}
```

### LOW: Double serialization in `writeJson`

**Line 34, 36**

`JSON.stringify(data, null, 2)` is called twice for the same data. If the atomic write is fixed with `rename`, this goes away naturally.

---

## src/stores/team-store.ts

### HIGH: Race condition on `createTeam`

**Lines 17-33**

`createTeam` does a read-then-write without any locking. Two concurrent `createTeam("same-name", ...)` calls could both read `null` and both proceed to write, with the second silently overwriting the first.

This applies to `addMember` and `removeMember` as well (lines 49-78), which perform read-modify-write cycles.

### MEDIUM: `removeMember` silently succeeds when member does not exist

**Lines 67-78**

If `memberName` does not match any member, the filter simply returns the same array and the config is rewritten. There is no error or indicator that nothing was removed. Consider throwing or returning a flag.

### MEDIUM: `deleteTeam` does not verify team exists

**Lines 80-83**

`deleteTeam` calls `removeDir` on paths regardless of whether the team exists. While `removeDir` uses `force: true` so it won't throw, callers get no feedback that the team didn't exist. This could mask bugs.

### LOW: `listTeams` reads configs sequentially

**Lines 39-47**

Each config is read in a serial `for` loop. For large numbers of teams, `Promise.all` would be more efficient.

```typescript
export async function listTeams(): Promise<TeamConfig[]> {
  const teamNames = await listDirs(join(getDataDir(), "teams"));
  const configs = await Promise.all(
    teamNames.map((name) => readJson<TeamConfig>(configPath(name)))
  );
  return configs.filter((c): c is TeamConfig => c !== null);
}
```

---

## src/stores/task-store.ts

### CRITICAL: Race condition on `nextId` causes duplicate task IDs

**Lines 18-26**

`nextId` performs a read-modify-write cycle on `counter.json` without any locking or concurrency control. If two `createTask` calls execute concurrently, they can both read the same counter value, causing duplicate task IDs. The second write would overwrite the first task file.

```typescript
// Example of the race:
// Call A: reads counter { nextId: 5 }
// Call B: reads counter { nextId: 5 }  (before A writes)
// Call A: writes counter { nextId: 6 }, creates 5.json
// Call B: writes counter { nextId: 6 }, overwrites 5.json (!)
```

Mitigation options:
1. Use a file lock (e.g., `proper-lockfile` package)
2. Use an in-memory mutex for the counter
3. Use a UUID-based ID scheme instead of auto-increment

### HIGH: `updateTask` completion scan reads ALL task files

**Lines 147-158**

When marking a task as completed, the code reads every task file to find which ones reference the completed task in their `blockedBy`. For teams with many tasks, this is an O(n) file I/O operation that could be very slow.

The `blocks` array already exists on each task and tracks the reverse relationship. The code should iterate `task.blocks` instead of scanning all files:

```typescript
if (updates.status === "completed") {
  for (const blockedId of task.blocks) {
    const blocked = await readJson<TaskData>(taskPath(teamName, blockedId));
    if (blocked && blocked.blockedBy.includes(taskId)) {
      blocked.blockedBy = blocked.blockedBy.filter((id) => id !== taskId);
      blocked.updatedAt = now;
      await writeJson(taskPath(teamName, blocked.id), blocked);
    }
  }
}
```

### HIGH: `getTaskDir` called multiple times redundantly in `listTasks`

**Lines 76-88**

`getTaskDir(teamName)` is called once for `listJsonFiles`, then again for every file in the loop. This creates redundant path computation on each iteration.

```typescript
export async function listTasks(...): Promise<TaskData[]> {
  const dir = getTaskDir(teamName);
  const files = await listJsonFiles(dir);
  const tasks: TaskData[] = [];
  for (const file of files) {
    const task = await readJson<TaskData>(join(dir, file));
    // ...
  }
}
```

### MEDIUM: No validation that `blockedBy` task IDs actually exist

**Lines 51-59**

When creating a task with `blockedBy`, the code reads each dependency but only checks `if (dep && ...)`. If a `blockedBy` ID references a non-existent task, it silently proceeds and the new task has a `blockedBy` reference to nothing. This could cause tasks to be permanently "blocked" by tasks that don't exist.

### MEDIUM: `blocks` is never cleaned up when task completes

When a task is marked completed, its `blockedBy` entries on other tasks are removed. However, the `blocks` array on the completed task itself is not cleared, and no entries are removed from the `blocks` arrays of the tasks that were in the completed task's `blockedBy`. This leaves stale data in the dependency graph.

### LOW: Task files read sequentially in `listTasks`

**Lines 78-87**

Same pattern as `listTeams` -- sequential reads that could use `Promise.all`.

---

## src/stores/agent-store.ts

### CRITICAL: Unhandled promise rejection in `runInBackground`

**Lines 229-246**

The `.catch()` handler re-throws the error (`throw err`), which creates an unhandled promise rejection since nothing awaits `entry.runPromise` after it's stored. In Node.js, unhandled promise rejections can terminate the process.

```typescript
// Current (re-throws, causing unhandled rejection):
.catch((err: unknown) => {
  entry.status = "failed";
  entry.error = err instanceof Error ? err.message : String(err);
  entry.runPromise = null;
  throw err;  // <-- This is the problem
});

// Fix: don't re-throw; the error is already captured on the entry
.catch((err: unknown) => {
  entry.status = "failed";
  entry.error = err instanceof Error ? err.message : String(err);
  entry.runPromise = null;
});
```

### HIGH: `getTeamAgents` uses string prefix matching, which is ambiguous

**Lines 202-210**

`key.startsWith(\`${teamName}/\`)` would match team "alpha" when searching for team "alp". While the trailing `/` helps, if a team name contains `/` (which is not validated anywhere), this could still match incorrectly. For example, team name `a/b` would match agent key `a/b/agentName` and also match when searching for team `a` (matching `a/b/agentName`).

This ties back to the path traversal issue -- team and agent names need validation.

### HIGH: No thread cleanup on shutdown

**Lines 174-186**

`shutdownAgent` sets status to "shutdown" and deletes the entry from the map, but does not close/terminate the `Thread` object. If the Codex SDK thread has open connections or running processes, they will leak. There should be a `thread.close()` or equivalent call.

### MEDIUM: `broadcastMessage` with `waitForResponse: true` runs sequentially

**Lines 140-155**

When broadcasting with wait, each agent is awaited one at a time. This could be parallelized with `Promise.allSettled` for much better performance:

```typescript
if (opts.waitForResponse) {
  const promises = teamAgents
    .filter(e => e.status !== "shutdown" && e.status !== "running")
    .map(entry => runAndWait(entry, opts.prompt));
  results.push(...await Promise.all(promises));
}
```

### MEDIUM: Messaging a "failed" agent is allowed

**Lines 100-128**

`messageAgent` blocks on "running" and "shutdown" states but allows messaging an agent in "failed" state. Depending on the Codex SDK behavior, sending a message to a failed thread might throw or produce unexpected results. Consider whether failed agents should be re-spawned or explicitly reset.

### MEDIUM: `codexInstance` is never cleaned up

**Lines 17-24**

The singleton `Codex` instance is created but never disposed. If the MCP server shuts down, there's no cleanup path. Consider adding a `shutdown()` function that cleans up the Codex client.

### LOW: `agentKey` function could cause collisions

**Line 29-31**

If an agent name contains `/`, the key becomes ambiguous. For example, team `a` agent `b/c` and team `a/b` agent `c` both produce the key `a/b/c`.

---

## src/tools/team-tools.ts

### MEDIUM: `team_delete` does not verify team exists before deleting

**Lines 55-72**

The handler calls `shutdownTeamAgents` and `deleteTeam` without first checking if the team exists. This succeeds silently for non-existent teams, which could mask errors in orchestration logic.

### LOW: Inconsistent error handling pattern vs task-tools.ts

**Lines 15-27**

`team-tools.ts` inlines the error-to-response logic in each handler, while `task-tools.ts` and `agent-tools.ts` extract it into `respond()` and `errorResponse()` helpers. Should be consistent across all tool files.

---

## src/tools/task-tools.ts

### LOW: Clean and well-structured

This file follows good patterns with extracted `respond()` and `errorResponse()` helpers. The `task_get` handler properly handles the null case. No significant issues found.

---

## src/tools/agent-tools.ts

### HIGH: Agent spawn registers member even if `addMember` could fail after spawn

**Lines 62-79**

If `spawnAgent` succeeds but `addMember` throws (e.g., duplicate member name from a retry), the agent is running in memory but the error is propagated to the caller. The agent would be orphaned -- running but not registered in the team config. There is no rollback.

```typescript
// Fix: rollback agent on addMember failure
try {
  await teamStore.addMember(team_name, { name: agent_name, role, model: info.model });
} catch (memberErr) {
  // Rollback: shutdown the agent we just spawned
  agentStore.shutdownAgent(team_name, agent_name);
  throw memberErr;
}
```

### MEDIUM: `agent_spawn` does not validate `cwd` parameter

**Line 69**

The `cwd` parameter from tool input is passed directly to the Codex SDK. A malicious or careless caller could point to sensitive directories. Consider validating the path exists or restricting it.

### LOW: `agent_shutdown` swallows `removeMember` errors

**Lines 171-175**

The `catch` block is empty, which is intentional per the comment, but it swallows all errors, not just "team not found". A network error or file corruption would be silently ignored.

```typescript
// Improvement: only ignore "not found"
try {
  await teamStore.removeMember(team_name, agent_name);
} catch (err) {
  if (!(err instanceof Error) || !err.message.includes("not found")) {
    throw err;
  }
}
```

---

## src/types.ts

### LOW: `TaskData` uses `number[]` for blocks/blockedBy

Using arrays for set operations (`includes`, `push`, `filter`) is O(n). For tasks with many dependencies, a `Set<number>` would be more appropriate in-memory, though arrays are fine for JSON serialization.

### LOW: `ToolResponse` generic could enforce stricter typing

The `ToolResponse` type allows `T = unknown` default, which means error responses don't need to specify a data type. This is fine but worth noting.

---

## src/index.ts

### LOW: No error handling on server startup

**Lines 16-17**

If `server.connect(transport)` fails, the error is unhandled. Consider wrapping in try-catch or adding a `.catch()` handler.

```typescript
try {
  await server.connect(transport);
} catch (err) {
  console.error("Failed to start MCP server:", err);
  process.exit(1);
}
```

### LOW: No graceful shutdown handler

There is no `SIGTERM`/`SIGINT` handler to gracefully shut down agents and close the server. In production, this means agents could be left running when the server process is killed.

---

## tests/utils/file-utils.test.ts

### LOW: Good coverage

Tests cover the core read/write/list operations and edge cases (non-existent files/dirs, nested directories). No significant gaps.

### LOW: Missing test for malformed JSON handling

No test verifies what happens when `readJson` encounters a file with invalid JSON content.

---

## tests/stores/team-store.test.ts

### MEDIUM: Tests do not cover concurrent operations

No test verifies behavior when two `createTeam` or `addMember` calls happen concurrently (the race condition identified above).

### LOW: No test for `removeMember` on non-existent member

The test file doesn't verify behavior when removing a member that doesn't exist.

---

## tests/stores/task-store.test.ts

### MEDIUM: No test for concurrent `createTask` (duplicate ID race)

The critical race condition on `nextId` is not tested.

### LOW: No test for `createTask` with non-existent `blockedBy` IDs

There's no test verifying behavior when `blocked_by` references task IDs that don't exist.

### LOW: Good coverage otherwise

The bidirectional dependency tests and completion-unblocking test are thorough.

---

## tests/stores/agent-store.test.ts

### MEDIUM: Mock does not simulate async timing

The `MockThread.run()` resolves immediately, so the "background run" code path is never truly tested for race conditions or timing issues.

### LOW: No test for `broadcastMessage`

The broadcast functionality is untested.

### LOW: No test for messaging a "failed" agent

The edge case of messaging an agent that previously failed is not tested.

### LOW: No test for background run error handling

The `runInBackground` catch path (where agent status becomes "failed") is never exercised.

---

## Cross-Cutting Issues

### CRITICAL: No input validation on team/agent names

Team names and agent names are used directly in file paths (`getTeamDir`, `getTaskDir`) and in map keys (`agentKey`). There is zero validation on these strings anywhere in the codebase. This enables:

1. **Path traversal**: `../../etc/passwd` as a team name
2. **Key collision in agent map**: names containing `/`
3. **File system issues**: names with special characters, extremely long names, or empty strings

**Recommendation:** Add a shared validation function and apply it at the tool layer:

```typescript
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;

export function validateName(name: string, label: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid ${label}: "${name}". Must be 1-63 chars, alphanumeric/hyphens/underscores, starting with alphanumeric.`
    );
  }
}
```

### HIGH: No concurrency control across file-based stores

The team-store and task-store both use read-modify-write patterns on JSON files without any locking. Since the MCP server can receive concurrent tool calls, this is a real risk. Consider:
1. An in-memory mutex per team/task
2. File-level advisory locks
3. Moving to a database (SQLite) for ACID guarantees

### MEDIUM: No tool tests

There are no tests for the MCP tool registration layer (`src/tools/*.ts`). While the store tests cover business logic, the tool handlers contain their own logic (e.g., the spawn-then-register sequence in `agent_spawn`, the shutdown-then-delete sequence in `team_delete`) that is untested.

---

## Summary

| Severity | Count |
|----------|-------|
| CRITICAL | 4 |
| HIGH | 7 |
| MEDIUM | 11 |
| LOW | 16 |

### Top 5 Issues to Fix Before Release

1. **Unhandled promise rejection in `runInBackground`** -- Will crash the process in production
2. **`writeJson` is not atomic** -- Data corruption risk on process crash
3. **Race condition on `nextId`** -- Duplicate task IDs under concurrent load
4. **No input validation on names** -- Path traversal security vulnerability
5. **Agent spawn lacks rollback** -- Orphaned agents on `addMember` failure
