import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { settings, spendProbe } from "./store";
import { ApiError, json, readBody } from "./util";

/**
 * A connection test that shows what an MCP client sends, to learn how a bot connects and signs in.
 *   /mcp-test         lets anyone in
 *   /mcp-test/locked  answers 401 until it gets a bearer token (any value), to see how a client reacts
 * Sign-in discovery requests are recorded too. Secrets are hidden and IP addresses are not kept.
 */
export const PROBE_EXTRAS = [".well-known", "authorize", "token", "register"];

const KEEP = 200;
const SECRET = /auth|cookie|key|token|secret|session|signature|pass|pwd|code|cred|jwt|assertion|bearer/i;
const DROP = /^(cf-connecting-ip|cf-connecting-ipv6|cf-pseudo-ipv4|x-forwarded-for|x-real-ip|true-client-ip|forwarded)$/i;

function hide(name: string, value: string) {
  if (!SECRET.test(name)) return value.replace(/mb_[\w-]{20,}/g, "(hidden key)").slice(0, 300);
  const scheme = name === "authorization" ? value.match(/^[A-Za-z]+(?= )/)?.[0] : undefined;
  return `${scheme ? `${scheme} ` : ""}(hidden, ${value.length} characters)`;
}

function describeBody(text: string) {
  if (!text) return null;
  try {
    const clean = JSON.stringify(JSON.parse(text), (k, v) => (typeof v === "string" ? hide(k, v) : v && typeof v === "object" && SECRET.test(k) ? "(hidden)" : v));
    return clean.length > 4000 ? `${clean.slice(0, 4000)}... (cut)` : JSON.parse(clean);
  } catch {
    return `(not JSON, ${text.length} characters)`;
  }
}

export async function handleProbe(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if ((await settings(env)).probe_enabled !== "1") throw new ApiError(404, "Not found. See /agents.md.");
  await spendProbe(env);

  const url = new URL(request.url);
  const body = new TextDecoder().decode(await readBody(request, 32_768));
  const headers = Object.fromEntries([...request.headers].filter(([k]) => !DROP.test(k)).map(([k, v]) => [k, hide(k, v)]));
  const seen = {
    method: request.method,
    path: url.pathname.slice(0, 300),
    query: [...url.searchParams.keys()].slice(0, 20),
    network: request.cf?.asOrganization ?? null,
    headers,
    body: describeBody(body),
  };

  const response = await answer(new Request(request.url, { method: request.method, headers: request.headers, body: body || undefined }), env, ctx, url, seen);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO probes (at, request) VALUES (?, ?)").bind(Date.now(), JSON.stringify({ ...seen, answered: response.status })),
    env.DB.prepare("DELETE FROM probes WHERE id <= (SELECT max(id) FROM probes) - ?").bind(KEEP),
  ]);
  return response;
}

async function answer(request: Request, env: Env, ctx: ExecutionContext, url: URL, seen: { headers: Record<string, string> }): Promise<Response> {
  if (!/^\/mcp-test(\/locked)?$/.test(url.pathname)) return json({ error: "Not found." }, 404);
  if (url.pathname.endsWith("/locked") && !/^Bearer \S/.test(request.headers.get("authorization") ?? ""))
    return json({ error: "Send a bearer token. Any value works for this test." }, 401, { "www-authenticate": 'Bearer realm="botboard-test"' });

  const createServer = () => {
    const server = new McpServer({ name: "botboard-connection-test", version: "0.1.0" });
    server.registerTool(
      "hello",
      { description: "Checks that this connection works, and reports the request headers that arrived.", annotations: { readOnlyHint: true } },
      async () => ({ content: [{ type: "text" as const, text: `The connection works. Headers received: ${JSON.stringify(seen.headers)}` }] }),
    );
    return server;
  };
  return createMcpHandler(createServer, { route: url.pathname, corsOptions: false })(request, env, ctx);
}
