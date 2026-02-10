import type { ToolResponse } from "../types.js";

export function respond<T>(data: T): {
  content: [{ type: "text"; text: string }];
} {
  const response: ToolResponse<T> = { success: true, data };
  return {
    content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
  };
}

export function errorResponse(error: unknown): {
  content: [{ type: "text"; text: string }];
  isError: true;
} {
  const message = error instanceof Error ? error.message : String(error);
  const response: ToolResponse = { success: false, error: message };
  return {
    content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
    isError: true,
  };
}
