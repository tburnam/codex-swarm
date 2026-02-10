# Enhancement Proposals for codex-swarm

**Date:** 2026-02-09
**Reviewer:** Enhancer Agent
**Scope:** All source files in `src/`

---

## Proposals Ranked by Impact

### 1. Circular Dependency Detection in Task System

**Impact: Critical** | **Effort: Low**
**Files:** `src/stores/task-store.ts` (lines 91-163), `src/tools/task-tools.ts` (lines 49-95)

**Problem:** The `updateTask` function allows `addBlocks` and `addBlockedBy` mutations without checking whether they introduce cycles. A cycle (e.g., Task 1 blocks Task 2, Task 2 blocks Task 1) would permanently deadlock both tasks -- nothing can ever unblock them.

**Current behavior:** Dependencies are stored bidirectionally and unblocking only happens on `completed` status (lines 147-158 of `task-store.ts`). No validation occurs at write time.

**Proposal:** Before persisting any new dependency edge, run a depth-first traversal from the target task following the `blockedBy` chain. If the traversal reaches the source task, reject the mutation with a descriptive error.

```
function detectCycle(teamName, fromId, toId): Promise<boolean>
  // Walk blockedBy chain from toId; return true if fromId is reachable
```

**Trade-offs:**
- (+) Prevents silent deadlocks that would be difficult to diagnose
- (+) Low implementation cost -- a single DFS over the task graph
- (-) Adds an O(n) scan per dependency mutation; acceptable for typical team sizes (<100 tasks)
- (-) Requires loading multiple task files; could batch-read for performance

---

### 2. Agent Auto-Recovery and Restart Capability

**Impact: High** | **Effort: Medium**
**Files:** `src/stores/agent-store.ts` (lines 229-246)

**Problem:** When an agent enters the `failed` state (line 241), it is permanently stuck. The only options are to shut it down and spawn a new one, losing the entire thread context. There is no retry mechanism and no way to resume.

**Current behavior:** `runInBackground` catches errors and sets `status = "failed"` but then re-throws into the void (line 244: `throw err`). The re-thrown promise rejection is unhandled.

**Proposal:**
1. Add a `restartAgent` function that resets a failed agent to `idle` and optionally re-sends the last prompt.
2. Add configurable retry logic with exponential backoff (max 3 retries) to `runInBackground`.
3. Remove the `throw err` on line 244 -- re-throwing inside a `.catch()` on a fire-and-forget promise creates an unhandled rejection.

**Trade-offs:**
- (+) Agents can recover from transient API errors without losing thread context
- (+) Fixes an actual bug (unhandled promise rejection)
- (-) Retry logic adds complexity; needs careful max-retry limits to avoid infinite loops
- (-) Some failures are non-recoverable (auth errors); need error classification

---

### 3. Inter-Agent Communication via Message Passing

**Impact: High** | **Effort: Medium**
**Files:** `src/stores/agent-store.ts`, new tool in `src/tools/agent-tools.ts`

**Problem:** Agents currently have no way to communicate with each other. All communication is hub-and-spoke through the MCP client. If Agent A produces output that Agent B needs, the orchestrator must manually relay it.

**Current behavior:** `agent_message` sends a prompt from the MCP client to a single agent. There is no agent-to-agent channel.

**Proposal:** Add an `agent_relay` tool that sends one agent's `lastResponse` (or a custom message) to another agent in the same team.

```
agent_relay:
  team_name: string
  from_agent: string    // source agent (reads lastResponse)
  to_agent: string      // destination agent
  message?: string      // optional override (instead of lastResponse)
  wait_for_response?: boolean
```

This keeps the orchestrator in control (no autonomous agent-to-agent chatter) while eliminating manual copy-paste of responses.

**Trade-offs:**
- (+) Dramatically simplifies multi-agent workflows where output chains between agents
- (+) Keeps orchestrator as gatekeeper -- no unsupervised agent-to-agent loops
- (-) Adds a new tool surface; need to handle cases where source agent has no response yet
- (-) Could be extended to a full mailbox/queue pattern later, but the simple relay is sufficient for v1

