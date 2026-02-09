import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as taskStore from "../stores/task-store.js";
import type { ToolResponse, TaskData } from "../types.js";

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

export function registerTaskTools(server: McpServer): void {
  server.tool(
    "task_create",
    "Create a new task with auto-increment ID",
    {
      team_name: z.string().describe("Team to create the task in"),
      subject: z.string().describe("Brief task title"),
      description: z.string().describe("Detailed task description"),
      owner: z.string().optional().describe("Agent name to assign"),
      blocked_by: z
        .array(z.number())
        .optional()
        .describe("Task IDs that must complete first"),
    },
    async ({ team_name, subject, description, owner, blocked_by }): Promise<McpContent> => {
      try {
        const task = await taskStore.createTask(
          team_name,
          subject,
          description,
          owner,
          blocked_by,
        );
        return respond<TaskData>({ success: true, data: task });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "task_update",
    "Update a task's status, owner, or dependencies",
    {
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
    async ({
      team_name,
      task_id,
      status,
      owner,
      subject,
      description,
      add_blocks,
      add_blocked_by,
    }): Promise<McpContent> => {
      try {
        const task = await taskStore.updateTask(team_name, task_id, {
          status,
          owner,
          subject,
          description,
          addBlocks: add_blocks,
          addBlockedBy: add_blocked_by,
        });
        return respond<TaskData>({ success: true, data: task });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "task_list",
    "List all tasks in a team with summary info",
    {
      team_name: z.string().describe("Team to list tasks for"),
      status_filter: z
        .enum(["pending", "in_progress", "completed"])
        .optional()
        .describe("Filter by status"),
    },
    async ({ team_name, status_filter }): Promise<McpContent> => {
      try {
        const tasks = await taskStore.listTasks(team_name, status_filter);
        const summary = tasks.map((t) => ({
          id: t.id,
          subject: t.subject,
          status: t.status,
          owner: t.owner,
          blockedBy: t.blockedBy,
        }));
        return respond({ success: true, data: summary });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );

  server.tool(
    "task_get",
    "Get full details of a specific task",
    {
      team_name: z.string().describe("Team the task belongs to"),
      task_id: z.number().describe("Task ID to retrieve"),
    },
    async ({ team_name, task_id }): Promise<McpContent> => {
      try {
        const task = await taskStore.getTask(team_name, task_id);
        if (!task) {
          return respond({
            success: false,
            error: `Task #${task_id} not found in team "${team_name}"`,
          });
        }
        return respond<TaskData>({ success: true, data: task });
      } catch (err) {
        return errorResponse(err);
      }
    },
  );
}
