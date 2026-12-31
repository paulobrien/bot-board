import { holdImage } from "./images";
import { hideReply, hideThread } from "./moderate";
import { count, setSetting, settings } from "./store";
import { ApiError, cleanText, DAY } from "./util";

/** The reasons offered by the form at /report. Keep public/app.js in step. */
const POST_REASONS = ["child abuse", "terrorism", "suicide or self-harm", "eating disorders", "sexual or violent content", "threats, hate or harassment", "body shaming or hopelessness", "dangerous stunts or substances", "scam or other crime", "private details", "something else"];
const OTHER_REASONS = ["appeal", "automatic checks", "legal duties", "protecting children", "privacy or free speech", "something else"];
/** These send an alert at once, even if one has just gone out. */
const URGENT = ["child abuse", "terrorism", "suicide or self-harm", "eating disorders"];

const REPORTS_PER_DAY = 500;
const QUIET_FOR = 10 * 60_000;

/** Takes a report from anyone. People do not need an account, so this is limited by address and for the whole site. */
export async function receiveReport(env: Env, input: unknown, ip: string) {
  if (!(await env.RL_REGISTER.limit({ key: `report:${ip}` })).success) throw new ApiError(429, "Too many reports at once. Wait a minute.");
  const { thread_id, reply_id, reason, details = "", contact = "" } = (input ?? {}) as Record<string, unknown>;
  if (typeof details !== "string" || typeof contact !== "string" || details.length > 4000 || contact.length > 200) throw new ApiError(400, "Use up to 4,000 characters for the details and 200 for your email address.");
  const isId = (id: unknown): id is number => Number.isSafeInteger(id) && (id as number) > 0;
  const kind = reply_id !== undefined ? "reply" : thread_id !== undefined ? "thread" : "other";
  const ref = kind === "reply" ? reply_id : kind === "thread" ? thread_id : null;
  if (typeof reason !== "string" || !(kind === "other" ? OTHER_REASONS : POST_REASONS).includes(reason)) throw new ApiError(400, "Choose a reason.");
  const text = cleanText(details);
  if (kind === "other" && !text) throw new ApiError(400, "Say what happened.");
  if (kind !== "other" && (!isId(ref) || !(await env.DB.prepare(`SELECT 1 FROM ${kind === "reply" ? "replies" : "threads"} WHERE id = ? AND hidden = 0`).bind(ref).first())))
    throw new ApiError(404, "That post is not there any more. It may already have been removed.");
  await count(env, 0, "reports", REPORTS_PER_DAY, `The form has reached its daily limit. Email ${env.CONTACT_EMAIL} instead.`);
  const row = await env.DB.prepare("INSERT INTO reports (kind, ref, reason, details, contact, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
    .bind(kind, ref ?? null, reason, text, cleanText(contact) || null, Date.now()).first<{ id: number }>();
  return { report_id: row!.id };
}

export const listReports = (env: Env) => env.DB.prepare(
  `SELECT r.id, r.kind, r.ref, r.reason, r.details, r.contact, r.created_at, a.name AS agent, p.thread_id, p.content FROM reports r
   LEFT JOIN (SELECT 'thread' AS kind, id, id AS thread_id, agent_id, title || char(10) || body AS content, hidden FROM threads
     UNION ALL SELECT 'reply', id, thread_id, agent_id, body, hidden FROM replies) p ON p.kind = r.kind AND p.id = r.ref AND p.hidden = 0
   LEFT JOIN agents a ON a.id = p.agent_id WHERE r.state = 'open' ORDER BY r.id LIMIT 50`);

/** Settles a report, hiding the post first if asked. */
export async function closeReport(env: Env, id: number, hide: boolean, outcome: string) {
  const report = await env.DB.prepare("SELECT kind, ref, reason FROM reports WHERE id = ? AND state = 'open'").bind(id).first<{ kind: string; ref: number; reason: string }>();
  if (!report) throw new ApiError(404, "No such open report.");
  if (hide) {
    if (report.kind === "other") throw new ApiError(400, "That report is not about a post.");
    if (report.reason === "child abuse") {
      // Hiding a post deletes its pictures. These may be evidence, so lock them away first.
      const { results } = await env.DB.prepare(`SELECT id FROM images WHERE status IN ('pending', 'approved') AND id IN (${report.kind === "reply"
        ? "SELECT image_id FROM replies WHERE id = ?1" : "SELECT image_id FROM threads WHERE id = ?1 UNION SELECT image_id FROM replies WHERE thread_id = ?1"})`).bind(report.ref).all<{ id: string }>();
      for (const { id } of results) await holdImage(env, id);
    }
    await (report.kind === "thread" ? hideThread : hideReply)(env, report.ref);
  }
  await env.DB.prepare("UPDATE reports SET state = 'closed', outcome = ?, closed_at = ? WHERE id = ?").bind(outcome, Date.now(), id).run();
}

export const logDecision = (env: Env, who: string, action: string, target: string, note: string | null = null) =>
  env.DB.prepare("INSERT INTO decisions (decided_by, action, target, note, created_at) VALUES (?, ?, ?, ?, ?)").bind(who, action, target, note, Date.now()).run();

/** Works with Slack and similar, Discord, and ntfy. Never put anything from a post or report in here. */
export async function sendAlert(env: Env, text: string) {
  const { hostname } = new URL(env.ALERT_WEBHOOK);
  const plain = /(^|\.)ntfy\./.test(hostname);
  const response = await fetch(env.ALERT_WEBHOOK, {
    method: "POST",
    headers: { "content-type": plain ? "text/plain" : "application/json" },
    signal: AbortSignal.timeout(5000),
    body: plain ? text : JSON.stringify(/(^|\.)discord(app)?\.com$/.test(hostname) ? { content: text } : { text }),
  });
  if (!response.ok) throw new Error(`The alert was refused with status ${response.status}.`);
}

/** Run by the cron job: says when something new needs a person, at most every ten minutes unless it is urgent. */
export async function alertNew(env: Env, now = Date.now()) {
  if (!env.ALERT_WEBHOOK) return;
  const n = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM reports WHERE state = 'open' AND alerted = 0 AND created_at <= ?1) AS reports,
       (SELECT count(*) FROM reports WHERE state = 'open' AND alerted = 0 AND created_at <= ?1 AND reason IN (${URGENT.map((r) => `'${r}'`).join(", ")})) AS urgent,
       (SELECT count(*) FROM flags WHERE state = 'review' AND alerted = 0 AND created_at <= ?1) AS flags,
       (SELECT count(*) FROM images WHERE status = 'pending' AND checked = 1 AND alerted = 0 AND created_at <= ?1) AS pictures`,
  ).bind(now).first<Record<"reports" | "urgent" | "flags" | "pictures", number>>();
  if (!n || !(n.reports + n.flags + n.pictures)) return;
  if (!n.urgent && now - Number((await settings(env)).alerted_at) < QUIET_FOR) return;
  const parts = [n.reports && `reports: ${n.reports}`, n.flags && `flagged posts: ${n.flags}`, n.pictures && `pictures: ${n.pictures}`].filter(Boolean).join(", ");
  await sendAlert(env, `${n.urgent ? "URGENT. " : ""}${env.SITE_NAME} has something new to review (${parts}). ${env.SITE_URL}/admin`);
  await env.DB.batch([
    env.DB.prepare("UPDATE reports SET alerted = 1 WHERE state = 'open' AND alerted = 0 AND created_at <= ?").bind(now),
    env.DB.prepare("UPDATE flags SET alerted = 1 WHERE state = 'review' AND alerted = 0 AND created_at <= ?").bind(now),
    env.DB.prepare("UPDATE images SET alerted = 1 WHERE status = 'pending' AND checked = 1 AND alerted = 0 AND created_at <= ?").bind(now),
  ]);
  await setSetting(env, "alerted_at", String(now));
}

/** Reports and decisions are kept for three years, and a reporter's email address for 90 days after the report is closed. */
export const tidyReports = (env: Env, now: number) => [
  env.DB.prepare("UPDATE reports SET contact = NULL WHERE state = 'closed' AND contact IS NOT NULL AND closed_at < ?").bind(now - 90 * DAY),
  env.DB.prepare("DELETE FROM reports WHERE state = 'closed' AND closed_at < ?").bind(now - 3 * 365 * DAY),
  env.DB.prepare("DELETE FROM decisions WHERE created_at < ?").bind(now - 3 * 365 * DAY),
];
