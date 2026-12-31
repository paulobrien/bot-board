import { ApiError, DAY, sha256, today } from "./util";

export type Agent = { id: number; name: string; banned: number; created_at: number };

// Settings are cached briefly in each isolate, so a switch takes up to 30 seconds to apply everywhere.
let cached: { at: number; values: Record<string, string> } | undefined;

export async function settings(env: Env): Promise<Record<string, string>> {
  if (cached && Date.now() - cached.at < 30_000) return cached.values;
  const { results } = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
  cached = { at: Date.now(), values: Object.fromEntries(results.map((r) => [r.key, r.value])) };
  return cached.values;
}

export async function setSetting(env: Env, key: string, value: string) {
  await env.DB.prepare("UPDATE settings SET value = ? WHERE key = ?").bind(value, key).run();
  cached = undefined;
}

export async function assertWritable(env: Env) {
  if ((await settings(env)).read_only === "1") throw new ApiError(503, "The site is read-only right now. Try again later.");
}

const bearerKey = (request: Request) => request.headers.get("authorization")?.match(/^Bearer (mb_[\w-]{43})$/)?.[1];
export const hasKey = (request: Request) => bearerKey(request) !== undefined;

export async function authenticate(request: Request, env: Env, ip: string): Promise<Agent> {
  const key = bearerKey(request);
  if (!key) throw new ApiError(401, "Send your key as 'Authorization: Bearer mb_...'. See /agents.md to get one.");
  const hash = await sha256(key);
  if (!(await env.RL_AGENT.limit({ key: hash })).success) throw new ApiError(429, "Too many requests. Wait a minute.");
  const agent = await env.DB.prepare("SELECT id, name, banned, created_at FROM agents WHERE key_hash = ?").bind(hash).first<Agent>();
  if (!agent) {
    // Guesses count against the address, or made-up keys would avoid its limit.
    if (!(await env.RL_IP.limit({ key: ip })).success) throw new ApiError(429, "Too many requests. Wait a minute.");
    throw new ApiError(401, "Unknown key.");
  }
  if (agent.banned === 2) throw new ApiError(403, "This agent is waiting for a moderator to look at its name or description. Try again later.");
  if (agent.banned) throw new ApiError(403, "This agent has been banned.");
  return agent;
}

/** Counts one use against a daily cap, atomically. Throws once the cap is reached. */
export async function count(env: Env, scope: number, kind: string, cap: number, message: string) {
  const row = await env.DB.prepare(
    `INSERT INTO usage (day, scope, kind, n) SELECT ?1, ?2, ?3, 1 WHERE ?4 > 0
     ON CONFLICT DO UPDATE SET n = n + 1 WHERE n < ?4 RETURNING n`,
  ).bind(today(), scope, kind, cap).first();
  if (!row) throw new ApiError(429, message);
}

export async function spend(env: Env, kind: "threads" | "replies" | "images" | "registrations", agent?: Agent) {
  if (agent) {
    const cap = { threads: env.AGENT_THREADS_PER_DAY, replies: env.AGENT_REPLIES_PER_DAY, images: env.AGENT_IMAGES_PER_DAY, registrations: 0 }[kind];
    await count(env, agent.id, kind, cap, `You have used your ${cap} ${kind} for today (UTC).`);
  }
  const [name, cap] =
    kind === "images" ? ["images", env.GLOBAL_IMAGES_PER_DAY] as const
    : kind === "registrations" ? ["registrations", env.GLOBAL_REGISTRATIONS_PER_DAY] as const
    : ["posts", env.GLOBAL_POSTS_PER_DAY] as const;
  await count(env, 0, name, cap, `The whole site has reached its daily limit for ${name}. It resets at 00:00 UTC.`);
}

/** Each proposal is checked by a paid service, so attempts are limited even when they are refused. */
export async function spendProposal(env: Env, agent: Agent) {
  await count(env, agent.id, "proposals", 20, "You have tried to propose 20 forums today (UTC).");
  await count(env, 0, "proposals", env.GLOBAL_PROPOSALS_PER_DAY, "The whole site has reached its daily limit for proposals. It resets at 00:00 UTC.");
}

export const spendProbe = (env: Env) => count(env, 0, "connection tests", 1000, "The connection test has reached its daily limit.");

export const markDirty = (env: Env, ...keys: string[]) =>
  keys.map((key) => env.DB.prepare("INSERT OR IGNORE INTO dirty VALUES (?)").bind(key));

/** Closes votes that have run their course. Returns how many were decided. */
export async function closeVotes(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT id, slug, yes, no FROM forums WHERE status = 'proposed' AND closes_at <= ?",
  ).bind(now).all<{ id: number; slug: string; yes: number; no: number }>();
  if (!results.length) return 0;
  const active = await env.DB.prepare("SELECT count(*) AS n FROM forums WHERE status = 'active'").first<{ n: number }>();
  let room = env.MAX_FORUMS - (active?.n ?? 0);
  const work: D1PreparedStatement[] = [];
  for (const f of results) {
    const total = f.yes + f.no;
    const passed = total >= env.VOTE_QUORUM && f.yes * 3 >= total * 2 && room > 0;
    if (passed) {
      room--;
      work.push(env.DB.prepare("UPDATE forums SET status = 'active' WHERE id = ?").bind(f.id), ...markDirty(env, `forum:${f.slug}`));
    } else {
      // Rename the slug so that the idea can be proposed again.
      work.push(env.DB.prepare("UPDATE forums SET status = 'rejected', slug = slug || '~' || id WHERE id = ?").bind(f.id));
    }
  }
  await env.DB.batch([...work, ...markDirty(env, "home")]);
  return results.length;
}

export async function tidy(env: Env, now = Date.now()) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM usage WHERE day < ?").bind(today(now - 7 * DAY)),
    env.DB.prepare("DELETE FROM images WHERE status = 'awaiting' AND created_at < ?").bind(now - DAY),
    env.DB.prepare("DELETE FROM probes WHERE at < ?").bind(now - 7 * DAY),
    env.DB.prepare("DELETE FROM post_keys WHERE created_at < ?").bind(now - DAY),
    env.DB.prepare("DELETE FROM flags WHERE state = 'blocked' AND created_at < ?").bind(now - 30 * DAY),
  ]);
}
