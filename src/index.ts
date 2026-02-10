import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTeamTools } from "./tools/team-tools.js";
import { registerTaskTools } from "./tools/task-tools.js";
import { registerAgentTools } from "./tools/agent-tools.js";
import { shutdownTeamAgents } from "./stores/agent-store.js";
import { listTeams } from "./stores/team-store.js";

async function gracefulShutdown() {
  try {
    const teams = await listTeams();
    for (const team of teams) {
      shutdownTeamAgents(team.name);
    }
  } catch {
    // Best-effort cleanup
  }
  process.exit(0);
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

const server = new McpServer(
  {
    name: "codex-swarm",
    version: "0.1.0",
  },
  {
    instructions: `codex-swarm orchestrates teams of Codex agents. Create a team, spawn agents with roles and
instructions, create tasks with dependencies, and let agents work in parallel.

Always follow the user's specific instructions — they take priority over everything below.
These frameworks are suggested starting points. Adapt team size, roles, and structure to fit
the actual request.

## Team Frameworks

### Refactor
Agents (5-7):
- analyst: Reads and maps existing code, identifies dependencies, documents current patterns
- planner: Creates the refactoring plan based on analysis — what to change, in what order, what to preserve
- implementer (1-3): Makes the refactoring changes, preserving existing behavior. Scale based on scope — 1 for a single module, 2-3 for changes spanning multiple subsystems
- tester: Writes tests to verify behavior is preserved before and after changes
- reviewer: Reviews all changes for correctness, regressions, and style consistency

Tasks: Analyze codebase → Create refactoring plan → Implement changes → Write/update tests → Review & verify

### Bug Triage
Agents (5):
- investigator: Reproduces the bug, traces root cause, gathers evidence (logs, stack traces)
- analyst: Reviews related code for similar issues, identifies blast radius
- fixer: Implements a minimal, targeted fix based on investigation findings
- tester: Writes regression tests that verify the fix and prevent recurrence
- reviewer: Reviews the fix for correctness, checks for side effects

Tasks: Reproduce & investigate → Analyze related code → Implement fix → Write regression tests → Review

### Feature Implementation
Agents (5-7):
- architect: Designs the feature — identifies files to modify, plans interfaces, considers edge cases
- tdd: Writes tests first based on the architect's design (test-driven development). Defines expected behavior before implementation begins
- implementer (1-3): Writes the code to pass the tests, following the architect's design. Scale based on scope — 1 for a focused feature, 2-3 for features touching multiple areas
- integrator: Handles integration, edge cases, error handling, and polish
- reviewer: Reviews everything for correctness, consistency, and completeness

Tasks: Design architecture → Write tests (TDD) → Implement core → Integrate & polish → Review

### General
Agents (4):
- lead: Analyzes the request, breaks it into actionable steps, coordinates work
- researcher: Explores the codebase, gathers context, identifies relevant files and patterns
- implementer: Executes the primary coding tasks
- reviewer: Reviews all changes, verifies correctness

Tasks: Analyze & plan → Research codebase → Implement → Review

## Guidelines
- These frameworks target 4-5 agents. For complex tasks spanning many files or subsystems, spawn additional agents — more implementers, domain-specific specialists, or a dedicated debugger.
- You are the top-level orchestrator. You are responsible for creating the team, spawning the agents, creating the tasks, and monitoring the progress. DO NOT overwrite changes while the team is running. DO NOT code, only orchestrate.
- If an agent fails, do not take over its implementation work. Let server auto-recovery run, or use agent_restart / agent_policy_update to recover and continue.
- Keep long-running work asynchronous: message agents, then monitor with agent_status/team_dashboard and tune max_run_ms per agent when needed.
- For simple tasks, scale down. A one-file fix doesn't need 5 agents.
- Every agent needs clear base_instructions — this is their system prompt. Include role context, the team's task, file scope, and coding standards.
- ALWAYS spawn an agent to verify/test the changes. 
- Use task dependencies (blocked_by) to enforce ordering between phases.
- Prefer agent_wait_for for targeted dependencies and agent_wait_all for phase barriers; use agent_wait for "first completion" workflows.
- Use team_dashboard to monitor progress during execution.
- Use team_summary when the team finishes to get all results and a timeline.`,
  },
);

registerTeamTools(server);
registerTaskTools(server);
registerAgentTools(server);

const transport = new StdioServerTransport();
try {
  await server.connect(transport);
} catch (err) {
  console.error("Failed to start MCP server:", err);
  process.exit(1);
}
