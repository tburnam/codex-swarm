import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as agentStore from "../stores/agent-store.js";
import * as teamStore from "../stores/team-store.js";
import { validateName } from "../utils/validation.js";
import { respond, errorResponse } from "../utils/tool-response.js";

export function registerAgentTools(server: McpServer): void {
  server.registerTool(
    "agent_spawn",
    {
      description: "Spawn a new Codex agent with custom instructions and configuration",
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
        reasoning_effort: z
          .enum(["minimal", "low", "medium", "high"])
          .optional()
          .describe("Reasoning effort level for the model (default: high). Note: 'xhigh' is excluded as it is unsupported by most models."),
        initial_prompt: z
          .string()
          .optional()
          .describe("Initial task/prompt to send immediately after spawning. If omitted, only base_instructions are sent and the agent waits for a message."),
        wait_for_response: z
          .boolean()
          .optional()
          .describe("If true, block until agent completes initial prompt (default: false)"),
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
      reasoning_effort,
      initial_prompt,
      wait_for_response,
    }, extra) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");

        // Verify team exists
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }

        // Build progress heartbeat callback to prevent client timeout
        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const onProgress = progressToken != null
          ? () => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }
          : undefined;

        const info = await agentStore.spawnAgent({
          teamName: team_name,
          agentName: agent_name,
          role,
          baseInstructions: base_instructions,
          model,
          cwd,
          sandbox,
          reasoningEffort: reasoning_effort,
          initialPrompt: initial_prompt,
          waitForResponse: wait_for_response ?? false,
          onProgress,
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
      description: "Send a message/prompt to a specific agent (resumes its thread)",
      inputSchema: {
        team_name: z.string().describe("Team the agent belongs to"),
        agent_name: z.string().describe("Agent to message"),
        prompt: z.string().describe("Message/prompt to send"),
        wait_for_response: z
          .boolean()
          .optional()
          .describe("If true, block until agent responds (default: false)"),
      },
    },
    async ({ team_name, agent_name, prompt, wait_for_response }, extra) => {
      try {
        validateName(team_name, "team_name");
        validateName(agent_name, "agent_name");

        // Build progress heartbeat callback to prevent client timeout
        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const onProgress = progressToken != null
          ? () => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }
          : undefined;

        const info = await agentStore.messageAgent({
          teamName: team_name,
          agentName: agent_name,
          prompt,
          waitForResponse: wait_for_response ?? false,
          onProgress,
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
      description: "Send a message to all agents in a team",
      inputSchema: {
        team_name: z.string().describe("Team to broadcast to"),
        prompt: z.string().describe("Message to send to all agents"),
        wait_for_response: z
          .boolean()
          .optional()
          .describe("If true, block until all agents respond (default: false)"),
      },
    },
    async ({ team_name, prompt, wait_for_response }, extra) => {
      try {
        validateName(team_name, "team_name");

        // Build progress heartbeat callback to prevent client timeout
        const progressToken = extra._meta?.progressToken;
        let progressCount = 0;
        const onProgress = progressToken != null
          ? () => {
              progressCount++;
              extra.sendNotification({
                method: "notifications/progress" as const,
                params: {
                  progressToken,
                  progress: progressCount,
                  total: 0,
                },
              });
            }
          : undefined;

        const results = await agentStore.broadcastMessage({
          teamName: team_name,
          prompt,
          waitForResponse: wait_for_response ?? false,
          onProgress,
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
      description: "Check the status of one or all agents in a team",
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
      description: "Restart a failed agent, optionally retrying its last prompt",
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
}
