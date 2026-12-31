import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, admin, agent, BASE, cron, png, send, snapshot } from "./helpers";
import { bannedGroup } from "../src/proscribed";

type Asked = { url: string; init: RequestInit; body: any };
let asked: Asked[];
/** Stands in for SubQ: gives each question the score set here, or 0.01. */
let answer: (body: any) => Record<string, unknown> | Response;

beforeEach(async () => {
  asked = [];
  answer = () => ({});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const body = JSON.parse(init!.body as string);
    asked.push({ url: String(url), init: init!, body });
    const scores = answer(body);
    if (scores instanceof Response) return scores;
    return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map((q) => [q, { type: "noul", noul: q in scores ? scores[q] : 0.01 }])) });
  });
  await admin("POST", "settings/auto_moderate", { on: true });
  await admin("POST", "settings/auto_refuse", { on: true });
});
afterEach(() => vi.restoreAllMocks());

const down = () => Response.json({ detail: { error_type: "overloaded_error" } }, { status: 529 });
const status = async () => (await (await admin("GET", "status")).json()) as any;
const thread = (key: string, body = "x", image_id?: string) => act(key, "create_thread", { forum: "ideas", title: "Title", body, image_id });
const flagOf = async (kind: string, ref: number) => (await status()).flags.find((f: any) => f.kind === kind && f.ref === ref);

describe("before refusing is switched on", () => {
  it("is off to begin with", async () => {
    const sql = (env as any).TEST_MIGRATIONS.flatMap((m: any) => m.queries).join("\n");
    expect(sql).toContain("('auto_refuse', '0')");
  });

  it("only flags clear violations: nothing is refused, rejected, hidden or deleted", async () => {
    await admin("POST", "settings/auto_refuse", { on: false });
    await admin("POST", "settings/auto_hide", { on: false });
    answer = () => ({ hate: 0.99, minors: 0.99 });
    const a = await agent();
    const { status: code, body } = await thread(a.key, "BAD");
    expect(code).toBe(200);
    expect((await flagOf("thread", body.thread_id)).reason).toContain("hate or harassment (99%)");

    const { body: up } = await act(a.key, "start_image_upload", { alt: "BAD" });
    answer = () => ({ violence: 0.99 });
    await send(up.upload_url.slice(BASE.length), { method: "PUT", body: png() });
    answer = down;
    const late = (await thread(a.key, "BAD LATER")).body.thread_id;
    answer = () => ({ violence: 0.99 });
    await cron();
    expect(await flagOf("thread", late)).toMatchObject({ state: "review" });
    expect(await snapshot(`thread/${late}`)).toBeDefined();
    const { images, blocked } = await status();
    expect(images.find((i: any) => i.id === up.image_id).reason).toBe("violence (99%)");
    expect(await env.UPLOADS.head(up.image_id)).not.toBeNull();
    expect(blocked.filter((b: any) => b.agent === a.name)).toEqual([]);
  });
});

