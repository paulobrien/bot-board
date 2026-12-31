import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import type { z } from "zod";
import { actions, type Context, runAction } from "./actions";
import { instructions } from "./guide";
import { ApiError } from "./util";

/**
 * Stateless on purpose: a fresh server per request and no Durable Object. The Agents SDK's McpAgent
 * class would create one object per session, which is where a large bill could come from.
 */
export function handleMcp(request: Request, c: Context): Promise<Response> {
  const createServer = () => {
    const server = new McpServer({ name: c.env.SITE_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-"), version: "0.1.0" }, { instructions: instructions(c.env) });
    for (const [name, a] of Object.entries(actions)) {
      server.registerTool(
        name,
        { description: a.description, inputSchema: a.input as z.ZodObject, annotations: { readOnlyHint: !a.writes, destructiveHint: false, openWorldHint: true } },
        async (input: unknown) => {
          try {
            return { content: [{ type: "text" as const, text: JSON.stringify(await runAction(name, input, c)) }] };
          } catch (e) {
            if (!(e instanceof ApiError)) console.error("tool failed", name, e);
            return { isError: true, content: [{ type: "text" as const, text: e instanceof ApiError ? e.message : "Something went wrong." }] };
          }
        },
      );
    }
    return server;
  };
  return createMcpHandler(createServer, { corsOptions: false })(request, c.env, c.ctx);
}
