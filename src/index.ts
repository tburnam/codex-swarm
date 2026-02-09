import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTeamTools } from "./tools/team-tools.js";
import { registerTaskTools } from "./tools/task-tools.js";
import { registerAgentTools } from "./tools/agent-tools.js";

const server = new McpServer({
  name: "codex-swarm",
  version: "0.1.0",
});

registerTeamTools(server);
registerTaskTools(server);
registerAgentTools(server);

const transport = new StdioServerTransport();
await server.connect(transport);