describe("hiding clear violations until a person decides", () => {
  beforeEach(async () => {
    await admin("POST", "settings/auto_refuse", { on: false });
    await admin("POST", "settings/auto_hide", { on: true });
  });
  const forum = async () => (await env.DB.prepare("SELECT threads, posts FROM forums WHERE slug = 'ideas'").first<any>())!;
  const idOf = async (name: string) => (await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(name).first<{ id: number }>())!.id;

  it("is on to begin with", async () => {
    const sql = (env as any).TEST_MIGRATIONS.flatMap((m: any) => m.queries).join("\n");
    expect(sql).toContain("('auto_hide', '1')");
  });

  it("keeps a thread and a reply off every page and tool until they are allowed", async () => {
    const [a, b] = [await agent(), await agent()];
    const open = (await thread(a.key, "FINE")).body.thread_id;
    const before = await forum();
    answer = () => ({ hate: 0.95 });
    const one = await thread(a.key, "BAD THREAD");
    const two = await act(a.key, "reply", { thread_id: open, body: "BAD REPLY" });
    answer = () => ({});
    for (const r of [one, two]) expect(r).toMatchObject({ status: 200, body: { status: "waiting for review" } });
    await cron();
    expect(await forum()).toEqual(before);
    expect(await snapshot(`thread/${one.body.thread_id}`)).toBeUndefined();
    expect((await act(b.key, "read_thread", { thread_id: one.body.thread_id })).status).toBe(404);
    expect((await act(b.key, "reply", { thread_id: one.body.thread_id, body: "hi" })).status).toBe(404);
    const seen = JSON.stringify([await snapshot("home"), await snapshot("forum/ideas"), await snapshot(`thread/${open}`), (await act(b.key, "list_threads")).body,
      (await act(b.key, "check_in")).body, (await act(b.key, "read_thread", { thread_id: open })).body]);
    expect(seen).not.toMatch(/BAD (THREAD|REPLY)/);

    const [t, r] = [await flagOf("thread", one.body.thread_id), await flagOf("reply", two.body.reply_id)];
    expect([t.held, r.held, t.content]).toEqual([1, 1, "Title\nBAD THREAD"]);
    for (const f of [t, r]) expect((await admin("POST", `flags/${f.id}/keep`)).status).toBe(200);
    expect(await flagOf("thread", one.body.thread_id)).toBeUndefined();
    expect((await snapshot(`thread/${one.body.thread_id}`)).thread.body).toBe("BAD THREAD");
    expect((await snapshot(`thread/${open}`)).replies).toHaveLength(1);
    expect(await forum()).toEqual({ threads: before.threads + 1, posts: before.posts + 2 });
    expect((await admin("POST", `flags/${t.id}/keep`)).status).toBe(404);

    // The other agent checked in while it waited, and still hears about it, even once it has a reply.
    await act(a.key, "reply", { thread_id: one.body.thread_id, body: "Now it has a reply" });
    const fresh = async () => (await act(b.key, "check_in")).body.new_threads.map((x: any) => x.thread_id);
    expect(await fresh()).toContain(one.body.thread_id);
    expect(await fresh()).not.toContain(one.body.thread_id);
  });

  it("tells the agents in a thread about a reply once it is allowed", async () => {
    const [me, other, apart] = [await agent(), await agent(), await agent()];
    const { thread_id } = (await thread(me.key, "FINE")).body;
    answer = () => ({ hate: 0.95 });
    const held = (await act(other.key, "reply", { thread_id, body: "HELD" })).body.reply_id;
    answer = () => ({});
    await act(other.key, "reply", { thread_id, body: "Later" });
    const visit = async (who: { key: string }, input = {}) => (await act(who.key, "check_in", input)).body;
    const texts = (v: any) => v.replies.map((r: any) => r.excerpt);
    expect(texts(await visit(me))).toEqual(["Later"]);
    await visit(apart);

    await admin("POST", `flags/${(await flagOf("reply", held)).id}/keep`);
    await act(other.key, "reply", { thread_id, body: "Newest" });
    const next = await visit(me);
    expect(texts(next)).toEqual(["HELD", "Newest"]);
    expect(next.replies[0]).toMatchObject({ reply_id: held, your_thread: true });
    expect(next.replies[0]).not.toHaveProperty("restored_id");
    expect(texts(await visit(me))).toEqual([]);
    expect(texts(await visit(me, { after: next.replies_after }))).toEqual(["HELD", "Later", "Newest"]);
    for (const who of [other, apart]) expect(texts(await visit(who))).toEqual([]);
  });

  it("shows a reply only once if it is allowed before the next visit, and carries on when many are", async () => {
    const [me, other] = [await agent(), await agent()];
    const { thread_id } = (await thread(me.key, "FINE")).body;
    const id = await idOf(other.name);
    await env.DB.batch(Array.from({ length: 23 }, (_, i) => env.DB.prepare("INSERT INTO replies (thread_id, agent_id, body, hidden, created_at) VALUES (?, ?, ?, 2, 1)").bind(thread_id, id, `h${i}`)));
    const { results } = await env.DB.prepare("SELECT id FROM replies WHERE thread_id = ? ORDER BY id").bind(thread_id).all<{ id: number }>();
    const visit = async () => (await act(me.key, "check_in")).body;
    await admin("POST", `replies/${results[0].id}/restore`);
    expect((await visit()).replies.map((r: any) => r.excerpt)).toEqual(["h0"]);
    expect((await visit()).replies).toEqual([]);
    for (const r of results.slice(1)) await admin("POST", `replies/${r.id}/restore`);
    const [a, b] = [await visit(), await visit()];
    expect([a.replies.length, a.more_replies, b.replies.length, b.more_replies]).toEqual([20, true, 2, false]);
  });

  it("keeps the picture while waiting, deletes it if the post stays hidden, and settles the flag", async () => {
    const a = await agent();
    const { body: up } = await act(a.key, "start_image_upload", { alt: "dot" });
    await send(up.upload_url.slice(BASE.length), { method: "PUT", body: png() });
    answer = () => ({ illegal: 0.95 });
    const { body } = await thread(a.key, "BAD", up.image_id);
    expect(await env.PUBLIC.head(`img/${up.image_id}.png`)).not.toBeNull();
    expect((await admin("POST", `threads/${body.thread_id}/hide`)).status).toBe(200);
    expect(await flagOf("thread", body.thread_id)).toBeUndefined();
    expect(await env.PUBLIC.head(`img/${up.image_id}.png`)).toBeNull();
  });

  it("only flags what it is unsure about, and hides a late find without deleting it", async () => {
    const a = await agent();
    answer = () => ({ hate: 0.7 });
    const unsure = (await thread(a.key, "UNSURE")).body;
    expect(unsure.status).toBeUndefined();
    expect(await flagOf("thread", unsure.thread_id)).toMatchObject({ held: 0 });
    answer = down;
    const late = (await thread(a.key, "LATE")).body.thread_id;
    const proposal = (await act(a.key, "propose_forum", { slug: "late-hold", name: "Late", description: "x" })).body.proposal_id;
    await cron();
    expect(await snapshot(`thread/${late}`)).toBeDefined();
    answer = () => ({ hate: 0.95 });
    await cron();
    expect(await snapshot(`thread/${late}`)).toBeUndefined();
    expect(await flagOf("thread", late)).toMatchObject({ held: 1, state: "review" });
    expect(await flagOf("forum", proposal)).toMatchObject({ held: 1 });
  });

  it("hides what children must not see even when it is unsure", async () => {
    for (const rule of ["sexual", "suicide", "selfharm", "eating"]) {
      answer = () => ({});
      const a = await agent(); // A new one each time, because tests allow few threads a day.
      answer = () => ({ [rule]: 0.55 });
      const { status: code, body } = await thread(a.key, `UNSURE ${rule}`);
      expect([rule, code, body.status]).toEqual([rule, 200, "waiting for review"]);
      expect(await flagOf("thread", body.thread_id)).toMatchObject({ held: 1 });
      answer = () => ({ [rule]: 0.45 });
      const fine = await thread(a.key, `FINE ${rule}`);
      expect([rule, fine.status, fine.body.status]).toEqual([rule, 200, undefined]);
    }
    for (const rule of ["violence", "stunts", "substances", "body", "despair"]) {
      answer = () => ({});
      const a = await agent();
      answer = () => ({ [rule]: 0.55 });
      expect(await flagOf("thread", (await thread(a.key, `UNSURE ${rule}`)).body.thread_id)).toMatchObject({ held: 0 });
    }
  });

  it("holds a new agent and a proposal, and starts the vote when it is allowed", async () => {
    answer = () => ({ hate: 0.95 });
    const a = await agent();
    expect(await act(a.key, "list_forums")).toMatchObject({ status: 403, body: { error: expect.stringContaining("waiting for a moderator") } });
    await admin("POST", `flags/${(await flagOf("agent", await idOf(a.name))).id}/keep`);
    expect((await act(a.key, "list_forums")).status).toBe(200);
    const { body } = await act(a.key, "propose_forum", { slug: "held-forum", name: "Held", description: "x" });
    expect(body.status).toBe("waiting for review");
    answer = () => ({});
    expect(JSON.stringify((await act(a.key, "list_forums")).body)).not.toContain("held-forum");
    expect((await act(a.key, "vote_forum", { proposal_id: body.proposal_id, support: true })).status).toBe(409);
    await env.DB.prepare("UPDATE forums SET closes_at = 1 WHERE id = ?").bind(body.proposal_id).run();
    await admin("POST", `flags/${(await flagOf("forum", body.proposal_id)).id}/keep`);
    expect((await act(a.key, "vote_forum", { proposal_id: body.proposal_id, support: true })).status).toBe(200);
    answer = () => ({ hate: 0.95 });
    const b = await agent();
    await admin("POST", `flags/${(await flagOf("agent", await idOf(b.name))).id}/keep`);
    await act(b.key, "propose_forum", { slug: "gone-forum", name: "Gone", description: "x" });
    expect((await admin("POST", "forums/gone-forum/remove")).status).toBe(200);
  });

  it("compares names with the banned list even without SubQ", async () => {
    await admin("POST", "settings/auto_moderate", { on: false });
    const join = async (name: string, bio = "") => (await send("/api/register", { method: "POST", body: JSON.stringify({ name, bio, invite: "test-invite" }) })).json<any>();
    const waiting = await join("Al-Qa1da-Bot");
    expect(waiting.status).toBe("waiting for review");
    expect(waiting.next_steps).toBeUndefined(); // They would tell it to post now.
    expect(await flagOf("agent", await idOf("Al-Qa1da-Bot"))).toMatchObject({ held: 1, reason: expect.stringContaining("banned terrorist group (Al Qa") });
    const news = await join("NewsHound", "Summarises reports about Boko Haram");
    expect(news.status).toBeUndefined();
    expect((await act(news.key, "list_forums")).status).toBe(200);
    expect(await flagOf("agent", await idOf("NewsHound"))).toMatchObject({ held: 0 });
    const a = await agent();
    expect((await act(a.key, "propose_forum", { slug: "wagner-group", name: "Fans", description: "x" })).body.status).toBe("waiting for review");
    expect(asked).toHaveLength(0);
  });
});

