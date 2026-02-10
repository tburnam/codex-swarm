import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as taskStore from "../stores/task-store.js";
import * as teamStore from "../stores/team-store.js";
import { validateName } from "../utils/validation.js";
import { respond, errorResponse } from "../utils/tool-response.js";

export function registerTaskTools(server: McpServer): void {
  server.registerTool(
    "task_create",
    {
      description: "Create a new task with auto-increment ID",
      inputSchema: {
        team_name: z.string().describe("Team to create the task in"),
        subject: z.string().describe("Brief task title"),
        description: z.string().describe("Detailed task description"),
        owner: z.string().optional().describe("Agent name to assign"),
        blocked_by: z
          .array(z.number())
          .optional()
          .describe("Task IDs that must complete first"),
      },
    },
    async ({ team_name, subject, description, owner, blocked_by }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }
        const task = await taskStore.createTask(
          team_name,
          subject,
          description,
          owner,
          blocked_by,
        );
        return respond(task);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "task_update",
    {
      description: "Update a task's status, owner, or dependencies",
      inputSchema: {
        team_name: z.string().describe("Team the task belongs to"),
        task_id: z.number().describe("Task ID to update"),
        status: z
          .enum(["pending", "in_progress", "completed"])
          .optional()
          .describe("New status"),
        owner: z.string().optional().describe("New owner agent name"),
        subject: z.string().optional().describe("New subject"),
        description: z.string().optional().describe("New description"),
        add_blocks: z
          .array(z.number())
          .optional()
          .describe("Task IDs this task blocks"),
        add_blocked_by: z
          .array(z.number())
          .optional()
          .describe("Task IDs that block this task"),
      },
    },
    async ({
      team_name,
      task_id,
      status,
      owner,
      subject,
      description,
      add_blocks,
      add_blocked_by,
    }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }
        const task = await taskStore.updateTask(team_name, task_id, {
          status,
          owner,
          subject,
          description,
          addBlocks: add_blocks,
          addBlockedBy: add_blocked_by,
        });
        return respond(task);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "task_list",
    {
      description: "List all tasks in a team with summary info",
      inputSchema: {
        team_name: z.string().describe("Team to list tasks for"),
        status_filter: z
          .enum(["pending", "in_progress", "completed"])
          .optional()
          .describe("Filter by status"),
      },
    },
    async ({ team_name, status_filter }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }
        const tasks = await taskStore.listTasks(team_name, status_filter);
        const summary = tasks.map((t) => ({
          id: t.id,
          subject: t.subject,
          status: t.status,
          owner: t.owner,
          blockedBy: t.blockedBy,
        }));
        return respond(summary);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "task_delete",
    {
      description:
        "Delete a task and clean up its dependency references in other tasks",
      inputSchema: {
        team_name: z.string().describe("Team the task belongs to"),
        task_id: z.number().describe("Task ID to delete"),
      },
    },
    async ({ team_name, task_id }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }
        await taskStore.deleteTask(team_name, task_id);
        return respond({ deleted: task_id });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.registerTool(
    "task_get",
    {
      description: "Get full details of a specific task",
      inputSchema: {
        team_name: z.string().describe("Team the task belongs to"),
        task_id: z.number().describe("Task ID to retrieve"),
      },
    },
    async ({ team_name, task_id }) => {
      try {
        validateName(team_name, "team_name");
        const team = await teamStore.getTeam(team_name);
        if (!team) {
          return errorResponse(`Team "${team_name}" not found`);
        }
        const task = await taskStore.getTask(team_name, task_id);
        if (!task) {
          return errorResponse(`Task #${task_id} not found in team "${team_name}"`);
        }
        return respond(task);
      } catch (err) {
        return errorResponse(err);
      }
    },
  );
}