---

### 4. Task Completion Notifications and Cascading Status Updates

**Impact: High** | **Effort: Medium**
**Files:** `src/stores/task-store.ts` (lines 146-159)

**Problem:** When a task completes, its dependents are unblocked (their `blockedBy` arrays are pruned), but nothing notifies the agents assigned to those newly-unblocked tasks. The orchestrator must poll `task_list` to discover that blocked tasks are now actionable.

**Current behavior:** The completion handler (lines 147-158) iterates all tasks and removes the completed task from `blockedBy` arrays. No return value or side-effect signals which tasks were unblocked.

**Proposal:**
1. Return the list of newly-unblocked task IDs from `updateTask` when a task is completed.
2. Add an optional callback/event mechanism so the tool layer can surface "Tasks #X, #Y are now unblocked" in the response.
3. Consider auto-transitioning newly-unblocked tasks from `pending` to a "ready" state (or add a computed `isReady` field based on `blockedBy.length === 0`).

```
// Return type change:
interface TaskUpdateResult {
  task: TaskData;
  unblockedTaskIds: number[];  // NEW: tasks whose blockedBy became empty
}
```

**Trade-offs:**
- (+) Orchestrator immediately knows which tasks are actionable without polling
- (+) Enables future push-based notifications to assigned agents
- (-) Changes the return type of `updateTask`, requiring updates to the tool layer
- (-) Adding a "ready" status would change the `TaskStatus` union and existing consumers

---

### 5. Structured Root Prompt / Base Instructions System

**Impact: Medium** | **Effort: Medium**
**Files:** `src/stores/agent-store.ts` (lines 87-90), `src/tools/agent-tools.ts` (lines 27-28)

**Problem:** The `base_instructions` parameter is a raw string concatenated with `initial_prompt` using a naive `\n\n---\n\n` separator. There is no structured way to inject team context, task assignments, or shared conventions.

**Current behavior:** Line 88-89 of `agent-store.ts`: `const combinedPrompt = opts.initialPrompt ? \`${opts.baseInstructions}\n\n---\n\n${opts.initialPrompt}\` : opts.baseInstructions;`

**Proposal:** Introduce a structured prompt builder that composes sections:

1. **Team context block** -- auto-injected from team config (team name, description, member roster)
2. **Role block** -- the agent's role and any role-specific instructions
3. **Task block** -- if the agent has assigned tasks, include their subjects and descriptions
4. **Custom instructions block** -- the raw `base_instructions` from the caller
5. **Initial prompt** -- the actionable request

This would be assembled automatically during `spawnAgent` so callers don't need to manually build context strings.

**Trade-offs:**
- (+) Agents get consistent, rich context about their team without manual prompt engineering
- (+) Task assignments can be auto-injected, reducing orchestrator overhead
- (-) More opinionated -- some users may want full control over the prompt
- (-) Auto-injection of team/task context increases token usage per agent turn

---

### 6. Broadcast Queuing for Running Agents

**Impact: Medium** | **Effort: Low**
**Files:** `src/stores/agent-store.ts` (lines 130-155)

**Problem:** The `broadcastMessage` function silently skips agents that are currently `running` (line 143-144). The message is lost entirely -- it is not queued or retried.

**Current behavior:**
```typescript
if (entry.status === "running") {
  results.push(toInfo(entry));
  continue;  // Message dropped
}
```

