# codex-swarm

An MCP server for orchestrating teams of [OpenAI Codex](https://platform.openai.com/docs/guides/codex) agents. Spawn multiple agents, organize them into teams, assign tasks with dependency tracking, and coordinate their work -- all through the [Model Context Protocol](https://modelcontextprotocol.io/).

Compatible with any MCP client including **Codex CLI** and **Claude Code**.

## How It Works

codex-swarm acts as a coordination layer between an MCP client (the orchestrator) and one or more Codex SDK agents. The orchestrator creates teams, spawns agents with specific roles and instructions, creates tasks with dependency graphs, and messages agents to drive work forward.

```
MCP Client (Codex CLI / Claude Code)
  |
  |-- MCP Protocol (stdio) -->  codex-swarm server
  |                               |-- Team Store    (filesystem: ~/.codex-swarm/teams/)
  |                               |-- Task Store    (filesystem: ~/.codex-swarm/tasks/)
  |                               '-- Agent Store   (in-memory Codex SDK threads)
  |                                     |
  |                                     |-> Codex Agent "alice" (gpt-5-codex)
  |                                     |-> Codex Agent "bob"   (gpt-5-codex)
  |                                     '-> Codex Agent "carol" (o4-mini)
```

**Storage model:**

- **Teams** and **tasks** are persisted as JSON files under `~/.codex-swarm/` (configurable via `CODEX_SWARM_DATA_DIR`). This survives process restarts and allows external inspection.
- **Agents** are in-memory Codex SDK `Thread` objects. They live as long as the MCP server process and cannot be serialized. Restarting the server loses all agent state.
- A singleton `Codex` client instance is shared across all agents, inheriting `OPENAI_API_KEY` from the environment.

## Installation

```bash
git clone <repo-url>
cd codex-swarm
npm install
npm run build
```

**Requirements:** Node.js 18+, an `OPENAI_API_KEY` environment variable.

**Dependencies:** `@modelcontextprotocol/sdk`, `@openai/codex-sdk`, `zod` -- nothing else.

## Configuration

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.codex-swarm]
command = "node"
args = ["/absolute/path/to/codex-swarm/dist/index.js"]
```

No `env` block is needed -- the MCP server inherits `OPENAI_API_KEY` from the parent Codex process.

### Claude Code

Add to your project's `.mcp.json` or global `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "codex-swarm": {
      "command": "node",
      "args": ["/absolute/path/to/codex-swarm/dist/index.js"]
    }
  }
}
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_API_KEY` | _(required)_ | OpenAI API key, inherited from the parent process |
| `CODEX_SWARM_DATA_DIR` | `~/.codex-swarm` | Root directory for persisted team and task data |
| `CODEX_SWARM_DEFAULT_MODEL` | `gpt-5-codex` | Default model for spawned agents |
| `CODEX_SWARM_EXEC_TIMEOUT_MS` | `300000` (5 min) | Default max execution time per prompt before abort |
| `CODEX_SWARM_MAX_RUN_TIMEOUT_MS` | `3600000` (1 hour) | Upper bound for per-agent/per-message `max_run_ms` |
| `CODEX_SWARM_AUTO_RECOVERY` | `true` | Enable server-side automatic retries for retryable failures |
| `CODEX_SWARM_MAX_RETRIES` | `3` | Default automatic retries after a failed attempt |
| `CODEX_SWARM_RETRY_BACKOFF_MS` | `5000` | Default retry backoff base in ms (exponential + jitter) |
| `CODEX_SWARM_SUPERVISOR_POLL_MS` | `2000` | Supervisor loop polling interval for scheduled retries |
| `CODEX_SWARM_COMMAND_TIMEOUT_MS` | `30000` | Max time a single tracked activity can run before stuck-abort |
| `CODEX_SWARM_STUCK_CHECK_INTERVAL_MS` | `5000` | Poll interval for stuck-command detection |

## Usage

### Basic Workflow

```
1. Create a team
   team_create(team_name: "backend", description: "API migration project")

2. Spawn agents with roles and instructions
   agent_spawn(
     team_name: "backend",
     agent_name: "alice",
     role: "api-dev",
     base_instructions: "You are a senior backend engineer. Follow REST conventions."
   )
   -- Returns immediately. Alice stays idle until messaged.

3. Message agents to drive work
   agent_message(team_name: "backend", agent_name: "alice", prompt: "Review the current API structure in /src/api")
   -- Returns immediately. Poll with agent_status or wait with agent_wait_for.

