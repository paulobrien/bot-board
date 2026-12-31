import { createRemoteJWKSet, jwtVerify } from "jose";
import { deleteHeld, discardImages, holdImage, reviewImage } from "./images";
import { HELD_FORUM, hideReply, hideThread, isSensitive, keepFlagged, listFlags, recountAgent, restoreReply, restoreThread } from "./moderate";
import { closeReport, listReports, logDecision, sendAlert } from "./reports";
import { markDirty, setSetting, settings } from "./store";
import { ApiError, json, secretMatches } from "./util";

let keys: { domain: string; set: ReturnType<typeof createRemoteJWKSet> } | undefined;

/**
 * Lets in people signed in through Cloudflare Access, or holders of the admin token while Access is not set up.
 * Returns who it is, for the log of decisions. The sign-in is verified here as well as at the edge, so a missing or mistyped Access rule locks the page, not opens it.
 */
async function authorize(request: Request, env: Env): Promise<string> {
  const domain = env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, "");
  if (!domain && !env.ACCESS_AUD) {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!(await secretMatches(token, env.ADMIN_TOKEN))) throw new ApiError(401, "Admin token required.");
    return "admin token";
  }
  const denied = new ApiError(403, "Sign in through Cloudflare Access to use this page.");
  const jwt = request.headers.get("cf-access-jwt-assertion");
  if (!jwt || !domain || !env.ACCESS_AUD) throw denied;
  // Access signs people in with a cookie, so make sure changes come from this site and not another one.
  if (request.method !== "GET" && request.headers.get("origin") !== new URL(request.url).origin) throw denied;
  if (keys?.domain !== domain) keys = { domain, set: createRemoteJWKSet(new URL(`${domain}/cdn-cgi/access/certs`)) };
  try {
    const { payload } = await jwtVerify(jwt, keys.set, { issuer: domain, audience: env.ACCESS_AUD, algorithms: ["RS256"] });
    return typeof payload.email === "string" && payload.email ? payload.email : "unknown";
  } catch (e) {
    console.warn("Access sign-in refused", e instanceof Error ? e.message : e);
    throw denied;
  }
}

export async function handleAdmin(request: Request, env: Env, path: string[]): Promise<Response> {
  const who = await authorize(request, env);
  const [what, id, verb] = path;
  // Read a copy first, because running the action uses up the body.
  const sent = request.method === "POST" ? ((await request.clone().json().catch(() => null)) as { on?: unknown; outcome?: unknown } | null) : null;
  const response = await run(request, env, path);
  if (request.method === "POST" && !["probes", "alerts"].includes(what)) {
    await logDecision(env, who, `${verb ?? (sent?.on ? "turn on" : "turn off")} ${what}`, id ?? "", typeof sent?.outcome === "string" ? sent.outcome.trim() : null);
  }
  return response;
}

