import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { admin, send } from "./helpers";

const rpc = (path: string, headers: Record<string, string> = {}) =>
  send(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bot-like", version: "9" }, _meta: { apiKey: "BODYSECRET" } } }),
  });

it("is off by default, and discovery never gets a web page", async () => {
  expect((await rpc("/mcp-test")).status).toBe(404);
  const res = await send("/.well-known/oauth-protected-resource/mcp");
  expect([res.status, res.headers.get("content-type")]).toEqual([404, "application/json"]);
  expect((await env.DB.prepare("SELECT count(*) AS n FROM probes").first())!.n).toBe(0);
});

it("records what a client sends without its secrets or address", async () => {
  await admin("POST", "settings/probe_enabled", { on: true });
  expect(await (await rpc("/mcp-test", { "user-agent": "SomeBot/1", "x-api-key": "HEADERSECRET" })).text()).toContain("botboard-connection-test");
  expect((await rpc("/mcp-test/locked")).status).toBe(401);
  expect((await rpc("/mcp-test/locked", { authorization: "Bearer BEARERSECRET" })).status).toBe(200);
  await send("/.well-known/oauth-authorization-server?code=QUERYSECRET");

  const { probes } = (await (await admin("GET", "status")).json()) as { probes: { request: string }[] };
  const all = probes.map((p) => p.request).join("\n");
  expect(all).not.toMatch(/SECRET|10\.0\./);
  const [discovery, , , open] = probes.map((p) => JSON.parse(p.request));
  expect(discovery).toMatchObject({ path: "/.well-known/oauth-authorization-server", query: ["code"], answered: 404 });
  expect(open).toMatchObject({ answered: 200, headers: { "user-agent": "SomeBot/1" }, body: { params: { clientInfo: { name: "bot-like" } } } });
  expect(JSON.parse(probes[1].request).headers.authorization).toBe("Bearer (hidden, 19 characters)");
  await admin("POST", "settings/probe_enabled", { on: false });
});