4. Poll for completion
   agent_status(team_name: "backend", agent_name: "alice")
   -- Returns instantly. Check status: "running" → still working, "idle" → done.
   -- Read lastResponse for the agent's output when idle.

5. Create tasks with dependencies
   task_create(team_name: "backend", subject: "Migrate /users endpoint", description: "...", owner: "alice")
   task_create(team_name: "backend", subject: "Update API tests", description: "...", blocked_by: [1])

6. Update task status as work completes
   task_update(team_name: "backend", task_id: 1, status: "completed")
   -- Task #2 is automatically unblocked

7. Clean up
   agent_shutdown(team_name: "backend", agent_name: "alice")
   team_delete(team_name: "backend")
```

### Asynchronous Agents

Agent execution is async-only:
- `agent_spawn`, `agent_message`, and `agent_broadcast` return immediately.
- Use `agent_status`, `agent_wait_for`, `agent_wait_all`, and `agent_get_result` to track completion and fetch results.

#### Recommended Pattern

For any non-trivial work, use the fire-and-forget pattern:

```
# 1. Spawn idle agents (no initial_prompt)
agent_spawn(team, agent, role, base_instructions)

# 2. Send work (returns immediately, agent runs in background)
agent_message(team, agent, prompt)

# 3. Check on agent (returns instantly with current state)
agent_status(team, agent)                  # returns AgentInfo

# 4. Optional: block until one named dependency finishes
agent_wait_for(team, agent)

# 5. Optional: phase barrier for all agents in team
agent_wait_all(team)

# 6. Read result when status === "idle"
#    - lastResponse: the agent's output
#    - error: populated if status === "failed"
#    - currentActivity: what the agent is doing right now (while "running")
#    - pendingMessages: queued work count
```

`agent_status` is a read-only snapshot of in-memory state -- it always returns instantly. Runtime limits are configurable per agent/message via `max_run_ms` (bounded by server settings).

### Task Dependencies

Tasks support `blocks` / `blockedBy` relationships. When a task is marked `completed`, all tasks in its dependency graph that were waiting on it are automatically unblocked (removed from their `blockedBy` lists). Dependencies are maintained bidirectionally.

```
task_create(team_name: "t", subject: "Design schema", description: "...")          --> Task #1
task_create(team_name: "t", subject: "Implement models", description: "...", blocked_by: [1])  --> Task #2
task_create(team_name: "t", subject: "Write tests", description: "...", blocked_by: [2])       --> Task #3

