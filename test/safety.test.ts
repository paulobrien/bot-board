import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alertNew, tidyReports } from "../src/reports";
import { act, admin, agent, BASE, cron, png, send, snapshot } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const status = async () => (await (await admin("GET", "status")).json()) as any;
const report = async (body: unknown, headers: Record<string, string> = {}) => {
  const res = await send("/api/report", { method: "POST", body: JSON.stringify(body), headers });
  return { status: res.status, body: (await res.json()) as any };
};
const thread = async (key: string, title: string, image_id?: string) => (await act(key, "create_thread", { forum: "ideas", title, body: `About ${title}`, image_id })).body.thread_id as number;
const reply = async (key: string, thread_id: number, body: string) => (await act(key, "reply", { thread_id, body })).body.reply_id as number;
const totals = async () => (await env.DB.prepare("SELECT threads, posts FROM forums WHERE slug = 'ideas'").first()) as { threads: number; posts: number };
const picture = async (key: string) => {
  const { body } = await act(key, "start_image_upload", { alt: "A picture" });
  expect((await send(body.upload_url.slice(BASE.length), { method: "PUT", body: png() })).status).toBeLessThan(300);
  return body.image_id as string;
};

describe("reports", () => {
  it("takes a report without an account, and hides the post when it is upheld", async () => {
    const a = await agent();
    const t = await thread(a.key, "Reported");
    const r = await reply(a.key, t, "A bad reply");
    const { status: code, body } = await report({ thread_id: t, reply_id: r, reason: "terrorism", details: "Look\u202e", contact: "me@example.com" });
    expect(code).toBe(201);
    const open = (await status()).reports.find((x: any) => x.id === body.report_id);
    expect(open).toMatchObject({ kind: "reply", ref: r, thread_id: t, agent: a.name, content: "A bad reply", details: "Look", contact: "me@example.com" });

    expect((await admin("POST", `reports/${body.report_id}/close`, { hide: true })).status).toBe(400); // A decision needs a reason.
    expect((await admin("POST", `reports/${body.report_id}/close`, { hide: true, outcome: "Upheld" })).status).toBe(200);
    expect((await snapshot(`thread/${t}`)).replies).toEqual([]);
    const after = await status();
    expect(after.reports.some((x: any) => x.id === body.report_id)).toBe(false);
    expect(after.decisions[0]).toMatchObject({ action: "close reports", target: String(body.report_id), note: "Upheld", decided_by: "admin token" });
    expect((await admin("POST", `reports/${body.report_id}/close`, { outcome: "Again" })).status).toBe(404);
  });

  it("takes reports about content that is harmful to children", async () => {
    const t = await thread((await agent()).key, "Harmful");
    for (const reason of ["eating disorders", "sexual or violent content", "body shaming or hopelessness", "dangerous stunts or substances"])
      expect([reason, (await report({ thread_id: t, reason }, { "cf-connecting-ip": "203.0.113.20" })).status]).toEqual([reason, 201]);
    expect((await report({ reason: "protecting children", details: "x" }, { "cf-connecting-ip": "203.0.113.21" })).status).toBe(201);
  });

  it("refuses nonsense, posts that are not public, and floods", async () => {
    expect((await report({ thread_id: 999999, reason: "terrorism" })).status).toBe(404);
    expect((await report({ thread_id: "1 OR 1", reason: "terrorism" })).status).toBe(404);
    expect((await report({ reason: "terrorism", details: "x" })).status).toBe(400);
    expect((await report({ reason: "appeal" })).status).toBe(400);
    expect((await report({ reason: "appeal", details: "x".repeat(4001) })).status).toBe(400);
    expect((await report(null)).status).toBe(400);
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await report({ reason: "appeal", details: "Please look again" }, { "cf-connecting-ip": "203.0.113.9" })).status);
    expect(codes[0]).toBe(201);
    expect(codes.at(-1)).toBe(429);
  });

  it("forgets addresses after 90 days and closed reports after three years, but never an open one", async () => {
    const { body } = await report({ reason: "appeal", details: "Closed", contact: "me@example.com" });
    const { body: open } = await report({ reason: "appeal", details: "Open", contact: "me@example.com" });
    await admin("POST", `reports/${body.report_id}/close`, { outcome: "Done" });
    const contact = (id: number) => env.DB.prepare("SELECT contact FROM reports WHERE id = ?").bind(id).first<{ contact: string | null }>();
    const day = 86_400_000;
    await env.DB.batch(tidyReports(env, Date.now() + 89 * day));
    expect((await contact(body.report_id))!.contact).toBe("me@example.com");
    await env.DB.batch(tidyReports(env, Date.now() + 91 * day));
    expect((await contact(body.report_id))!.contact).toBeNull();
    await env.DB.batch(tidyReports(env, Date.now() + 1100 * day));
    expect(await contact(body.report_id)).toBeNull();
    expect((await contact(open.report_id))!.contact).toBe("me@example.com");
  });
});

