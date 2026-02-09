import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as teamStore from "../stores/team-store.js";
import { shutdownTeamAgents } from "../stores/agent-store.js";
import type { ToolResponse, TeamConfig } from "../types.js";

export function registerTeamTools(server: McpServer): void {
  server.tool(
    "team_create",
    "Create a new team for coordinating agents",
    {
      team_name: z.string().describe("Unique team name"),
      description: z.string().describe("Team description/purpose"),
    },
    async ({ team_name, description }): Promise<{ content: { type: "text"; text: string }[] }> => {
      try {
        const team = await teamStore.createTeam(team_name, description);
        const result: ToolResponse<TeamConfig> = { success: true, data: team };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err: unknown) {
        const result: ToolResponse = {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      }
    },
  );

  server.tool(
    "team_list",
    "List all existing teams",
    {},
    async (): Promise<{ content: { type: "text"; text: string }[] }> => {
      try {
        const teams = await teamStore.listTeams();
        const result: ToolResponse<TeamConfig[]> = { success: true, data: teams };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err: unknown) {
        const result: ToolResponse = {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      }
    },
  );

  server.tool(
    "team_delete",
    "Delete a team, shut down all agents, and remove all tasks",
    {
      team_name: z.string().describe("Name of the team to delete"),
    },
    async ({ team_name }): Promise<{ content: { type: "text"; text: string }[] }> => {
      try {
        const shutdownResults = shutdownTeamAgents(team_name);
        await teamStore.deleteTeam(team_name);
        const result: ToolResponse<{ shutdownAgents: number }> = {
          success: true,
          data: { shutdownAgents: shutdownResults.length },
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err: unknown) {
        const result: ToolResponse = {
          success: false,
          error: err instanceof Error ? err.message : String(err),
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      }
    },
  );
}
