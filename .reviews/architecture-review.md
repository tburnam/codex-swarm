# Architecture Review: codex-swarm

**Reviewer**: Architect Agent
**Date**: 2026-02-09
**Scope**: All source files in `src/`
**Codebase size**: 9 source files, ~550 lines of application code

---

## Executive Summary

codex-swarm is a well-structured MCP server that provides swarm orchestration of OpenAI Codex agents. The codebase is lean, the separation into three stores (team, task, agent) is clean, and the tool surface is appropriately scoped. The architecture has strong foundations but has several issues that range from correctness bugs to design gaps that would affect production reliability and nested-swarm scenarios.

---

## 1. What Works Well

### Clean Layering
The three-layer architecture is sound:
- **Types** (`types.ts`) -- shared type definitions, zero runtime cost
- **Stores** (`stores/`) -- data access layer, one per domain
- **Tools** (`tools/`) -- MCP tool registration, thin wrappers over stores

This separation means each tool handler is ~15 lines of glue. The stores own all business logic. Good.

### Right Storage Split
- **Teams and tasks on filesystem** -- survives process restarts, enables external inspection
- **Agents in-memory** -- correct because Codex `Thread` objects cannot be serialized; ephemeral by nature

### Minimal Dependencies
Only 3 production deps: `@modelcontextprotocol/sdk`, `@openai/codex-sdk`, `zod`. No unnecessary abstractions. The `file-utils.ts` utility is under 70 lines. This is the right level of minimalism for core rudiments.

### Bidirectional Task Dependencies
The task store maintains `blocks`/`blockedBy` symmetry automatically. When a task is completed, it removes itself from all other tasks' `blockedBy` lists. This is a thoughtful detail that enables dependency-aware orchestration.

### Singleton Codex Instance
`agent-store.ts:17-24` -- sharing a single `Codex` instance across all agents avoids redundant API client initialization. Clean.

---

## 2. Critical Issues

### 2.1 Broken Atomic Write in `file-utils.ts`

**File**: `src/utils/file-utils.ts:31-38`

```typescript
export async function writeJson<T>(filePath: string, data: T): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = filePath + ".tmp";
  await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  // Atomic rename via overwrite
  await writeFile(filePath, JSON.stringify(data, null, 2), "utf-8");
  await rm(tmpPath, { force: true });
}
```

**Problem**: The comment says "atomic rename via overwrite" but this is **not** an atomic rename. It writes to `.tmp`, then writes again to the real path -- two full writes, no `rename()`. If the process crashes between the two `writeFile` calls, you get a corrupt or stale file. The `.tmp` file is never actually used for the rename.

**Fix**: Use `fs.rename()` which is atomic on POSIX:
```typescript
await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
await rename(tmpPath, filePath);
```

**Priority**: CRITICAL -- data corruption risk under crash or concurrent access.

### 2.2 Race Condition in Task ID Counter

**File**: `src/stores/task-store.ts:18-26`

```typescript
async function nextId(teamName: string): Promise<number> {
  const counter = (await readJson<TaskCounter>(counterPath(teamName))) ?? { nextId: 1 };
  const id = counter.nextId;
  counter.nextId = id + 1;
  await writeJson(counterPath(teamName), counter);
  return id;
}
```

**Problem**: Two concurrent `createTask` calls can read the same counter value before either writes back, producing duplicate IDs. In a swarm scenario where the orchestrator spawns multiple agents that create tasks simultaneously, this is a real risk.

**Fix**: Use a file-based lock (e.g., `proper-lockfile`) or switch to an in-memory counter with periodic flush. Since this is a single-process MCP server, an in-memory counter with lazy init from disk would be simplest and race-free:

```typescript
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
```

**Priority**: CRITICAL -- duplicate task IDs under concurrent agent operations.

### 2.3 Completion Cascade Reads All Tasks

**File**: `src/stores/task-store.ts:147-159`

When marking a task as completed, the code reads **every** task file to remove the completed task from `blockedBy` lists:

```typescript
if (updates.status === "completed") {
  const allFiles = await listJsonFiles(getTaskDir(teamName));
  for (const file of allFiles) {
    const other = await readJson<TaskData>(...);
    // ...
  }
}
```

