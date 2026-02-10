import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as teamStore from "../stores/team-store.js";
import { shutdownTeamAgents, getAgentStatus } from "../stores/agent-store.js";
import * as taskStore from "../stores/task-store.js";
import { validateName } from "../utils/validation.js";
import { respond, errorResponse } from "../utils/tool-response.js";

export function registerTeamTools(server: McpServer): void {
  server.registerTool(
    "team_create",
    {
      description: "Create a new team for coordinating agents",
      inputSchema: {
        team_name: z.string().describe("Unique team name"),
        description: z.string().describe("Team description/purpose"),
      },
    },
    async ({ team_name, description }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.createTeam(team_name, description);
        return respond(team);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "team_list",
    {
      description: "List all existing teams",
      inputSchema: {},
    },
    async () => {
      try {
        const teams = await teamStore.listTeams();
        return respond(teams);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "team_delete",
    {
      description: "Delete a team, shut down all agents, and remove all tasks",
      inputSchema: {
        team_name: z.string().describe("Name of the team to delete"),
      },
    },
    async ({ team_name }) => {
      try {
        validateName(team_name, "team_name");
        const shutdownResults = shutdownTeamAgents(team_name);
        await teamStore.deleteTeam(team_name);
        return respond({ shutdownAgents: shutdownResults.length });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "team_dashboard",
    {
      description: "Get a comprehensive real-time dashboard of team state — agents, tasks, and progress",
      inputSchema: {
        team_name: z.string().describe("Team to get dashboard for"),
      },
    },
    async ({ team_name }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }

        // Get all agents (returns AgentInfo[])
        let agents: any[] = [];
        try {
          const result = getAgentStatus(team_name);
          agents = Array.isArray(result) ? result : [result];
        } catch {
          // No agents yet
        }

        // Get all tasks
        const tasks = await taskStore.listTasks(team_name);

        // Build progress counts
        const agentProgress = {
          total: agents.length,
          idle: agents.filter((a) => a.status === "idle").length,
          running: agents.filter((a) => a.status === "running").length,
          failed: agents.filter((a) => a.status === "failed").length,
          shutdown: agents.filter((a) => a.status === "shutdown").length,
        };
        const taskProgress = {
          total: tasks.length,
          pending: tasks.filter((t) => t.status === "pending").length,
          inProgress: tasks.filter((t) => t.status === "in_progress").length,
          completed: tasks.filter((t) => t.status === "completed").length,
        };

        return respond({
          team: {
            name: team.name,
            description: team.description,
            createdAt: team.createdAt,
            memberCount: team.members.length,
          },
          agents: agents.map((a) => ({
            name: a.name,
            role: a.role,
            model: a.model,
            status: a.status,
            currentActivity: a.currentActivity,
            startedAt: a.startedAt,
            durationMs: a.durationMs,
            pendingMessages: a.pendingMessages,
            lastResponse: a.lastResponse
              ? a.lastResponse.length > 300
                ? a.lastResponse.slice(0, 300) + "..."
                : a.lastResponse
              : null,
            error: a.error,
            events: a.events,
          })),
          tasks: tasks.map((t) => ({
            id: t.id,
            subject: t.subject,
            status: t.status,
            owner: t.owner,
            blockedBy: t.blockedBy,
            blocks: t.blocks,
          })),
          progress: {
            agents: agentProgress,
            tasks: taskProgress,
          },
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "team_summary",
    {
      description: "Get a completion summary for a team — all agent results, task outcomes, and timeline",
      inputSchema: {
        team_name: z.string().describe("Team to summarize"),
      },
    },
    async ({ team_name }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }

        let agents: any[] = [];
        try {
          const result = getAgentStatus(team_name);
          agents = Array.isArray(result) ? result : [result];
        } catch {
          // No agents
        }

        const tasks = await taskStore.listTasks(team_name);

        // Merge and sort all agent events into a unified timeline
        const timeline: { agent: string; type: string; timestamp: string; detail?: string }[] = [];
        for (const a of agents) {
          for (const ev of a.events) {
            timeline.push({
              agent: a.name,
              type: ev.type,
              timestamp: ev.timestamp,
              ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
            });
          }
        }
        timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

        const failedAgents = agents
          .filter((a) => a.status === "failed")
          .map((a) => a.name);

        // Calculate total duration from earliest spawned to now
        const earliestStart = timeline.length > 0 ? timeline[0].timestamp : null;
        const totalDurationMs = earliestStart
          ? Date.now() - new Date(earliestStart).getTime()
          : null;

        return respond({
          team: { name: team.name, description: team.description },
          agents: agents.map((a) => ({
            name: a.name,
            role: a.role,
            model: a.model,
            status: a.status,
            lastResponse: a.lastResponse,
            durationMs: a.durationMs,
            events: a.events,
            error: a.error,
          })),
          tasks: tasks.map((t) => ({
            id: t.id,
            subject: t.subject,
            status: t.status,
            owner: t.owner,
            description: t.description,
          })),
          timeline,
          outcome: {
            allAgentsComplete: agents.every(
              (a) => a.status === "idle" || a.status === "shutdown",
            ),
            allTasksComplete: tasks.every((t) => t.status === "completed"),
            failedAgents,
            totalDurationMs,
          },
        });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );
}
