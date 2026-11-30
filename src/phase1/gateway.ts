import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { submitSchema } from "./contract.js";
import { Queue } from "./store.js";

export async function gateway(workspace: string, state: string) {
  const queue = new Queue(state, workspace);
  const server = new McpServer({ name: "weft", version: "0.1.0" });
  const transport = new StdioServerTransport();
  const reply = (value: object) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: { ...value },
  });
  const reviewId = z.strictObject({ review_id: z.uuid() });
  server.registerTool("weft.submit", {
    description: "Freeze a committed Git diff and enqueue one independent review.",
    inputSchema: submitSchema,
  }, (data) => reply(queue.submit(data)));
  server.registerTool("weft.get", {
    description: "Get a review, frozen input, attempts, and result.",
    inputSchema: reviewId,
  }, ({ review_id }) => reply(queue.get(review_id)));
  server.registerTool("weft.cancel", {
    description: "Cancel a review by ID.",
    inputSchema: reviewId,
  }, ({ review_id }) => reply(queue.cancel(review_id)));
  server.server.onclose = () => queue.close();
  await server.connect(transport);
  process.stdin.once("end", () => { void server.close(); });
}