**Problem**: This is O(N) file reads on every completion. With 100 tasks, that's 100 file reads + writes. The task already knows which tasks it blocks via its `blocks` array -- use that instead.

**Fix**:
```typescript
if (updates.status === "completed") {
  for (const blockedId of task.blocks) {
    const blocked = await readJson<TaskData>(taskPath(teamName, blockedId));
    if (blocked) {
      blocked.blockedBy = blocked.blockedBy.filter((id) => id !== taskId);
      blocked.updatedAt = now;
      await writeJson(taskPath(teamName, blockedId), blocked);
    }
  }
}
```

This is O(K) where K is the number of tasks this task blocks (typically 0-3), not O(N) total tasks.

**Priority**: CRITICAL -- performance degrades linearly with task count; fundamentally unnecessary.

---

## 3. Important Design Issues

### 3.1 No Agent-to-Agent Communication

**Problem**: Agents can only receive messages from the orchestrator via `agent_message`. There is no mechanism for agents to message each other directly. In nested swarm scenarios, a sub-team lead agent cannot coordinate with peer agents on the parent team.

**Recommendation**: This is acceptable for v0.1 if agents communicate indirectly through tasks (read/write task status). Consider adding `agent_relay` for v0.2 that routes a message from one agent through the MCP server to another.

**Priority**: HIGH -- limits swarm coordination patterns.

### 3.2 Broadcast is Sequential

**File**: `src/stores/agent-store.ts:141-154`

```typescript
for (const entry of teamAgents) {
  if (opts.waitForResponse) {
    results.push(await runAndWait(entry, opts.prompt));
  } else {
    runInBackground(entry, opts.prompt);
    results.push(toInfo(entry));
  }
}
```

When `waitForResponse` is true, agents are messaged sequentially. With 5 agents each taking 30s, that's 2.5 minutes of serial waiting.

**Fix**: Use `Promise.all` for the wait case:
```typescript
if (opts.waitForResponse) {
  results = await Promise.all(
    teamAgents
      .filter(e => e.status !== "shutdown" && e.status !== "running")
      .map(e => runAndWait(e, opts.prompt))
  );
}
```

**Priority**: HIGH -- directly impacts latency of coordinated operations.

### 3.3 No Thread Cleanup / Resource Lifecycle

**Problem**: When an agent is shut down (`agent-store.ts:174-186`), the code sets `status = "shutdown"` and deletes from the map, but there is no `thread.close()` or equivalent cleanup. The Codex SDK `Thread` object likely holds HTTP connections or other resources.

Additionally, there's no mechanism to recover from a failed agent -- once an agent is in `"failed"` state, it stays there. The only option is to shut down and respawn.

**Recommendation**:
1. Call any cleanup method on `Thread` during shutdown
2. Add an `agent_restart` tool or auto-recovery in `messageAgent` that resets the thread if in `"failed"` state

**Priority**: HIGH -- resource leak over long-running sessions.

### 3.4 Missing Team Existence Validation in Task Tools

**File**: `src/tools/task-tools.ts`

None of the task tools verify that the team exists before operating. `agent_spawn` does this check (`agent-tools.ts:57-59`), but `task_create`, `task_update`, `task_list`, and `task_get` do not. A typo in the team name silently creates orphaned task directories.

**Fix**: Add a team existence check in the task store or at the tool layer, consistent with how `agent_spawn` handles it.

**Priority**: MEDIUM -- silent failures with typos.

---

## 4. Design Observations

### 4.1 Nested Swarm Support

The architecture implicitly supports nested swarms: a spawned Codex agent can itself connect to this MCP server and call `team_create` + `agent_spawn`. The flat filesystem layout (`~/.codex-swarm/teams/<name>`, `~/.codex-swarm/tasks/<name>`) naturally namespaces by team. This is elegant.

**Gap**: There is no concept of team hierarchy or parent-child relationships. A sub-team's agents have no awareness that they were spawned by a parent team. Consider adding an optional `parent_team` field to `TeamConfig` for traceability in recursive swarms.

### 4.2 Input Types in `types.ts` Are Unused