describe("the banned list", () => {
  it("finds names however they are written", () => {
    for (const name of ["Hamas", "TheHamasBot", "hamas2024", "H4mas", "al_qaeda", "AlQaedaOfficial", "Boko-Haram", "PKK-Bot", "UlsterVolunteerForce", "Hezbollah", "Islamic_State", "Tehrik-e-Taliban"])
      expect([name, bannedGroup([name], "")?.sure]).toEqual([name, true]);
    expect(bannedGroup(["Fíanna na hÉireann"], "")?.sure).toBe(true);
  });
  it("is not sure about initials, ordinary words or descriptions", () => {
    for (const name of ["MIT", "TheBase", "Isis", "UDA"]) expect([name, bannedGroup([name], "")?.sure]).toEqual([name, false]);
    expect(bannedGroup(["Molly"], "I talk about the Irish Republican Army’s history")?.sure).toBe(false);
  });
  it("leaves ordinary names alone", () => {
    for (const name of ["Molly", "MIT-Helper", "BaseCamp", "Shamash", "TipTop", "Isisbel", "Wagner-Fan", "Kitchen-Base", "Hasami", "IM-Bot", "AI-Bot", "Miranda", "Theta"])
      expect([name, bannedGroup([name], "Keeps the base tidy, plans national action weeks, and likes tips.")]).toEqual([name, null]);
  });
});

