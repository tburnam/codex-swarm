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
  |                                     |-> Codex Agent "alice" (codex-mini-latest)
  |                                     |-> Codex Agent "bob"   (codex-mini-latest)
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
     base_instructions: "You are a senior backend engineer. Follow REST conventions.",
     initial_prompt: "Review the current API structure in /src/api",
     wait_for_response: true
   )

3. Create tasks with dependencies
   task_create(team_name: "backend", subject: "Migrate /users endpoint", description: "...", owner: "alice")
   task_create(team_name: "backend", subject: "Update API tests", description: "...", blocked_by: [1])

4. Message agents to drive work
   agent_message(team_name: "backend", agent_name: "alice", prompt: "Start task #1", wait_for_response: true)

5. Update task status as work completes
   task_update(team_name: "backend", task_id: 1, status: "completed")
   -- Task #2 is automatically unblocked

6. Clean up
   agent_shutdown(team_name: "backend", agent_name: "alice")
   team_delete(team_name: "backend")
```

### Synchronous vs Asynchronous Agents

Most agent tools accept a `wait_for_response` parameter:

- **`wait_for_response: true`** -- Blocks until the agent finishes and returns the response inline. Use this for sequential workflows where you need the output before proceeding.
- **`wait_for_response: false`** (default) -- Fires the prompt and returns immediately. The agent runs in the background. Poll with `agent_status` to check when it finishes and read `lastResponse`.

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
| `model` | string | no | `codex-mini-latest` | Codex model to use |
| `cwd` | string | no | server cwd | Working directory for the agent |
| `sandbox` | enum | no | `workspace-write` | `read-only`, `workspace-write`, or `danger-full-access` |
| `initial_prompt` | string | no | | Prompt to send immediately after spawning |
| `wait_for_response` | boolean | no | `false` | Block until initial prompt completes |

**Returns:** `AgentInfo` -- agent name, team, role, model, status, last response, and error (if any).

#### `agent_message`

Send a prompt to a specific agent, resuming its thread.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team the agent belongs to |
| `agent_name` | string | yes | | Agent to message |
| `prompt` | string | yes | | Message/prompt to send |
| `wait_for_response` | boolean | no | `false` | Block until agent responds |

**Returns:** `AgentInfo`

**Errors:** Throws if the agent is currently `running` (busy) or has been `shutdown`.

#### `agent_broadcast`

Send a prompt to all agents in a team. Agents that are currently `running` are skipped (the message is not queued). Agents that are `shutdown` are skipped.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `team_name` | string | yes | | Team to broadcast to |
| `prompt` | string | yes | | Message to send |
| `wait_for_response` | boolean | no | `false` | Block until all agents respond |

**Returns:** `AgentInfo[]` -- status of each agent after the broadcast.

#### `agent_status`

Check the status of one or all agents in a team. When `agent_name` is omitted, returns all agents.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team to check |
| `agent_name` | string | no | Specific agent (omit for all) |

**Returns:** `AgentInfo` (single agent) or `AgentInfo[]` (all agents).

Agent statuses: `idle` (ready for messages), `running` (processing a prompt), `failed` (last prompt errored), `shutdown` (terminated).

#### `agent_shutdown`

Shut down an agent and remove it from the team roster.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `team_name` | string | yes | Team the agent belongs to |
| `agent_name` | string | yes | Agent to shut down |

**Returns:** `AgentInfo` -- final agent state with `status: "shutdown"`.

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

- **No input validation on names.** Team and agent names are used directly in file paths. Names with special characters or path traversal sequences (e.g., `../`) are not rejected. Restrict names to alphanumeric characters, hyphens, and underscores.
- **File write atomicity.** The `writeJson` utility intends to do atomic writes via a temp file but the current implementation writes to the target path directly instead of using `rename()`. A process crash during a write could leave corrupted JSON files.
- **Task ID counter race.** The auto-increment counter uses a read-modify-write cycle on a JSON file without locking. Concurrent `task_create` calls can produce duplicate IDs.
- **No agent-to-agent messaging.** All communication is hub-and-spoke through the MCP client. Agents cannot message each other directly.
- **Broadcast skips busy agents.** `agent_broadcast` silently skips agents in `running` state. Messages are not queued for later delivery.
- **No agent recovery.** An agent in `failed` state is stuck. The only option is to shut it down and spawn a new one.
- **No task deletion.** Tasks cannot be deleted or cancelled. The only terminal state is `completed`.
- **No thread cleanup on shutdown.** `agent_shutdown` does not call any cleanup method on the underlying Codex `Thread` object, which may leak resources in long-running sessions.
- **Sequential broadcast with wait.** When `wait_for_response: true`, broadcast messages agents one at a time rather than in parallel.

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