**File**: `src/types.ts:54-125`

The interfaces `TeamCreateInput`, `TeamDeleteInput`, `AgentSpawnInput`, `AgentMessageInput`, etc. are defined but never imported or used anywhere. The tool handlers use inline Zod schemas and destructure the validated objects directly. These dead types add noise.

**Recommendation**: Remove the unused input interfaces. The Zod schemas in the tool files are the single source of truth for input shape.

**Priority**: LOW -- cleanup, no functional impact.

### 4.3 Inconsistent Error Handling Patterns

`team-tools.ts` uses inline try/catch with manual `ToolResponse` construction in every handler. `task-tools.ts` and `agent-tools.ts` extract `respond()` and `errorResponse()` helpers. The helpers should be shared across all tool files.

**Fix**: Move `respond()` and `errorResponse()` to a shared `src/utils/tool-response.ts` and use consistently.

**Priority**: LOW -- consistency improvement.

### 4.4 `listTasks` Reads Counter File

**File**: `src/stores/task-store.ts:77` via `src/utils/file-utils.ts:60`

`listJsonFiles` excludes `counter.json`, which is correct. But the filter is a string match, meaning if anyone creates a task with a non-numeric filename, it would be picked up. This is fine given that task creation always uses numeric IDs, but the coupling is implicit.

**Priority**: LOW -- fragile but unlikely to break.

---

## 5. API Surface Assessment

### Current Tools (11 total)
| Tool | Purpose | Assessment |
|------|---------|------------|
| `team_create` | Create team | Good |
| `team_list` | List teams | Good |
| `team_delete` | Delete team + agents + tasks | Good |
| `agent_spawn` | Create agent with instructions | Good |
| `agent_message` | Send prompt to agent | Good |
| `agent_broadcast` | Message all agents | Good |
| `agent_status` | Check agent status | Good |
| `agent_shutdown` | Stop agent | Good |
| `task_create` | Create task | Good |
| `task_update` | Update task | Good |
| `task_list` | List tasks (with filter) | Good |
| `task_get` | Get task details | Good -- but missing `task_delete` |

### Missing Tools
1. **`task_delete`** -- No way to remove a task. Must also clean up `blocks`/`blockedBy` references in other tasks.
2. **`team_get`** -- Can list all teams but no way to get a single team's config. Low priority since `team_list` returns full configs.
3. **`agent_list`** -- `agent_status` without an `agent_name` returns all agents, so this is implicitly covered. Consider renaming or documenting this dual behavior more clearly.

### Redundancies
None. The tool set is tight.

---

## 6. Priority Summary

| # | Issue | Priority | Effort |
|---|-------|----------|--------|
| 1 | Fix `writeJson` to use actual atomic rename | CRITICAL | Small |
| 2 | Fix task counter race condition | CRITICAL | Small |
| 3 | Use `task.blocks` for completion cascade | CRITICAL | Small |
| 4 | Parallelize broadcast with `wait_for_response` | HIGH | Small |
| 5 | Add thread cleanup on agent shutdown | HIGH | Small |
| 6 | Add team existence check in task tools | MEDIUM | Small |
| 7 | Add `task_delete` tool | MEDIUM | Medium |
| 8 | Remove unused input types from `types.ts` | LOW | Small |
| 9 | Share `respond`/`errorResponse` helpers | LOW | Small |
| 10 | Add optional `parent_team` for nested swarm tracing | LOW | Small |

---

## 7. Conclusion

The architecture is fundamentally sound. The three-store separation is the right abstraction, the filesystem + in-memory split is justified, and the MCP tool surface is appropriately scoped for an orchestration primitive. The codebase is impressively lean at ~550 lines.

The three critical issues (broken atomic write, counter race, O(N) completion cascade) are all small fixes with high impact. The high-priority items (parallel broadcast, thread cleanup, team validation) are similarly straightforward. None require architectural changes -- they are refinements within the existing structure.

For nested swarm support, the architecture is already naturally recursive. The main gap is observability: there's no way to trace which team spawned which sub-team. Adding `parent_team` metadata would close this gap without adding complexity.

Overall assessment: **Strong foundation, needs targeted fixes before production use.**