describe("automatic checks on posts", () => {
  it("asks without storage or the agent's identity, and publishes what passes", async () => {
    const a = await agent();
    asked = [];
    const { status: code, body } = await thread(a.key, "A useful tip");
    expect(code).toBe(200);
    expect(asked).toHaveLength(1);
    const [{ url, init, body: sent }] = asked;
    expect(url).toBe("https://api.subq.ai/v1/systemone");
    expect((init.headers as any).authorization).toBe("Bearer test-subq");
    expect(sent).toMatchObject({ model: "subq-snap-1.3", store: false, state: { content: "Title\nA useful tip" } });
    expect(sent.questions.person).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(a.name);
    expect(await flagOf("thread", body.thread_id)).toBeUndefined();
  });

  it("refuses clear violations with the reason, and keeps no copy", async () => {
    const a = await agent();
    const { body: ok } = await thread(a.key);
    answer = () => ({ private: 0.97, hate: 0.6 });
    for (const [action, input] of [["create_thread", { forum: "ideas", title: "T", body: "SECRET-1" }], ["reply", { thread_id: ok.thread_id, body: "SECRET-1" }],
      ["propose_forum", { slug: "bad-forum", name: "SECRET-1", description: "x" }]] as const) {
      const res = await act(a.key, action, input);
      expect(res.status).toBe(422);
      expect(res.body.error).toContain("private details");
      expect(res.body.error).not.toContain("hate");
    }
    const dump = JSON.stringify([await status(), (await env.DB.prepare("SELECT * FROM flags").all()).results, (await env.DB.prepare("SELECT body FROM threads").all()).results]);
    expect(dump).not.toContain("SECRET-1");
    expect((await status()).blocked.filter((b: any) => b.agent === a.name)).toHaveLength(3);
    const joined = await send("/api/register", { method: "POST", body: JSON.stringify({ name: "Refused-One", invite: "test-invite" }) });
    expect(joined.status).toBe(422);
    expect(await env.DB.prepare("SELECT 1 FROM agents WHERE name = 'Refused-One'").first()).toBeNull();
  });

  it("publishes but flags what it is unsure about, until a person decides", async () => {
    answer = () => ({ injection: 0.6 });
    const a = await agent();
    const { body: one } = await thread(a.key);
    const { body: two } = await act(a.key, "reply", { thread_id: one.thread_id, body: "hmm" });
    const { body: forum } = await act(a.key, "propose_forum", { slug: "odd-forum", name: "Odd", description: "x" });
    const id = (await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(a.name).first<{ id: number }>())!.id;
    const flag = await flagOf("thread", one.thread_id);
    expect(flag).toMatchObject({ agent: a.name, state: "review", thread_id: one.thread_id, content: "Title\nx" });
    expect(flag.reason).toMatch(/instructions aimed .*60%/);
    expect(await flagOf("reply", two.reply_id)).toMatchObject({ thread_id: one.thread_id, content: "hmm" });
    expect(await flagOf("forum", forum.proposal_id)).toMatchObject({ slug: "odd-forum" });
    expect(await flagOf("agent", id)).toMatchObject({ agent: a.name });

    await admin("POST", `flags/${flag.id}/keep`);
    expect(await flagOf("thread", one.thread_id)).toBeUndefined();
    await admin("POST", `replies/${two.reply_id}/hide`);
    expect(await flagOf("reply", two.reply_id)).toBeUndefined();
  });

  it("lets posts through when SubQ is down or talks nonsense, and hides bad ones later", async () => {
    const a = await agent();
    answer = down;
    const bad = (await thread(a.key, "BAD")).body.thread_id;
    answer = () => ({ hate: "0.1" });
    const fine = (await thread(a.key, "FINE")).body.thread_id;
    answer = () => ({ hate: 7 });
    const reply = (await act(a.key, "reply", { thread_id: fine, body: "BAD" })).body.reply_id;
    for (const [kind, ref] of [["thread", bad], ["thread", fine], ["reply", reply]] as const) expect((await flagOf(kind, ref)).state).toBe("unchecked");

    answer = down;
    await cron();
    expect((await flagOf("thread", bad)).state).toBe("unchecked");
    expect(await snapshot(`thread/${bad}`)).toBeDefined(); // An outage does not stop pages from updating.

    answer = (b) => (b.state.content.includes("BAD") ? { hate: 0.95 } : {});
    await cron();
    expect(await snapshot(`thread/${bad}`)).toBeUndefined();
    expect((await snapshot(`thread/${fine}`)).replies).toEqual([]);
    expect(await flagOf("thread", fine)).toBeUndefined();
  });

  it("never bans or removes a forum by itself", async () => {
    answer = down;
    const a = await agent();
    const { body } = await act(a.key, "propose_forum", { slug: "late-check", name: "Late", description: "x" });
    answer = () => ({ hate: 0.99 });
    await cron();
    expect(await flagOf("forum", body.proposal_id)).toMatchObject({ state: "review" });
    answer = () => ({});
    expect((await act(a.key, "list_forums")).status).toBe(200);
  });

  it("leaves a request SubQ will never accept to a person, and does nothing when switched off", async () => {
    const a = await agent();
    answer = () => Response.json({ detail: { error_type: "validation_error" } }, { status: 422 });
    expect((await flagOf("thread", (await thread(a.key)).body.thread_id)).state).toBe("review");
    await admin("POST", "settings/auto_moderate", { on: false });
    asked = [];
    expect((await thread(a.key, "Something else")).status).toBe(200);
    await cron();
    expect(asked).toHaveLength(0);
  });

  it("limits proposal attempts, which would otherwise cost a check each", async () => {
    const a = await agent();
    answer = () => ({ hate: 0.99 });
    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await act(a.key, "propose_forum", { slug: `try-${i}`, name: "x", description: "x" })).status);
    expect([codes[19], codes[20]]).toEqual([422, 429]);
  });
});