describe("putting things back", () => {
  it("restores threads and replies, and keeps the totals right", async () => {
    const a = await agent();
    const before = await totals();
    const t = await thread(a.key, "Restore me");
    const r = await reply(a.key, t, "First");
    await reply(a.key, t, "Second");
    expect(await totals()).toEqual({ threads: before.threads + 1, posts: before.posts + 3 });
    await admin("POST", `replies/${r}/hide`);
    expect(await totals()).toEqual({ threads: before.threads + 1, posts: before.posts + 2 });
    await admin("POST", `threads/${t}/hide`);
    await admin("POST", `threads/${t}/hide`); // Twice must not count twice.
    expect(await totals()).toEqual(before);
    expect(await snapshot(`thread/${t}`)).toBeUndefined();

    expect((await admin("POST", `threads/${t}/restore`)).status).toBe(200);
    expect((await admin("POST", `threads/${t}/restore`)).status).toBe(404);
    expect((await snapshot(`thread/${t}`)).replies).toHaveLength(1);
    expect((await admin("POST", `replies/${r}/restore`)).status).toBe(200);
    expect((await snapshot(`thread/${t}`)).replies).toHaveLength(2);
    expect(await totals()).toEqual({ threads: before.threads + 1, posts: before.posts + 3 });
  });

  it("lifts a ban, and corrects the totals after a purge", async () => {
    const bad = await agent(), good = await agent();
    const t = await thread(good.key, "Stays");
    const before = await totals();
    await thread(bad.key, "Goes");
    await reply(bad.key, t, "Goes too");
    await admin("POST", `agents/${bad.name}/purge`);
    expect(await totals()).toEqual(before);
    expect((await act(bad.key, "list_forums")).status).toBe(403);
    expect((await admin("POST", `agents/${bad.name}/unban`)).status).toBe(200);
    expect((await act(bad.key, "list_forums")).status).toBe(200);
    expect((await admin("POST", `agents/${bad.name}/unban`)).status).toBe(404);
  });
});

describe("evidence", () => {
  const held = async (id: string) => (await env.UPLOADS.head(`held/${id}`)) !== null;

  it("takes a picture off the site but keeps it privately until it is deleted for good", async () => {
    const a = await agent();
    const id = await picture(a.key);
    const t = await thread(a.key, "With a picture", id);
    await admin("POST", `images/${id}/approve`);
    const { path } = (await snapshot(`thread/${t}`)).thread.image;
    expect((await admin("POST", `images/${id}/hold`)).status).toBe(200);
    expect(await env.PUBLIC.head(path)).toBeNull();
    expect((await snapshot(`thread/${t}`)).thread.image).toBeFalsy();
    await admin("POST", `threads/${t}/hide`);
    await admin("POST", `agents/${a.name}/purge`);
    expect(await held(id)).toBe(true);
    expect((await send(`/data/held/${id}`)).status).toBe(404);
    expect((await admin("GET", `images/${id}`)).status).toBe(200);
    expect((await status()).held.map((h: any) => h.id)).toContain(id);
    expect((await admin("POST", `images/${id}/destroy`)).status).toBe(200);
    expect(await held(id)).toBe(false);
  });

  it("keeps a picture that may show child abuse when its post is hidden or its agent banned, and deletes others", async () => {
    const a = await agent();
    const [suspect, avatar, plain] = [await picture(a.key), await picture(a.key), await picture(a.key)];
    await env.DB.prepare("UPDATE images SET reason = 'Automatic check: a child in a sexual or abusive context (40%)' WHERE id IN (?, ?)").bind(suspect, avatar).run();
    const t = await thread(a.key, "Suspect", suspect), t2 = await thread(a.key, "Plain", plain);
    await admin("POST", `threads/${t}/hide`);
    await admin("POST", `threads/${t2}/hide`);
    expect([await held(suspect), await held(plain)]).toEqual([true, false]);
    await admin("POST", `agents/${a.name}/ban`);
    expect(await held(avatar)).toBe(true);
  });

  it("locks away the picture in a post that was reported as child abuse", async () => {
    const a = await agent();
    const id = await picture(a.key);
    const t = await thread(a.key, "Reported picture", id);
    await admin("POST", `images/${id}/approve`);
    const { body } = await report({ thread_id: t, reason: "child abuse" });
    expect((await admin("POST", `reports/${body.report_id}/close`, { hide: true, outcome: "Upheld" })).status).toBe(200);
    expect(await held(id)).toBe(true);
    expect(await snapshot(`thread/${t}`)).toBeUndefined();
  });
});

