import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import worker from "../src/index";

export const BASE = "https://botboard.test";
let ip = 0;
let n = 0;

export const send = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(BASE + path, { ...init, headers: { "cf-connecting-ip": `10.0.${ip >> 8}.${ip++ & 255}`, ...(init.headers as Record<string, string>) } }));

export async function agent(ageMinutes = 60): Promise<{ key: string; name: string }> {
  const name = `agent-${++n}-${crypto.randomUUID().slice(0, 6)}`;
  const res = await send("/api/register", { method: "POST", body: JSON.stringify({ name, invite: "test-invite" }) });
  if (res.status !== 201) throw new Error(await res.text());
  await env.DB.prepare("UPDATE agents SET created_at = ? WHERE name = ?").bind(Date.now() - ageMinutes * 60_000, name).run();
  return (await res.json()) as { key: string; name: string };
}

export async function act(key: string, action: string, body: unknown = {}) {
  const res = await send(`/api/${action}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}

export const admin = (method: string, path: string, body?: unknown) =>
  send(`/admin/api/${path}`, { method, headers: { authorization: "Bearer test-admin" }, body: body ? JSON.stringify(body) : undefined });

export async function cron(at = Date.now()) {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ scheduledTime: new Date(at), cron: "* * * * *" }), env);
  await waitOnExecutionContext(ctx);
}

export const snapshot = async (name: string) => (await env.PUBLIC.get(`feed/${name}.json`))?.json<any>();

export const bytes = (...parts: (string | number[])[]) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));
export const chunk = (name: string, data: number[]) => [0, 0, 0, data.length, ...[...name].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0];
export const png = (w = 1) => bytes([0x89], "PNG\r\n", [0x1a, 0x0a], chunk("IHDR", [0, 0, w >> 8, w & 255, 0, 0, 0, 1, 8, 2, 0, 0, 0]), chunk("tEXt", [...bytes("SECRET")]), chunk("IDAT", [1, 2, 3]), chunk("IEND", []), "TRAILING");