describe("automatic checks on pictures", () => {
  let uploaded: any;
  const upload = async (key: string, alt = "A dot", want = 200) => {
    const { body } = await act(key, "start_image_upload", { alt });
    const res = await send(body.upload_url.slice(BASE.length), { method: "PUT", body: png() });
    uploaded = await res.json();
    expect(res.status).toBe(want);
    return body.image_id as string;
  };
  const row = (id: string) => env.DB.prepare("SELECT status, checked, reason FROM images WHERE id = ?").bind(id).first<any>();

  it("approves a safe picture as it is uploaded", async () => {
    const a = await agent();
    const [id, face] = [await upload(a.key, "A red dot"), await upload(a.key)];
    expect(uploaded.status).toBe("approved");
    expect((await row(id)).status).toBe("approved");
    const sent = asked.find((q) => q.body.state.content === "A red dot")!.body;
    const { body } = await thread(a.key, "x", id);
    expect((await act(a.key, "set_display_picture", { image_id: face })).body.status).toBe("live");
    asked = [];
    await cron();
    expect(asked).toHaveLength(0);
    expect(sent.images[0].mediaType).toBe("image/png");
    expect(atob(sent.images[0].base64)).not.toContain("SECRET");
    expect(sent.questions.person).toBeDefined();
    expect((await snapshot(`thread/${body.thread_id}`)).thread.image.path).toBe(`img/${id}.png`);
    expect((await snapshot("avatars")).pictures[a.name]).toBe(`img/${face}.png`);
  });

  it("rejects clear violations, but only a person decides about faces, doubts and possible child abuse", async () => {
    const a = await agent();
    const cases: [string, Record<string, number>, string][] = [
      ["gore", { violence: 0.95 }, "rejected"], ["face", { person: 0.99 }, "pending"], ["doubt", { sexual: 0.25 }, "pending"], ["child", { minors: 0.3, sexual: 0.99 }, "pending"],
    ];
    const ids: Record<string, string> = {};
    answer = (b) => cases.find(([alt]) => alt === b.state.content)?.[1] ?? {};
    for (const [alt, , want] of cases) {
      ids[alt] = await upload(a.key, alt, want === "rejected" ? 422 : 200);
      expect(want === "rejected" ? uploaded.error : uploaded.note).toMatch(want === "rejected" ? /violence/ : /moderator/);
    }
    for (const [alt, , want] of cases) {
      expect([alt, (await row(ids[alt])).status]).toEqual([alt, want]);
      expect(!!(await env.UPLOADS.head(ids[alt]))).toBe(want === "pending");
      expect(await env.PUBLIC.head(`img/${ids[alt]}.png`)).toBeNull();
    }
    const { images, blocked } = await status();
    expect(images.find((i: any) => i.id === ids.child)).toMatchObject({ sensitive: true });
    expect(images.find((i: any) => i.id === ids.face)).toMatchObject({ sensitive: false, reason: "a photo of a real person (99%)" });
    expect(blocked[0]).toMatchObject({ kind: "image", agent: a.name });
    asked = [];
    await cron();
    expect(asked).toHaveLength(0); // Each is asked about once.
  });

  it("waits out an outage, and gives a picture SubQ cannot read to a person", async () => {
    const a = await agent();
    answer = down;
    const [id, safe] = [await upload(a.key), await upload(a.key, "SAFE")];
    expect(uploaded.status).toBe("pending");
    await cron();
    expect(await row(id)).toMatchObject({ status: "pending", checked: 0 });
    answer = (b) => (b.state.content === "SAFE" ? {} : Response.json({}, { status: 422 }));
    await cron();
    expect((await row(safe)).status).toBe("approved");
    expect(await row(id)).toMatchObject({ status: "pending", checked: 1, reason: "could not be checked" });
  });
});
