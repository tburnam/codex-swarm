import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as agentStore from "../stores/agent-store.js";
import * as teamStore from "../stores/team-store.js";
import type { ToolResponse, AgentInfo } from "../types.js";

type McpContent = { content: { type: "text"; text: string }[] };

function respond<T>(result: ToolResponse<T>): McpContent {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function errorResponse(err: unknown): McpContent {
  return respond({
    success: false,
    error: err instanceof Error ? err.message : String(err),
  });
}

export function registerAgentTools(server: McpServer): void {
  server.tool(
    "agent_spawn",
    "Spawn a new Codex agent with custom instructions and configuration",
    {
      team_name: z.string().describe("Team to add the agent to"),
      agent_name: z.string().describe("Unique agent name within the team"),
      role: z.string().describe("Agent role description (e.g. 'frontend-dev', 'tester')"),
      base_instructions: z.string().describe("System-level instructions for the agent"),
      model: z.string().optional().describe("Model to use (default: codex-mini-latest)"),
      cwd: z.string().optional().describe("Working directory for the agent"),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .optional()
        .describe("Sandbox mode (default: workspace-write)"),
      initial_prompt: z
        .string()
        .optional()
        .describe("Initial task/prompt to send after spawning"),
      wait_for_response: z
        .boolean()
        .optional()
        .describe("If true, block until agent completes initial prompt (default: false)"),
    },
    async ({
      team_name,
      agent_name,
      role,
      base_instructions,
      model,
      cwd,
      sandbox,
      initial_prompt,
      wait_for_response,
    }): Promise<McpContent> => {
      try {
        // Verify team exists
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return respond({ success: false, error: `Team "${team_name}" not found` });
        }

        const info = await agentStore.spawnAgent({
          teamName: team_name,
          agentName: agent_name,
          role,
          baseInstructions: base_instructions,
          model,
          cwd,
          sandbox,
          initialPrompt: initial_prompt,
          waitForResponse: wait_for_response ?? false,
        });

        // Register in team config
        await teamStore.addMember(team_name, {
          name: agent_name,
          role,
          model: info.model,
        });

        return respond<AgentInfo>({ success: true, data: info });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "agent_message",
    "Send a message/prompt to a specific agent (resumes its thread)",
    {
      team_name: z.string().describe("Team the agent belongs to"),
      agent_name: z.string().describe("Agent to message"),
      prompt: z.string().describe("Message/prompt to send"),
      wait_for_response: z
        .boolean()
        .optional()
        .describe("If true, block until agent responds (default: false)"),
    },
    async ({ team_name, agent_name, prompt, wait_for_response }): Promise<McpContent> => {
      try {
        const info = await agentStore.messageAgent({
          teamName: team_name,
          agentName: agent_name,
          prompt,
          waitForResponse: wait_for_response ?? false,
        });
        return respond<AgentInfo>({ success: true, data: info });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "agent_broadcast",
    "Send a message to all agents in a team",
    {
      team_name: z.string().describe("Team to broadcast to"),
      prompt: z.string().describe("Message to send to all agents"),
      wait_for_response: z
        .boolean()
        .optional()
        .describe("If true, block until all agents respond (default: false)"),
    },
    async ({ team_name, prompt, wait_for_response }): Promise<McpContent> => {
      try {
        const results = await agentStore.broadcastMessage({
          teamName: team_name,
          prompt,
          waitForResponse: wait_for_response ?? false,
        });
        return respond<AgentInfo[]>({ success: true, data: results });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "agent_status",
    "Check the status of one or all agents in a team",
    {
      team_name: z.string().describe("Team to check"),
      agent_name: z
        .string()
        .optional()
        .describe("Specific agent (omit for all agents)"),
    },
    async ({ team_name, agent_name }): Promise<McpContent> => {
      try {
        const result = agentStore.getAgentStatus(team_name, agent_name);
        return respond({ success: true, data: result });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "agent_shutdown",
    "Shut down a specific agent and remove it from the team",
    {
      team_name: z.string().describe("Team the agent belongs to"),
      agent_name: z.string().describe("Agent to shut down"),
    },
    async ({ team_name, agent_name }): Promise<McpContent> => {
      try {
        const info = agentStore.shutdownAgent(team_name, agent_name);
        // Remove from team config
        try {
          await teamStore.removeMember(team_name, agent_name);
        } catch {
          // Team may already be deleted; ignore
        }
        return respond<AgentInfo>({ success: true, data: info });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );
}
