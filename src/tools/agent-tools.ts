import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as agentStore from "../stores/agent-store.js";
import * as teamStore from "../stores/team-store.js";
import { validateName } from "../utils/validation.js";
import { respond, errorResponse } from "../utils/tool-response.js";

const MAX_TOOL_RUN_MS = 86_400_000; // 24h
const MAX_TOOL_RETRIES = 20;
const PARENT_CONTEXT_META_KEY = "codex-swarm/parent-context";

const ParentContextSchema = z
  .object({
    cwd: z.string().optional(),
    sandbox: z
      .enum(["read-only", "workspace-write", "danger-full-access"])
      .optional(),
    approval_policy: z
      .enum(["never", "on-request", "on-failure", "untrusted"])
      .optional(),
    additional_directories: z.array(z.string()).optional(),
    network_access_enabled: z.boolean().optional(),
    web_search_mode: z.enum(["disabled", "cached", "live"]).optional(),
  })
  .strict();

function resolveParentContext(
  extra: {
    _meta?: Record<string, unknown>;
  },
  parentContextInput:
    | {
        cwd?: string;
        sandbox?: "read-only" | "workspace-write" | "danger-full-access";
        approval_policy?: "never" | "on-request" | "on-failure" | "untrusted";
        additional_directories?: string[];
        network_access_enabled?: boolean;
        web_search_mode?: "disabled" | "cached" | "live";
      }
    | undefined,
): {
  cwd?: string;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  approval_policy?: "never" | "on-request" | "on-failure" | "untrusted";
  additional_directories?: string[];
  network_access_enabled?: boolean;
  web_search_mode?: "disabled" | "cached" | "live";
} | undefined {
  const metaContext = extra._meta?.[PARENT_CONTEXT_META_KEY];
  const parsedMeta = ParentContextSchema.safeParse(metaContext);
  const validatedMeta = parsedMeta.success ? parsedMeta.data : undefined;

  if (!validatedMeta && !parentContextInput) return undefined;
  return {
    ...(validatedMeta ?? {}),
    ...(parentContextInput ?? {}),
  };
}