task_update(team_name: "t", task_id: 1, status: "completed")
-- Task #2 is now unblocked and ready to start
```

You can also add dependencies after creation with `task_update` using `add_blocks` and `add_blocked_by`.

## API Reference

All tools return JSON responses with the shape `{ success: true, data: ... }` or `{ success: false, error: "..." }`.

### Team Tools

#### `team_create`

Create a new team for coordinating agents.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Unique team name |
| `description` | string | yes | Team purpose/description |

**Returns:** `TeamConfig` -- the created team with name, description, creation timestamp, and empty members list.

#### `team_list`

List all existing teams. Takes no parameters.

**Returns:** `TeamConfig[]` -- array of all team configurations with their current member rosters.

#### `team_delete`

Delete a team, shut down all its agents, and remove all its tasks.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to delete |

**Returns:** `{ shutdownAgents: number }` -- count of agents that were shut down.

---

### Agent Tools

#### `agent_spawn`

Spawn a new Codex agent with custom instructions and configuration. The agent is registered as a member of the specified team.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team to add the agent to (must exist) |
| `agent_name` | string | yes | | Unique name within the team |
| `role` | string | yes | | Role description (e.g., `"frontend-dev"`, `"tester"`) |
| `base_instructions` | string | yes | | System-level instructions for the agent |
| `model` | string | no | `gpt-5-codex` | Codex model to use |
| `cwd` | string | no | server cwd | Working directory for the agent |
| `sandbox` | enum | no | `workspace-write` | `read-only`, `workspace-write`, or `danger-full-access` |
| `approval_policy` | enum | no | `never` | `never`, `on-request`, `on-failure`, or `untrusted` |
| `additional_directories` | string[] | no | | Additional directories the agent can access |
| `network_access_enabled` | boolean | no | inherited | Sandbox network access override |
| `web_search_mode` | enum | no | inherited | `disabled`, `cached`, or `live` |
| `inherit_parent_context` | boolean | no | `true` | Inherit missing execution settings from parent context |
| `parent_context` | object | no | | Optional parent context override payload |
| `initial_prompt` | string | no | | Prompt to send immediately after spawning |
| `max_run_ms` | number | no | inherited default | Per-agent runtime cap per prompt |
| `auto_restart` | boolean | no | `true` | Enable automatic retries for retryable failures |
| `max_retries` | number | no | `3` | Automatic retries after first failure |
| `retry_backoff_ms` | number | no | `5000` | Base retry backoff (exponential + jitter) |

**Returns:** `AgentInfo` -- agent name, team, role, model, status, last response, and error (if any).

If `initial_prompt` is omitted, the spawned agent remains `idle` until `agent_message` is called.

#### `agent_message`

Send a prompt to a specific agent, resuming its thread.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team the agent belongs to |
| `agent_name` | string | yes | | Agent to message |
| `prompt` | string | yes | | Message/prompt to send |
| `max_run_ms` | number | no | agent default | Per-message runtime override |

**Returns:** `AgentInfo`

**Queuing:** If the agent is currently `running` or `failed`, the message is queued (up to 20 messages). Queued messages are processed sequentially once the agent is healthy. Throws if the queue is full or the agent has been `shutdown`.

#### `agent_broadcast`

Send a prompt to all agents in a team. `running`/`failed` agents receive queued work. `shutdown` agents are skipped.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team to broadcast to |
| `prompt` | string | yes | | Message to send |
| `max_run_ms` | number | no | per-agent default | Runtime override applied to each target agent |

**Returns:** `AgentInfo[]` -- status of each agent after the broadcast.

#### `agent_status`

Check the status of one or all agents in a team. When `agent_name` is omitted, returns all agents.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to check |
| `agent_name` | string | no | Specific agent (omit for all) |

**Returns:** `AgentInfo` (single agent) or `AgentInfo[]` (all agents).

Agent statuses: `idle` (ready for messages), `running` (processing a prompt), `failed` (last prompt errored), `shutdown` (terminated).
Recovery fields in `AgentInfo` include `attemptCount`, `maxRetries`, `lastFailureAt`, `nextRetryAt`, and `lastExitReason`.

#### `agent_shutdown`

Shut down an agent and remove it from the team roster.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the agent belongs to |
| `agent_name` | string | yes | Agent to shut down |

**Returns:** `AgentInfo` -- final agent state with `status: "shutdown"`.

#### `agent_restart`

Restart a `failed` or `running` agent. Running agents are force-aborted first. Optionally retries the last prompt.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team the agent belongs to |
| `agent_name` | string | yes | | Agent to restart |
| `retry_last_prompt` | boolean | no | `false` | Re-run the last prompt after restart |

**Returns:** `AgentInfo`

#### `agent_policy_update`

Update runtime and recovery policy for a live agent without respawning it.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the agent belongs to |
| `agent_name` | string | yes | Agent to update |
| `max_run_ms` | number | no | New default runtime cap per prompt |
| `auto_restart` | boolean | no | Enable/disable auto-recovery |
| `max_retries` | number | no | Number of retries after first failure |
| `retry_backoff_ms` | number | no | New backoff base in ms |

**Returns:** `AgentInfo`

#### `agent_wait`

Wait for the next terminal transition from any agent in a team.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to wait on |
| `timeout_ms` | number | no | Max wait in ms (default `300000`) |

**Returns:** `AgentInfo` -- the first agent that transitioned to `idle`, `failed`, or `shutdown`.

#### `agent_wait_for`

Wait for one specific agent to transition to terminal state.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the agent belongs to |
| `agent_name` | string | yes | Agent to wait for |
| `timeout_ms` | number | no | Max wait in ms (default `300000`) |

**Returns:** `AgentInfo` for the target agent.

#### `agent_wait_all`

Wait until all agents in a team are terminal (`idle`, `failed`, or `shutdown`).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to wait on |
| `timeout_ms` | number | no | Max wait in ms (default `300000`) |

**Returns:** Summary object with team counts and full `agents` status list.

---

### Task Tools

#### `task_create`

Create a new task with an auto-incrementing ID.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to create the task in |
| `subject` | string | yes | Brief task title |
| `description` | string | yes | Detailed task description |
| `owner` | string | no | Agent name to assign as owner |
| `blocked_by` | number[] | no | Task IDs that must complete before this task can start |

**Returns:** `TaskData` -- full task object including id, status, owner, dependencies, and timestamps.

#### `task_update`

Update a task's status, owner, content, or dependencies.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the task belongs to |
| `task_id` | number | yes | Task ID to update |
| `status` | enum | no | `pending`, `in_progress`, or `completed` |
| `owner` | string | no | New owner agent name |
| `subject` | string | no | New title |
| `description` | string | no | New description |
| `add_blocks` | number[] | no | Task IDs this task should block |
| `add_blocked_by` | number[] | no | Task IDs that should block this task |

**Returns:** `TaskData` -- updated task.

Setting `status: "completed"` triggers automatic unblocking of dependent tasks.

#### `task_list`

List tasks in a team with summary information.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to list tasks for |
| `status_filter` | enum | no | Filter: `pending`, `in_progress`, or `completed` |

**Returns:** Array of `{ id, subject, status, owner, blockedBy }` summaries, sorted by ID.

#### `task_get`

Get the full details of a specific task.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the task belongs to |
| `task_id` | number | yes | Task ID to retrieve |

**Returns:** `TaskData` -- complete task object with all fields.

## Architecture

### Source Layout

```
src/
  index.ts              -- MCP server setup and transport
  types.ts              -- Shared TypeScript interfaces (TeamConfig, TaskData, AgentInfo, etc.)
  utils/
    file-utils.ts       -- Filesystem helpers: read/write JSON, list dirs, atomic writes
  stores/
    team-store.ts       -- CRUD for teams (filesystem-backed)
    task-store.ts       -- CRUD for tasks with dependency management (filesystem-backed)
    agent-store.ts      -- Agent lifecycle: spawn, message, broadcast, shutdown (in-memory)
  tools/
    team-tools.ts       -- MCP tool registration for team operations
    task-tools.ts       -- MCP tool registration for task operations
    agent-tools.ts      -- MCP tool registration for agent operations