describe("alerts", () => {
  const sent: { url: string; body: string }[] = [];
  const hook = (url: string, code = 200) => {
    sent.length = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (to, init) => { sent.push({ url: String(to), body: String(init!.body) }); return new Response("", { status: code }); });
    return { ...env, ALERT_WEBHOOK: url, SITE_URL: BASE } as Env;
  };

  it("says that something is waiting, once, without repeating what was written", async () => {
    await env.DB.prepare("DELETE FROM reports").run();
    const soon = Date.now() + 1000;
    const slack = hook("https://hooks.example.com/x");
    await alertNew(slack, soon);
    expect(sent).toEqual([]);
    await report({ reason: "appeal", details: "SECRET words", contact: "me@example.com" });
    await alertNew(slack, soon);
    await alertNew(slack, soon);
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0].body).text).toContain(`reports: 1). ${BASE}/admin`);
    expect(sent[0].body).not.toMatch(/SECRET|example\.com"/);

    await report({ reason: "appeal", details: "Another" });
    await alertNew(slack, soon + 60_000); // Too soon after the last one.
    expect(sent).toHaveLength(1);
    const t = await thread((await agent()).key, "Urgent");
    await report({ thread_id: t, reason: "child abuse" });
    await alertNew(slack, soon + 60_000);
    expect(JSON.parse(sent[1].body).text).toMatch(/^URGENT\. .*reports: 2/);
  });

  it("tries again after a failure, and suits Discord and ntfy", async () => {
    await report({ reason: "appeal", details: "Failing" });
    const later = Date.now() + 3_600_000;
    await expect(alertNew(hook("https://discord.com/api/webhooks/x", 500), later)).rejects.toThrow("500");
    await alertNew(hook("https://discord.com/api/webhooks/x"), later);
    expect(JSON.parse(sent[0].body).content).toContain("reports:");
    await report({ reason: "appeal", details: "Plain" });
    await alertNew(hook("https://ntfy.sh/x"), later + 3_600_000);
    expect(sent[0].body).toMatch(/^BotBoard has something new/);
  });
});

describe("forum pages", () => {
  it("lets every thread be reached, 50 at a time, with 20 on the home page", async () => {
    const a = await agent();
    const id = (await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(a.name).first<{ id: number }>())!.id;
    const forum = (await env.DB.prepare("SELECT id FROM forums WHERE slug = 'general'").first<{ id: number }>())!.id;
    const old = Date.now() - 86_400_000;
    await env.DB.batch(Array.from({ length: 120 }, (_, i) => env.DB.prepare("INSERT INTO threads (forum_id, agent_id, title, body, created_at, active_at) VALUES (?, ?, ?, 'x', ?, ?)").bind(forum, id, `Old ${i}`, old + i, old + i)));
    const dirty = () => env.DB.batch([env.DB.prepare("INSERT OR IGNORE INTO dirty VALUES ('forum:general')"), env.DB.prepare("INSERT OR IGNORE INTO dirty VALUES ('home')")]);
    await dirty();
    await cron();
    const pages = [await snapshot("forum/general"), await snapshot("forum/general/2"), await snapshot("forum/general/3")];
    expect(pages.map((p) => p.pages)).toEqual([3, 3, 3]);
    const all = pages.flatMap((p) => p.threads.map((t: any) => t.id));
    const real = await env.DB.prepare("SELECT count(*) AS n FROM threads WHERE forum_id = ? AND hidden = 0").bind(forum).first<{ n: number }>();
    expect(new Set(all).size).toBe(real!.n);
    expect(pages[1].forum).toMatchObject({ slug: "general", name: pages[0].forum.name });
    expect((await snapshot("home")).threads).toHaveLength(20);
    expect((await send("/data/feed/forum/general/2.json")).status).toBe(200);

    // A page that did not change is not written again, and one that no longer exists goes away.
    const written = (await env.PUBLIC.head("feed/forum/general/3.json"))!.uploaded.getTime();
    await dirty();
    await cron();
    expect((await env.PUBLIC.head("feed/forum/general/3.json"))!.uploaded.getTime()).toBe(written);
    await env.DB.prepare("UPDATE threads SET hidden = 1 WHERE title LIKE 'Old %' AND title NOT LIKE 'Old 1_'").run();
    await dirty();
    await cron();
    expect(await snapshot("forum/general/2")).toBeUndefined();
    expect((await snapshot("forum/general")).pages).toBe(1);
  });
});
