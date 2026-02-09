# codex-swarm

MCP server for team coordination using OpenAI Codex SDK agents.

Spawn multiple Codex agents, organize them into teams, assign tasks with dependency tracking, and coordinate their work — all through the MCP tool protocol. Works with any MCP-compatible client including **Codex CLI** and **Claude Code**.

## Quick Start

```bash
npm install
npm run build
```

## Client Setup

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.codex-swarm]
command = "node"
args = ["/absolute/path/to/codex-swarm/dist/index.js"]
```

No `env` block is needed — the MCP server inherits `OPENAI_API_KEY` from the parent Codex process automatically.

### Claude Code

Add to your Claude Code MCP settings (`.claude/settings.json` or project config):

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

## Tools

### Team Management

| Tool | Description |
|------|-------------|
| `team_create` | Create a new team with a name and description |
| `team_list` | List all existing teams |
| `team_delete` | Delete a team, shut down its agents, and remove all tasks |

### Task Management

| Tool | Description |
|------|-------------|
| `task_create` | Create a task with auto-increment ID, optional owner and dependencies |
| `task_update` | Update status, owner, subject, description, or dependencies |
| `task_list` | List tasks with optional status filter (`pending`/`in_progress`/`completed`) |
| `task_get` | Get full details of a specific task |

### Agent Management

| Tool | Description |
|------|-------------|
| `agent_spawn` | Spawn a Codex agent with role, instructions, model, sandbox mode |
| `agent_message` | Send a prompt to a specific agent |
| `agent_broadcast` | Send a prompt to all agents in a team |
| `agent_status` | Check status of one or all agents |
| `agent_shutdown` | Shut down an agent and remove it from the team |

## Example Workflow

```
1. team_create(name: "backend-team", description: "API refactor")
2. agent_spawn(team: "backend-team", name: "alice", role: "api-dev",
     base_instructions: "You are a backend engineer...",
     initial_prompt: "Review the current API structure")
3. task_create(team: "backend-team", subject: "Migrate /users endpoint",
     description: "...", owner: "alice")
4. agent_message(team: "backend-team", name: "alice",
     prompt: "Start working on task 1", wait_for_response: true)
5. task_update(team: "backend-team", task_id: 1, status: "completed")
6. agent_shutdown(team: "backend-team", name: "alice")
7. team_delete(name: "backend-team")
```

## Architecture

```
MCP Client (Codex CLI / Claude Code)
  │
  ├─ MCP Protocol (stdio) ──▶  codex-swarm server
  │                              ├─ Team Store    (~/.codex-swarm/teams/)
  │                              ├─ Task Store    (~/.codex-swarm/tasks/)
  │                              └─ Agent Store   (in-memory Codex threads)
  │                                   │
  │                                   ├─▶ Codex Agent "alice" (codex-mini-latest)
  │                                   ├─▶ Codex Agent "bob"   (codex-mini-latest)
  │                                   └─▶ Codex Agent "carol" (codex-mini-latest)
```

- **Teams** and **tasks** are persisted to `~/.codex-swarm/` (configurable via `CODEX_SWARM_DATA_DIR`).
- **Agents** are in-memory Codex SDK threads — they run as long as the MCP server process is alive.
- The server uses a singleton `Codex` client instance that inherits `OPENAI_API_KEY` from the environment.

## Agent Configuration

| Parameter | Default | Options |
|-----------|---------|---------|
| `model` | `codex-mini-latest` | Any model supported by Codex SDK (e.g. `gpt-5.3-codex`) |
| `sandbox` | `workspace-write` | `read-only`, `workspace-write`, `danger-full-access` |
| `cwd` | Server's working directory | Any absolute path |

## Development

```bash
npm run dev        # Run with tsx (hot reload)
npm run build      # Compile TypeScript
npm test           # Run tests
npm run test:watch # Watch mode
```