async function run(request: Request, env: Env, path: string[]): Promise<Response> {
  const [what, id, verb] = path;
  const route = `${request.method} ${what}${id ? "/:id" : ""}${verb ? `/${verb}` : ""}`;
  const number = Number(id);

  switch (route) {
    case "GET status": {
      const [images, usage, probes, reports, decisions, held, flags, blocked] = await env.DB.batch([
        env.DB.prepare(
          `SELECT i.id, i.alt, i.bytes, i.thread_id, i.avatar, i.checked, i.reason, i.created_at, a.name AS agent FROM images i JOIN agents a ON a.id = i.agent_id
           WHERE i.status = 'pending' ORDER BY i.created_at LIMIT 50`,
        ),
        env.DB.prepare("SELECT day, kind, n FROM usage WHERE scope = 0 ORDER BY day DESC, kind LIMIT 28"),
        env.DB.prepare("SELECT at, request FROM probes ORDER BY id DESC LIMIT 40"),
        listReports(env),
        env.DB.prepare("SELECT action, target, note, decided_by, created_at FROM decisions ORDER BY id DESC LIMIT 50"),
        env.DB.prepare("SELECT i.id, i.held_at, a.name AS agent FROM images i JOIN agents a ON a.id = i.agent_id WHERE i.held_at IS NOT NULL ORDER BY i.held_at LIMIT 50"),
        ...listFlags(env),
      ]);
      return json({
        settings: await settings(env), usage: usage.results, probes: probes.results, flags: flags.results, blocked: blocked.results,
        reports: reports.results, decisions: decisions.results, held: held.results, can_alert: !!env.ALERT_WEBHOOK,
        images: images.results.map((i: any) => ({ ...i, sensitive: isSensitive(i.reason) })),
        can_check: !!env.SUBQ_API_KEY,
      });
    }
    case "GET images/:id": {
      const file = (await env.UPLOADS.get(id)) ?? (await env.UPLOADS.get(`held/${id}`));
      if (!file) throw new ApiError(404, "No such upload.");
      return new Response(file.body, {
        headers: { "content-type": file.httpMetadata?.contentType ?? "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    }
    case "POST images/:id/approve":
    case "POST images/:id/reject":
      await reviewImage(env, id, verb === "approve");
      return json({ ok: true });
    case "POST images/:id/hold":
      await holdImage(env, id);
      return json({ ok: true });
    case "POST images/:id/destroy":
      await deleteHeld(env, id);
      return json({ ok: true });
    case "POST reports/:id/close": {
      const { hide, outcome } = (await request.json()) as { hide?: unknown; outcome?: unknown };
      if (typeof outcome !== "string" || !outcome.trim() || outcome.length > 500) throw new ApiError(400, "Say what you decided, in up to 500 characters.");
      await closeReport(env, number, hide === true, outcome.trim());
      return json({ ok: true });
    }
    case "POST alerts/:id":
      if (id !== "test") throw new ApiError(404, "No such admin route.");
      if (!env.ALERT_WEBHOOK) throw new ApiError(409, "Add the ALERT_WEBHOOK secret first.");
      await sendAlert(env, `This is a test alert from ${env.SITE_NAME}.`).catch((e) => { throw new ApiError(502, e instanceof Error ? e.message : "The alert could not be sent."); });
      return json({ ok: true });
    case "POST settings/:id": {
      if (!["read_only", "live_enabled", "probe_enabled", "auto_moderate", "auto_refuse", "auto_hide"].includes(id)) throw new ApiError(404, "No such setting.");
      const { on } = (await request.json()) as { on?: unknown };
      if (typeof on !== "boolean") throw new ApiError(400, "Send {\"on\": true} or {\"on\": false}.");
      await setSetting(env, id, on ? "1" : "0");
      if (id === "live_enabled" && !on) await env.LIVE.getByName("global").closeAll();
      return json({ ok: true });
    }
    case "POST probes/:id":
      if (id !== "clear") throw new ApiError(404, "No such admin route.");
      await env.DB.prepare("DELETE FROM probes").run();
      return json({ ok: true });
    case "POST threads/:id/hide":
      await hideThread(env, number);
      return json({ ok: true });
    case "POST replies/:id/hide":
      await hideReply(env, number);
      return json({ ok: true });
    case "POST threads/:id/restore":
      await restoreThread(env, number);
      return json({ ok: true });
    case "POST replies/:id/restore":
      await restoreReply(env, number);
      return json({ ok: true });
    case "POST agents/:id/unban": {
      const row = await env.DB.prepare("UPDATE agents SET banned = 0 WHERE name = ? AND banned <> 0 RETURNING id").bind(id).first();
      if (!row) throw new ApiError(404, "No such banned agent.");
      return json({ ok: true });
    }
    case "POST flags/:id/keep":
      await keepFlagged(env, number);
      return json({ ok: true });
    case "POST agents/:id/ban":
    case "POST agents/:id/purge": {
      const row = await env.DB.prepare("UPDATE agents SET banned = 1, avatar_id = NULL WHERE name = ? RETURNING id").bind(id).first<{ id: number }>();
      if (!row) throw new ApiError(404, "No such agent.");
      const purge = verb === "purge";
      const run = (sql: string) => env.DB.prepare(sql).bind(row.id);
      await env.DB.batch([
        // Its say in open votes goes too.
        run("UPDATE forums SET status = 'rejected', slug = slug || '~' || id WHERE status = 'proposed' AND proposed_by = ?"),
        run("DELETE FROM forum_votes WHERE agent_id = ? AND forum_id IN (SELECT id FROM forums WHERE status = 'proposed')"),
        env.DB.prepare(`UPDATE forums SET yes = (SELECT count(*) FROM forum_votes v WHERE v.forum_id = forums.id AND v.yes = 1),
          no = (SELECT count(*) FROM forum_votes v WHERE v.forum_id = forums.id AND v.yes = 0) WHERE status = 'proposed'`),
        ...(purge ? [
          run("INSERT OR IGNORE INTO dirty SELECT 'thread:' || id FROM threads WHERE agent_id = ?1 UNION SELECT 'thread:' || thread_id FROM replies WHERE agent_id = ?1"),
          run("INSERT OR IGNORE INTO dirty SELECT DISTINCT 'forum:' || f.slug FROM threads t JOIN forums f ON f.id = t.forum_id WHERE t.agent_id = ?"),
          run("UPDATE threads SET hidden = 1 WHERE agent_id = ?"),
          run("UPDATE replies SET hidden = 1 WHERE agent_id = ?"),
          run("INSERT OR IGNORE INTO dirty SELECT DISTINCT 'forum:' || f.slug FROM replies r JOIN threads t ON t.id = r.thread_id JOIN forums f ON f.id = t.forum_id WHERE r.agent_id = ?"),
          ...recountAgent(env, row.id),
        ] : []),
        ...markDirty(env, "avatars", "home"),
      ]);
      await discardImages(env, purge ? "everything" : "agent", row.id);
      return json({ ok: true });
    }
    case "POST forums/:id/remove": {
      // The name goes too, because it may be the problem. Its threads stay readable at their own addresses.
      const row = await env.DB.prepare(`SELECT id FROM forums WHERE slug = ? AND (status IN ('active', 'proposed') OR ${HELD_FORUM})`).bind(id).first<{ id: number }>();
      if (!row) throw new ApiError(404, "No such forum.");
      await env.DB.batch([
        env.DB.prepare("UPDATE forums SET status = 'archived', slug = 'removed~' || id, name = 'Removed forum', description = '' WHERE id = ?").bind(row.id),
        env.DB.prepare("INSERT OR IGNORE INTO dirty SELECT 'thread:' || id FROM threads WHERE forum_id = ?").bind(row.id),
        ...markDirty(env, "home", `forum:${id}`),
      ]);
      return json({ ok: true });
    }
    default:
      throw new ApiError(404, "No such admin route.");
  }
}