**Proposal:** Add a per-agent message queue. When an agent is `running`, enqueue the broadcast message. When the agent transitions back to `idle` (in `runInBackground`'s `.then()` handler), drain the queue by sending the next pending message.

```
interface AgentEntry {
  // ... existing fields
  pendingMessages: string[];  // NEW: queued prompts
}
```

**Trade-offs:**
- (+) No messages are silently lost during broadcasts
- (+) Simple FIFO queue is easy to implement and reason about
- (-) Queue can grow unbounded if agent stays in `running` state; need max queue size
- (-) Queued messages may be stale by the time they are delivered

---

### 7. Atomic File Writes (Fix Current Bug)

**Impact: Medium** | **Effort: Low**
**Files:** `src/utils/file-utils.ts` (lines 31-39)

**Problem:** The `writeJson` function intends to do an atomic write via a temp file, but the implementation is broken. It writes to both `tmpPath` AND `filePath` with `writeFile`, then removes `tmpPath`. The `writeFile` call on line 36 is not an atomic rename -- it is a second full write. A crash between lines 34 and 36 could leave corrupted data. Also, if the second write fails, both the original and tmp file may be in an inconsistent state.

**Current behavior:**
```typescript
await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");  // line 34
await writeFile(filePath, JSON.stringify(data, null, 2), "utf-8"); // line 36 (NOT a rename!)
await rm(tmpPath, { force: true });                                 // line 38
```

**Proposal:** Replace the second `writeFile` with `rename(tmpPath, filePath)` from `node:fs/promises`. On most filesystems, `rename` within the same directory is atomic.

```typescript
import { rename } from "node:fs/promises";
await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
await rename(tmpPath, filePath);
```

**Trade-offs:**
- (+) Actually achieves the stated goal of atomic writes
- (+) Prevents data corruption on crashes
- (+) Simpler code (removes the cleanup step)
- (-) `rename` is not atomic across filesystem boundaries, but since tmp and target are in the same directory, this is not an issue here

---

### 8. Task Deletion and Cancellation

**Impact: Medium** | **Effort: Low**
**Files:** `src/types.ts` (line 20), `src/stores/task-store.ts`, `src/tools/task-tools.ts`

**Problem:** There is no way to delete or cancel a task. The only terminal state is `completed`. If a task is created by mistake or becomes irrelevant, it remains in the list forever. There is also no way to remove dependency edges.

**Current behavior:** `TaskStatus` is `"pending" | "in_progress" | "completed"`. No delete operation exists.

**Proposal:**
1. Add `"cancelled"` to the `TaskStatus` union.
2. Cancelling a task should unblock dependents (same as completing).
3. Add a `task_delete` tool that removes the task file and cleans up all dependency references.
4. Add `remove_blocks` / `remove_blocked_by` fields to `TaskUpdateInput` to allow removing specific dependency edges.

**Trade-offs:**
- (+) Essential for real-world workflow management
- (+) Cancellation with unblocking prevents orphaned blocked tasks
- (-) Delete is destructive and non-reversible; may want soft-delete instead
- (-) Removing dependency edges adds complexity to the bidirectional sync logic

---

### 9. Agent Status History and Observability

**Impact: Medium** | **Effort: Medium**
**Files:** `src/stores/agent-store.ts`, `src/types.ts`

**Problem:** Agent state is entirely in-memory with no history. When an agent transitions through `idle -> running -> failed -> idle`, all intermediate states and error details are lost. The `lastResponse` field only stores the most recent response.

**Current behavior:** `AgentInfo` has `status`, `lastResponse`, and `error` -- all current-state-only.

**Proposal:** Add a status history log to each agent entry:

```typescript
interface AgentEvent {
  timestamp: string;
  status: AgentStatus;
  promptSnippet?: string;  // first 200 chars of prompt
  responseSnippet?: string; // first 200 chars of response
  error?: string;
}

interface AgentEntry {
  // ... existing fields
  history: AgentEvent[];  // NEW: append-only log, capped at N entries
}
```

Expose via an `agent_history` tool or include in `agent_status` output.

**Trade-offs:**
- (+) Critical for debugging multi-agent workflows
- (+) Enables post-mortem analysis of failed runs
- (-) Memory growth -- need to cap history size (e.g., last 50 events per agent)
- (-) Storing prompt/response snippets may have privacy implications; make optional

---

### 10. Validation of Dependency Target Existence

**Impact: Low** | **Effort: Low**
**Files:** `src/stores/task-store.ts` (lines 51-59, 117-143)

**Problem:** When creating a task with `blockedBy` or updating with `addBlocks`/`addBlockedBy`, the referenced task IDs are not validated for existence. If a non-existent ID is referenced, the `readJson` call returns `null` and the code silently skips the update (e.g., line 54: `if (dep && !dep.blocks.includes(id))`). The new task ends up with a `blockedBy` reference to a non-existent task, which can never be resolved.

**Proposal:** Validate that all referenced task IDs exist before persisting. Throw an error if any ID refers to a non-existent task.

**Trade-offs:**
- (+) Prevents phantom dependencies that permanently block tasks
- (+) Fail-fast gives clear feedback to the orchestrator
- (-) Adds an extra read per dependency; negligible cost
- (-) Strictness may be unwanted if tasks are being created in parallel (race condition)

---

### 11. Team-Scoped Codex Configuration

**Impact: Low** | **Effort: Low**
**Files:** `src/stores/agent-store.ts` (lines 17-24)

**Problem:** The Codex SDK instance is a process-wide singleton with no configuration. All agents share the same instance with default settings. There is no way to configure API keys, base URLs, or rate limits per team.

**Current behavior:** `getCodex()` returns a single `new Codex()` with no arguments.

**Proposal:** Allow team-level Codex configuration stored in the team config. When spawning an agent, use the team's config to create or select a Codex instance. Cache instances per unique config fingerprint.

**Trade-offs:**
- (+) Enables multi-tenant scenarios (different API keys per team)
- (+) Allows rate limit isolation between teams
- (-) Multiple Codex instances increase resource usage
- (-) Config management complexity; need secure storage for API keys

---

### 12. Graceful Shutdown with In-Flight Work Draining

**Impact: Low** | **Effort: Medium**
**Files:** `src/stores/agent-store.ts` (lines 174-186)

**Problem:** `shutdownAgent` immediately sets status to `shutdown` and deletes the agent entry, even if the agent has an in-flight `runPromise`. The running Codex thread is abandoned, and the promise result is lost.

**Current behavior:** Line 182-184: Sets `status = "shutdown"`, nulls `runPromise`, deletes from map. No await on the running promise.

**Proposal:**
1. Add a `graceful` option to `shutdownAgent` that awaits `runPromise` before shutting down.
2. Add a timeout parameter -- if the in-flight work doesn't complete within N seconds, force shutdown.
3. Consider a `"shutting_down"` transitional status so status queries reflect the draining state.

**Trade-offs:**
- (+) Prevents lost work from in-flight operations
- (+) Graceful shutdown is expected behavior in production systems
- (-) Blocking on shutdown could delay team deletion
- (-) Adds state machine complexity

---

## Summary Matrix

| # | Proposal | Impact | Effort | Priority |
|---|---------|--------|--------|----------|
| 1 | Circular dependency detection | Critical | Low | P0 |
| 2 | Agent auto-recovery / restart | High | Medium | P0 |
| 3 | Inter-agent message relay | High | Medium | P1 |
| 4 | Task completion notifications | High | Medium | P1 |
| 5 | Structured root prompt builder | Medium | Medium | P1 |
| 6 | Broadcast queuing | Medium | Low | P1 |
| 7 | Fix atomic file writes (bug) | Medium | Low | P0 |
| 8 | Task deletion / cancellation | Medium | Low | P1 |
| 9 | Agent status history | Medium | Medium | P2 |
| 10 | Dependency target validation | Low | Low | P1 |
| 11 | Team-scoped Codex config | Low | Low | P2 |
| 12 | Graceful agent shutdown | Low | Medium | P2 |

**P0 = Must-fix before production release:** Items 1, 2 (unhandled rejection bug), and 7 (broken atomic writes).
**P1 = High-value enhancements for v1.0.**
**P2 = Nice-to-have for future iterations.**