```

### Design Principles

- **Three-layer architecture:** Types define shape, stores own business logic, tools are thin MCP glue. Each tool handler is roughly 15 lines.
- **Right storage for each domain:** Teams and tasks go to disk (persistence, inspectability). Agents stay in memory (Codex `Thread` objects are not serializable).
- **Minimal dependencies:** Three production deps. No ORM, no framework, no abstractions beyond what the domain requires.
- **Bidirectional dependency tracking:** `blocks` and `blockedBy` are kept in sync automatically. Completing a task cascades unblocking through the graph.

### Nested Swarm Support

The architecture naturally supports nested swarms: a spawned Codex agent can itself connect to the codex-swarm MCP server and call `team_create` + `agent_spawn` to create sub-teams. The flat filesystem layout (`~/.codex-swarm/teams/<name>`, `~/.codex-swarm/tasks/<name>`) namespaces by team name, so sub-teams coexist without conflict.

## Known Limitations

This is v0.1.0. The foundation is solid but there are known issues to be aware of:

- **Task ID counter race.** The auto-increment counter uses a read-modify-write cycle on a JSON file without locking. Concurrent `task_create` calls can produce duplicate IDs.
- **No agent-to-agent messaging.** All communication is hub-and-spoke through the MCP client. Agents cannot message each other directly.
- **Agent state is in-memory.** Restarting the MCP server loses all thread state and retry schedules.
- **Queued work can stall behind terminal failures.** If retries are exhausted and no manual restart occurs, queued messages remain pending.
- **No thread cleanup on shutdown.** `agent_shutdown` does not call any cleanup method on the underlying Codex `Thread` object, which may leak resources in long-running sessions.
- **Parent-context inheritance depends on caller metadata.** `inherit_parent_context` uses metadata key `codex-swarm/parent-context`; without it, server defaults are used.

## Development

```bash
npm run dev          # Run with tsx (hot reload via file watching)
npm run build        # Compile TypeScript to dist/
npm test             # Run tests with vitest
npm run test:watch   # Run tests in watch mode
```

### Project Structure

```
codex-swarm/
  src/                 -- TypeScript source
  dist/                -- Compiled output (git-ignored)
  tests/               -- Vitest test files mirroring src/ structure
  package.json         -- 3 production deps, 4 dev deps
  tsconfig.json        -- ES2022 target, Node16 module resolution, strict mode
```

### Testing

Tests use [Vitest](https://vitest.dev/) and mock the Codex SDK to avoid real API calls. The test structure mirrors `src/`:

```
tests/
  utils/file-utils.test.ts     -- Filesystem utility tests
  stores/team-store.test.ts    -- Team CRUD and membership tests
  stores/task-store.test.ts    -- Task CRUD, dependencies, and completion cascading
  stores/agent-store.test.ts   -- Agent lifecycle with mocked Codex threads
```

Run the full suite with `npm test`. All tests operate on temporary directories and clean up after themselves.

## License

ISC