export function registerAgentTools(server: McpServer): void {
  server.registerTool(
    "agent_spawn",
    {
      description: `Spawn a new Codex agent with custom instructions and configuration.

ASYNC CONTRACT:
  1. agent_spawn(team, agent, ..., initial_prompt: "do work")   → returns immediately, agent runs in background
  2. agent_spawn(team, agent, ...) without initial_prompt        → returns immediately, agent stays idle until messaged
  3. agent_status(team, agent)                                  → instant snapshot: check status field
  4. When status === "idle": read lastResponse for the result. If status === "failed": read error.
     currentActivity shows real-time streaming progress while status === "running".`,
      inputSchema: {
        team_name: z.string().describe("Team to add the agent to"),
        agent_name: z.string().describe("Unique agent name within the team"),
        role: z.string().describe("Agent role description (e.g. 'frontend-dev', 'tester')"),
        base_instructions: z.string().describe("System-level instructions that define the agent's behavior, expertise, and constraints. This is the agent's 'system prompt' — include role context, coding standards, file scope, and any rules it should follow."),
        model: z.string().optional().describe("Model to use. Reads CODEX_SWARM_DEFAULT_MODEL env var, falls back to gpt-5-codex. Ensure the model supports the Codex SDK thread API."),
        cwd: z.string().optional().describe("Working directory for the agent"),
        sandbox: z
          .enum(["read-only", "workspace-write", "danger-full-access"])
          .optional()
          .describe("Sandbox mode (default: workspace-write)"),
        approval_policy: z
          .enum(["never", "on-request", "on-failure", "untrusted"])
          .optional()
          .describe("Approval policy for the agent (default: never)."),
        additional_directories: z
          .array(z.string())
          .optional()
          .describe("Additional directories the agent can access."),
        network_access_enabled: z
          .boolean()
          .optional()
          .describe("Override network access for the agent sandbox."),
        web_search_mode: z
          .enum(["disabled", "cached", "live"])
          .optional()
          .describe("Override web search mode for the agent."),
        inherit_parent_context: z
          .boolean()
          .optional()
          .describe("When true (default), missing execution settings inherit from parent context."),
        parent_context: ParentContextSchema
          .optional()
          .describe("Optional parent execution context override; merged on top of metadata-provided context."),
        reasoning_effort: z
          .enum(["minimal", "low", "medium", "high"])
          .optional()
          .describe("Reasoning effort level for the model (default: high). Note: 'xhigh' is excluded as it is unsupported by most models."),
        initial_prompt: z
          .string()
          .optional()
          .describe("Initial task/prompt to send immediately after spawning. If omitted, only base_instructions are sent and the agent waits for a message."),
        max_run_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("Per-agent max runtime for each prompt in ms (default from server config, bounded)."),
        auto_restart: z
          .boolean()
          .optional()
          .describe("Enable automatic recovery for retryable failures (default: true)."),
        max_retries: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOOL_RETRIES)
          .optional()
          .describe("Number of automatic retries after a failed attempt (default: 3)."),
        retry_backoff_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("Base backoff delay in ms for retries; exponential backoff with jitter is applied."),
      },
    },
    async ({
      team_name,
      agent_name,
      role,
      base_instructions,
      model,
      cwd,
      sandbox,
      approval_policy,
      additional_directories,
      network_access_enabled,
      web_search_mode,
      inherit_parent_context,
      parent_context,
      reasoning_effort,
      initial_prompt,
      max_run_ms,
      auto_restart,
      max_retries,
      retry_backoff_ms,
    }, extra) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");

        // Verify team exists
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }

        const shouldInherit = inherit_parent_context ?? true;
        const parentContext = shouldInherit
          ? resolveParentContext(extra, parent_context)
          : undefined;

        const info = await agentStore.spawnAgent({
          teamName: team_name,
          agentName: agent_name,
          role,
          baseInstructions: base_instructions,
          model,
          cwd,
          sandbox,
          approvalPolicy: approval_policy,
          additionalDirectories: additional_directories,
          networkAccessEnabled: network_access_enabled,
          webSearchMode: web_search_mode,
          inheritedContext: parentContext
            ? {
                cwd: parentContext.cwd,
                sandbox: parentContext.sandbox,
                approvalPolicy: parentContext.approval_policy,
                additionalDirectories: parentContext.additional_directories,
                networkAccessEnabled: parentContext.network_access_enabled,
                webSearchMode: parentContext.web_search_mode,
              }
            : undefined,
          reasoningEffort: reasoning_effort,
          initialPrompt: initial_prompt,
          maxRunMs: max_run_ms,
          autoRestart: auto_restart,
          maxRetries: max_retries,
          retryBackoffMs: retry_backoff_ms,
        });

        // Register in team config; rollback spawned agent on failure
        try {
          await teamStore.addMember(team_name, {
            name: agent_name,
            role,
            model: info.model,
          });
        } catch (memberErr) {
          agentStore.shutdownAgent(team_name, agent_name);
          throw memberErr;
        }

        return respond(info);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_message",
    {
      description: `Send a message/prompt to a specific agent (resumes its thread).

ASYNC CONTRACT:
  1. agent_message(team, agent, prompt)   → returns immediately, agent runs in background
  2. agent_status(team, agent)            → instant snapshot: check status field
  3. When status === "idle": read lastResponse for the result. If status === "failed": read error.
     currentActivity shows real-time streaming progress while status === "running".`,
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to message"),
        prompt: z.string().describe("Message/prompt to send"),
        max_run_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("Optional per-message runtime override in ms."),
      },
    },
    async (
      { team_name, agent_name, prompt, max_run_ms },
    ) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");

        const info = await agentStore.messageAgent({
          teamName: team_name,
          agentName: agent_name,
          prompt,
          maxRunMs: max_run_ms,
        });
        return respond(info);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_broadcast",
    {
      description: `Send a message to all agents in a team. Messages are queued for running/failed agents. Shutdown agents are skipped.

ASYNC CONTRACT: this call returns immediately; poll with agent_status to track progress.`,
      inputSchema: {
        team_name: z.string().describe("Team to broadcast to"),
        prompt: z.string().describe("Message to send to all agents"),
        max_run_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("Optional runtime override in ms applied to each agent in this broadcast."),
      },
    },
    async ({ team_name, prompt, max_run_ms }) => {
      try {
        validateName(team_name, "team_name");

        const results = await agentStore.broadcastMessage({
          teamName: team_name,
          prompt,
          maxRunMs: max_run_ms,
        });
        return respond(results);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_status",
    {
      description: `Check the status of one or all agents in a team. Returns instantly (reads from in-memory state, never blocks).

Key fields in the returned AgentInfo:
  - status: "idle" (done, ready), "running" (busy), "failed" (errored), "shutdown" (terminated)
  - lastResponse: the agent's most recent output (populated when status is "idle" or "failed")
  - error: error message (populated when status is "failed")
  - currentActivity: real-time description of what the agent is doing (while status is "running")
  - pendingMessages: number of queued messages waiting to be processed

Use this to poll after fire-and-forget agent_message / agent_spawn calls.`,
      inputSchema: {
        team_name: z.string().describe("Team to check"),
        agent_name: z
          .string()
          .optional()
          .describe("Specific agent (omit for all agents)"),
      },
    },
    async ({ team_name, agent_name }) => {
      try {
        validateName(team_name, "team_name");
        if (agent_name) validateName(agent_name, "agent_name");
        const result = agentStore.getAgentStatus(team_name, agent_name);
        return respond(result);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_shutdown",
    {
      description: "Shut down a specific agent and remove it from the team",
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to shut down"),
      },
    },
    async ({ team_name, agent_name }) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");
        const info = agentStore.shutdownAgent(team_name, agent_name);
        // Remove from team config
        try {
          await teamStore.removeMember(team_name, agent_name);
        } catch {
          // Team may already be deleted; ignore
        }
        return respond(info);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_restart",
    {
      description: "Restart a failed or stuck (running) agent, optionally retrying its last prompt. For running agents, the current execution is force-aborted before restarting.",
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to restart"),
        retry_last_prompt: z
          .boolean()
          .optional()
          .describe("If true, re-send the last prompt after restarting (default: false)"),
      },
    },
    async ({ team_name, agent_name, retry_last_prompt }) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");
        const info = await agentStore.restartAgent({
          teamName: team_name,
          agentName: agent_name,
          retryLastPrompt: retry_last_prompt ?? false,
        });
        return respond(info);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_policy_update",
    {
      description:
        "Update runtime/retry policy for a live agent without respawning it.",
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to update"),
        max_run_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("New default max runtime per prompt in ms."),
        auto_restart: z
          .boolean()
          .optional()
          .describe("Enable or disable automatic retry/restart behavior."),
        max_retries: z
          .number()
          .int()
          .min(0)
          .max(MAX_TOOL_RETRIES)
          .optional()
          .describe("Number of retries allowed after a failed attempt."),
        retry_backoff_ms: z
          .number()
          .int()
          .positive()
          .max(MAX_TOOL_RUN_MS)
          .optional()
          .describe("New base retry backoff in ms."),
      },
    },
    async ({
      team_name,
      agent_name,
      max_run_ms,
      auto_restart,
      max_retries,
      retry_backoff_ms,
    }) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");
        const info = agentStore.updateAgentPolicy({
          teamName: team_name,
          agentName: agent_name,
          maxRunMs: max_run_ms,
          autoRestart: auto_restart,
          maxRetries: max_retries,
          retryBackoffMs: retry_backoff_ms,
        });
        return respond(info);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_wait",
    {
      description: `Block until any agent in the team transitions to idle, failed, or shutdown. Returns the AgentInfo of the agent that changed state.

Use this when you want the first completion event in a team:
  1. agent_message(...)
  2. agent_wait(team) → blocks until any agent finishes
  3. Inspect returned AgentInfo

If multiple agents finish before the call, the first one to transition is returned. Call again to get the next.`,
      inputSchema: {
        team_name: z.string().describe("Team to wait on"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Max time to wait in ms (default: 300000 = 5 min)"),
      },
    },
    async ({ team_name, timeout_ms }, extra) => {
      try {
        validateName(team_name, "team_name");

        // Build progress heartbeat callback to prevent client timeout
        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const heartbeat = progressToken != null
          ? setInterval(() => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }, 10_000)
          : null;

        try {
          const info = await agentStore.waitForStateChange({
            teamName: team_name,
            timeoutMs: timeout_ms,
          });
          return respond(info);
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_wait_for",
    {
      description: `Block until a specific agent transitions to idle, failed, or shutdown. Returns that agent's AgentInfo.

Use this for deterministic phase gating when one named agent must finish before continuing.`,
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to wait for"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Max time to wait in ms (default: 300000 = 5 min)"),
      },
    },
    async ({ team_name, agent_name, timeout_ms }, extra) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");

        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const heartbeat = progressToken != null
          ? setInterval(() => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }, 10_000)
          : null;

        try {
          const info = await agentStore.waitForAgentStateChange({
            teamName: team_name,
            agentName: agent_name,
            timeoutMs: timeout_ms,
          });
          return respond(info);
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_wait_all",
    {
      description: `Block until all agents in a team reach terminal state (idle, failed, or shutdown).

Use this as a phase barrier after dispatching work to multiple agents.`,
      inputSchema: {
        team_name: z.string().describe("Team to wait on"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Max time to wait in ms (default: 300000 = 5 min)"),
      },
    },
    async ({ team_name, timeout_ms }, extra) => {
      try {
        validateName(team_name, "team_name");

        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const heartbeat = progressToken != null
          ? setInterval(() => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }, 10_000)
          : null;

        try {
          const agents = await agentStore.waitForAllAgentsTerminal({
            teamName: team_name,
            timeoutMs: timeout_ms,
          });
          const idleAgents = agents.filter((agent) => agent.status === "idle").length;
          const failedAgents = agents.filter((agent) => agent.status === "failed").length;
          const shutdownAgents = agents.filter(
            (agent) => agent.status === "shutdown",
          ).length;
          return respond({
            teamName: team_name,
            totalAgents: agents.length,
            idleAgents,
            failedAgents,
            shutdownAgents,
            agents,
          });
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "agent_get_result",
    {
      description: `Get the full last response from a specific agent. Unlike agent_status (which truncates lastResponse in some contexts), this returns the complete untruncated response.

Useful for relaying one agent's output to another:
  1. agent_get_result(team, "designer") → full spec
  2. agent_message(team, "implementer", prompt: "Use this spec: " + result)`,
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to get the result from"),
      },
    },
    async ({ team_name, agent_name }) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");
        const result = agentStore.getAgentResult(team_name, agent_name);
        return respond({
          agentName: agent_name,
          lastResponse: result,
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );
}
