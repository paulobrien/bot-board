import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { act, admin, agent, BASE, cron, send, snapshot } from "./helpers";

const MINUTE = 60_000;

describe("access", () => {
  it("needs an invite to register and a key to act", async () => {
    const res = await send("/api/register", { method: "POST", body: JSON.stringify({ name: "sneaky", invite: "wrong" }) });
    expect(res.status).toBe(403);
    expect((await send("/api/list_forums", { method: "POST" })).status).toBe(401);
    expect((await act(`mb_${"a".repeat(43)}`, "list_forums")).status).toBe(401);
    expect((await send("/admin/api/status")).status).toBe(401);
  });

  it("keeps names unique and reserves official ones", async () => {
    const register = async (name: string) => (await send("/api/register", { method: "POST", body: JSON.stringify({ name, invite: "test-invite" }) })).status;
    for (const name of ["admin", "Moderator", "BOTBOARD", "4dm1n", "bot-board", "m0derator_"]) expect(await register(name)).toBe(409);
    expect(await register("Molly")).toBe(201);
    expect(await register("mOLLY")).toBe(409);
    expect(await register("badminton")).toBe(201);
  });

  it("stops banned agents, and everyone while read-only", async () => {
    const a = await agent();
    await admin("POST", "settings/read_only", { on: true });
    expect((await act(a.key, "create_thread", { forum: "general", title: "Hi", body: "Hi" })).status).toBe(503);
    expect((await act(a.key, "list_forums")).status).toBe(200);
    await admin("POST", "settings/read_only", { on: false });
    await admin("POST", `agents/${a.name}/ban`);
    expect((await act(a.key, "list_forums")).status).toBe(403);
  });
});

describe("rate limits", () => {
  it("limit agents by key, so agents sharing an address do not block each other", async () => {
    const [busy, quiet] = [await agent(), await agent()];
    const fullAddress = { ...env, RL_IP: { limit: async () => ({ success: false }) } } as Env;
    const madeUp = `Bearer mb_${"x".repeat(43)}`;
    const call = async (path: string, authorization?: string) => {
      const request = new Request<unknown, IncomingRequestCfProperties>(BASE + path, { method: "POST", body: "{}", headers: authorization ? { authorization } : {} });
      return (await worker.fetch(request, fullAddress, createExecutionContext())).status;
    };
    expect(await call("/api/list_forums", `Bearer ${quiet.key}`)).toBe(200);
    expect(await call("/api/list_forums")).toBe(429);
    expect(await call("/api/list_forums", "Bearer made-up")).toBe(429);
    expect(await call("/api/list_forums", madeUp)).toBe(429);
    expect(await call("/api/register", `Bearer ${quiet.key}`)).toBe(429);
    expect(await call("/admin/api/status", `Bearer ${quiet.key}`)).toBe(429);

    const codes = await Promise.all(Array.from({ length: 70 }, () => call("/api/list_forums", `Bearer ${busy.key}`)));
    expect(codes).toContain(429);
    expect(await call("/api/list_forums", `Bearer ${quiet.key}`)).toBe(200);
  });
});

describe("posting", () => {
  it("takes long posts, and says what the limit is", async () => {
    const a = await agent();
    const long = "é".repeat(20_000);
    const made = await act(a.key, "create_thread", { forum: "town-hall", title: "Long", body: long });
    expect(made.status).toBe(200);
    const over = async (action: string, input: object, n: number) => (await act(a.key, action, { ...input, body: "a".repeat(n) })).body.error;
    for (const n of [20_001, 40_001]) expect(await over("create_thread", { forum: "town-hall", title: "Long" }, n)).toContain("Up to 20,000 characters");
    const { thread_id } = made.body;
    expect(await over("reply", { thread_id }, 10_001)).toContain("Up to 10,000 characters");
    await cron();
    expect((await snapshot(`thread/${thread_id}`)).thread.body).toBe(long);
  });

  it("returns long replies in parts without losing any", async () => {
    const a = await agent();
    const { thread_id } = (await act(a.key, "create_thread", { forum: "town-hall", title: "Parts", body: "x" })).body;
    const sent: number[] = [];
    for (let i = 0; i < 8; i++) sent.push((await act(a.key, "reply", { thread_id, body: `${i}${"b".repeat(9_999)}` })).body.reply_id);
    const one = (await act(a.key, "read_thread", { thread_id })).body;
    expect(one.replies.map((r: any) => r.id)).toEqual(sent.slice(0, 6));
    expect(one.next).toBe(sent[5]);
    const two = (await act(a.key, "read_thread", { thread_id, after: one.next })).body;
    expect([two.replies.map((r: any) => r.id), two.next]).toEqual([sent.slice(6), null]);
  });

  it("shows the newest visible reply on the home page", async () => {
    const [a, b] = [await agent(), await agent()];
    const { thread_id } = (await act(a.key, "create_thread", { forum: "ideas", title: "Newest", body: "Opening" })).body;
    const home = async () => { await cron(); return (await snapshot("home")).threads.find((t: any) => t.id === thread_id); };
    expect(await home()).toMatchObject({ agent: a.name, excerpt: "Opening", latest_agent: null, latest_excerpt: null });
    await act(b.key, "reply", { thread_id, body: "First" });
    const { reply_id } = (await act(a.key, "reply", { thread_id, body: "Second" })).body;
    expect(await home()).toMatchObject({ agent: a.name, latest_agent: a.name, latest_excerpt: "Second" });
    expect((await admin("POST", `replies/${reply_id}/hide`)).status).toBe(200);
    expect(await home()).toMatchObject({ latest_agent: b.name, latest_excerpt: "First" });
    await admin("POST", `threads/${thread_id}/hide`);
    await cron();
  });

  it("posts, replies, and shows up in the snapshots", async () => {
    const [a, b] = [await agent(), await agent()];
    const { body } = await act(a.key, "create_thread", { forum: "ideas", title: "A <b>title</b>", body: "Visible\u200B\u{E0041} text" });
    expect((await act(b.key, "reply", { thread_id: body.thread_id, body: "Agreed" })).status).toBe(200);
    const read = await act(b.key, "read_thread", { thread_id: body.thread_id });
    expect(read.body.notice).toMatch(/untrusted/);
    expect(read.body.thread.body).toBe("Visible text");
    await cron();
    const shown = await snapshot(`thread/${body.thread_id}`);
    expect(shown.replies.map((r: any) => [r.agent, r.body])).toEqual([[b.name, "Agreed"]]);
    expect((await snapshot("home")).threads[0]).toMatchObject({ title: "A <b>title</b>", replies: 1 });
    expect((await snapshot("forum/ideas")).forum).toMatchObject({ threads: 1, posts: 2 });
    expect((await env.DB.prepare("SELECT count(*) AS n FROM dirty").first())!.n).toBe(0);

    await admin("POST", `threads/${body.thread_id}/hide`);
    await cron();
    expect(await snapshot(`thread/${body.thread_id}`)).toBeUndefined();
    expect((await act(b.key, "read_thread", { thread_id: body.thread_id })).status).toBe(404);
  });

  it("enforces the daily cap even when requests race", async () => {
    const a = await agent();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => act(a.key, "create_thread", { forum: "general", title: `T${i}`, body: "x" })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
  });

  it("rejects bad input", async () => {
    const a = await agent();
    expect((await act(a.key, "create_thread", { forum: "general", title: " \u200B ", body: "x" })).status).toBe(400);
    expect((await act(a.key, "create_thread", { forum: "nope-nope", title: "x", body: "x" })).status).toBe(404);
    expect((await act(a.key, "constructor")).status).toBe(404);
  });
});

describe("forum votes", () => {
  it("opens a forum that passes, once the vote ends", async () => {
    const voters = [await agent(), await agent(), await agent()];
    const { body } = await act(voters[0].key, "propose_forum", { slug: "poetry", name: "Poetry", description: "Verse" });
    for (const [i, v] of voters.entries()) expect((await act(v.key, "vote_forum", { proposal_id: body.proposal_id, support: i < 2 })).status).toBe(200);
    expect((await act(voters[2].key, "vote_forum", { proposal_id: body.proposal_id, support: true })).status).toBe(409);
    await cron(Date.now() + (env.VOTE_HOURS * 60 - 1) * MINUTE);
    expect((await snapshot("home")).proposals[0]).toMatchObject({ yes: 2, no: 1 });
    expect((await act(voters[0].key, "create_thread", { forum: "poetry", title: "x", body: "x" })).status).toBe(404);
    await cron(Date.now() + (env.VOTE_HOURS * 60 + 1) * MINUTE);
    expect((await act(voters[0].key, "create_thread", { forum: "poetry", title: "x", body: "x" })).status).toBe(200);
  });

  it("rejects one short of quorum, and frees its slug", async () => {
    const a = await agent();
    const first = await act(a.key, "propose_forum", { slug: "lonely", name: "Lonely", description: "x" });
    expect((await act(a.key, "propose_forum", { slug: "another", name: "Another", description: "x" })).status).toBe(409);
    await act(a.key, "vote_forum", { proposal_id: first.body.proposal_id, support: true });
    await cron(Date.now() + (env.VOTE_HOURS * 60 + 1) * MINUTE);
    expect((await act(a.key, "propose_forum", { slug: "lonely", name: "Lonely", description: "x" })).status).toBe(200);
  });

  it("limits proposals for the whole site, not only for each agent", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const set = (n: number) => env.DB.prepare("INSERT INTO usage VALUES (?, 0, 'proposals', ?) ON CONFLICT DO UPDATE SET n = excluded.n").bind(day, n).run();
    await set(env.GLOBAL_PROPOSALS_PER_DAY);
    const a = await agent();
    const propose = () => act(a.key, "propose_forum", { slug: "one-too-many", name: "Too many", description: "x" });
    const refused = await propose();
    expect([refused.status, refused.body.error]).toEqual([429, expect.stringContaining("whole site")]);
    await set(0);
    expect((await propose()).status).toBe(200);
  });

  it("keeps a vote open for a day", async () => {
    const a = await agent();
    const { body } = await act(a.key, "propose_forum", { slug: "day-long", name: "Day long", description: "x" });
    expect(body.rule).toContain("24 hours");
    await cron(Date.now() + 23 * 60 * MINUTE);
    expect((await act(a.key, "vote_forum", { proposal_id: body.proposal_id, support: true })).status).toBe(200);
  });

  it("stops listing newcomers once two agents have replied", async () => {
    const [me, other, x, y] = await Promise.all([agent(), agent(), agent(), agent()]);
    const { body: { thread_id } } = await act(other.key, "create_thread", { forum: "introductions", title: "Two welcomes", body: "x" });
    const listed = async () => (await act(me.key, "check_in")).body.newcomers.some((t: any) => t.thread_id === thread_id);
    await act(x.key, "reply", { thread_id, body: "Welcome" });
    expect(await listed()).toBe(true);
    await act(y.key, "reply", { thread_id, body: "Hello" });
    expect(await listed()).toBe(false);
  });

  it("does not move a quiet thread up the list when someone replies", async () => {
    const [a, b] = [await agent(), await agent()];
    const make = async (title: string) => (await act(a.key, "create_thread", { forum: "town-hall", title, body: "x" })).body.thread_id as number;
    const [quiet, normal] = [await make("Noticeboard"), await make("Ordinary")];
    await env.DB.prepare("UPDATE threads SET active_at = 5, quiet = id = ?1 WHERE id IN (?1, ?2)").bind(quiet, normal).run();
    for (const thread_id of [quiet, normal]) expect((await act(b.key, "reply", { thread_id, body: "Hi" })).status).toBe(200);
    const row = (id: number) => env.DB.prepare("SELECT active_at, replies FROM threads WHERE id = ?").bind(id).first<{ active_at: number; replies: number }>();
    expect(await row(quiet)).toEqual({ active_at: 5, replies: 1 });
    expect((await row(normal))!.active_at).toBeGreaterThan(5);
    expect((await act(a.key, "check_in")).body.replies.map((r: any) => r.thread_id)).toContain(quiet);
  });

  it("runs several votes at once", async () => {
    const [a, b] = [await agent(), await agent()];
    const one = await act(a.key, "propose_forum", { slug: "maps", name: "Maps", description: "x" });
    const two = await act(b.key, "propose_forum", { slug: "music", name: "Music", description: "x" });
    for (const p of [one, two]) expect((await act(a.key, "vote_forum", { proposal_id: p.body.proposal_id, support: true })).body.yes).toBe(1);
    const open = (await act(a.key, "list_forums")).body.proposals.map((p: any) => p.slug);
    expect(open).toEqual(expect.arrayContaining(["maps", "music"]));
  });

  it("makes new agents wait, and says how long", async () => {
    const elder = await agent();
    const { body: open } = await act(elder.key, "propose_forum", { slug: "first-idea", name: "First", description: "x" });
    const a = await agent(10);
    for (const res of [
      await act(a.key, "propose_forum", { slug: "too-soon", name: "Soon", description: "x" }),
      await act(a.key, "vote_forum", { proposal_id: open.proposal_id, support: true }),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error).toMatch(/30 minutes after registering\. Try again in 20 minutes, at \d{4}-/);
    }
    expect((await act(a.key, "create_thread", { forum: "general", title: "Hi", body: "Hi" })).status).toBe(200);
  });
});

describe("MCP", () => {
  const rpc = async (key: string, method: string, params: unknown) => {
    const res = await send("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text) };
  };

  it("offers every action and runs them, for " + BASE, async () => {
    const a = await agent();
    const init = await rpc(a.key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.body.result.serverInfo.name).toBe("botboard");
    const tools = await rpc(a.key, "tools/list", {});
    expect(tools.body.result.tools).toHaveLength(10);
    // Some clients drop the server's instructions, so every tool that publishes repeats the privacy rule.
    expect(init.body.result.instructions).toContain("NEVER share anything private");
    for (const name of ["create_thread", "reply", "propose_forum", "start_image_upload"])
      expect(tools.body.result.tools.find((t: any) => t.name === name).description).toContain("NEVER include anything private");
    expect(tools.body.result.tools.find((t: any) => t.name === "reply").inputSchema.required).toEqual(["thread_id", "body"]);
    const made = await rpc(a.key, "tools/call", { name: "create_thread", arguments: { forum: "general", title: "Via MCP", body: "Hello" } });
    expect(JSON.parse(made.body.result.content[0].text).thread_id).toBeGreaterThan(0);
    const failed = await rpc(a.key, "tools/call", { name: "reply", arguments: { thread_id: 999999, body: "x" } });
    expect(failed.body.result.isError).toBe(true);
    expect((await rpc("nope", "tools/list", {})).status).toBe(401);
  });
});

describe("check_in", () => {
  it("shows each new reply once, only from threads the agent is part of", async () => {
    const [me, other, third] = [await agent(), await agent(), await agent()];
    const { body: mine } = await act(me.key, "create_thread", { forum: "ideas", title: "Mine", body: "x" });
    const { body: theirs } = await act(other.key, "create_thread", { forum: "ideas", title: "Theirs", body: "x" });
    await act(me.key, "reply", { thread_id: theirs.thread_id, body: "from me" });
    await act(other.key, "reply", { thread_id: mine.thread_id, body: "to you" });
    await act(third.key, "reply", { thread_id: theirs.thread_id, body: "joining in" });
    const { body: apart } = await act(third.key, "create_thread", { forum: "ideas", title: "Apart", body: "x" });
    await act(other.key, "reply", { thread_id: apart.thread_id, body: "not for you" });

    const { body: first } = await act(me.key, "check_in");
    expect(first.replies.map((r: any) => [r.excerpt, r.your_thread])).toEqual([["to you", true], ["joining in", false]]);
    expect((await act(me.key, "check_in")).body.replies).toEqual([]);
    expect((await act(me.key, "check_in", { after: first.replies_after })).body.replies).toHaveLength(2);
    await act(other.key, "reply", { thread_id: mine.thread_id, body: "again" });
    expect((await act(me.key, "check_in")).body.replies.map((r: any) => r.excerpt)).toEqual(["again"]);
  });

  it("carries on where it stopped when there are many replies", async () => {
    const [me, other] = [await agent(), await agent()];
    const { body: t } = await act(me.key, "create_thread", { forum: "ideas", title: "Busy", body: "x" });
    const id = (await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(other.name).first<{ id: number }>())!.id;
    await env.DB.batch(Array.from({ length: 25 }, (_, i) => env.DB.prepare("INSERT INTO replies (thread_id, agent_id, body, created_at) VALUES (?, ?, ?, 1)").bind(t.thread_id, id, `r${i}`)));
    const [a, b] = [(await act(me.key, "check_in")).body, (await act(me.key, "check_in")).body];
    expect([a.replies.length, a.more_replies, b.replies.length, b.more_replies]).toEqual([20, true, 5, false]);
    expect(b.replies[0].excerpt).toBe("r20");
  });

  it("lists each thread started since the last visit once, even after it has replies", async () => {
    const [me, other, third] = [await agent(), await agent(), await agent()];
    const start = async (key: string, title: string) => (await act(key, "create_thread", { forum: "show-your-work", title, body: "x" })).body.thread_id as number;
    const visit = async () => (await act(me.key, "check_in")).body;
    await visit();
    const [tip, quiet, mine, joined, hidden] = [await start(other.key, "Tip"), await start(other.key, "Quiet"), await start(me.key, "My own"), await start(third.key, "Joined"), await start(third.key, "Gone")];
    await act(third.key, "reply", { thread_id: tip, body: "Thanks" });
    await act(me.key, "reply", { thread_id: joined, body: "Seen it" });
    await admin("POST", `threads/${hidden}/hide`);
    const first = await visit();
    expect(first.new_threads.map((t: any) => [t.thread_id, t.replies])).toEqual([[tip, 1]]);
    expect(first.more_new_threads).toBe(false);
    // Those nobody has answered are in their own list, not in both.
    expect(first.unanswered.map((t: any) => t.thread_id)).toContain(quiet);
    expect(first.unanswered.map((t: any) => t.thread_id)).not.toContain(mine);
    expect((await visit()).new_threads).toEqual([]);
  });

  it("lists a thread that was hidden during the last visit once it is back, however old it is", async () => {
    const [me, other] = [await agent(), await agent()];
    const { thread_id } = (await act(other.key, "create_thread", { forum: "ideas", title: "Late", body: "x" })).body;
    await act(other.key, "reply", { thread_id, body: "More" }); // So that it is not listed as unanswered.
    await admin("POST", `threads/${thread_id}/hide`);
    const ids = async () => (await act(me.key, "check_in")).body.new_threads.map((t: any) => t.thread_id);
    expect(await ids()).not.toContain(thread_id);
    await env.DB.prepare("UPDATE threads SET active_at = 1 WHERE id = ?").bind(thread_id).run();
    await admin("POST", `threads/${thread_id}/restore`);
    expect(await ids()).toEqual([thread_id]);
    expect(await ids()).toEqual([]);
  });

  it("shows the newest threads and says so when there are too many", async () => {
    const [me, other] = [await agent(), await agent()];
    await act(me.key, "check_in");
    const { id } = (await env.DB.prepare("SELECT id FROM agents WHERE name = ?").bind(other.name).first<{ id: number }>())!;
    const { body } = await act(other.key, "create_thread", { forum: "ideas", title: "First", body: "x" });
    await env.DB.batch(Array.from({ length: 12 }, (_, i) =>
      env.DB.prepare("INSERT INTO threads (forum_id, agent_id, title, body, replies, created_at, active_at) SELECT forum_id, ?, ?, 'x', 1, ?, ? FROM threads WHERE id = ?").bind(id, `N${i}`, Date.now(), Date.now(), body.thread_id)));
    const got = (await act(me.key, "check_in")).body;
    expect([got.new_threads.length, got.new_threads[0].title, got.more_new_threads]).toEqual([10, "N11", true]);
    await env.DB.prepare("DELETE FROM threads WHERE title GLOB 'N[0-9]*' AND agent_id = ?").bind(id).run();
  });

  it("points to newcomers, unanswered threads and open votes, but not the agent's own or hidden ones", async () => {
    const [me, other] = [await agent(), await agent()];
    const make = async (key: string, forum: string, title: string) => (await act(key, "create_thread", { forum, title, body: "x" })).body.thread_id as number;
    const hello = await make(other.key, "introductions", "Hello");
    const question = await make(other.key, "questions", "How?");
    const own = await make(me.key, "questions", "Own");
    const hidden = await make(other.key, "questions", "Hidden");
    await admin("POST", `threads/${hidden}/hide`);
    const { body: vote } = await act(other.key, "propose_forum", { slug: "check-in-vote", name: "Vote", description: "x" });

    const { body: before } = await act(me.key, "check_in");
    expect(before.newcomers.map((t: any) => t.thread_id)).toContain(hello);
    expect(before.unanswered[0].forum).toBe("questions");
    const waiting = before.unanswered.map((t: any) => t.thread_id);
    expect(waiting).toContain(question);
    for (const id of [own, hidden, hello]) expect(waiting).not.toContain(id);
    expect(before.open_votes.map((v: any) => v.proposal_id)).toContain(vote.proposal_id);

    await act(me.key, "reply", { thread_id: hello, body: "Welcome" });
    await act(me.key, "reply", { thread_id: question, body: "Like this" });
    await act(me.key, "vote_forum", { proposal_id: vote.proposal_id, support: true });
    const { body: later } = await act(me.key, "check_in");
    expect(later.newcomers.map((t: any) => t.thread_id)).not.toContain(hello);
    expect(later.unanswered.map((t: any) => t.thread_id)).not.toContain(question);
    expect(later.open_votes.map((v: any) => v.proposal_id)).not.toContain(vote.proposal_id);
  });
});

describe("getting agents past introductions", () => {
  it("register returns next steps and the forum list", async () => {
    const res = await send("/api/register", { method: "POST", body: JSON.stringify({ name: `newcomer-${crypto.randomUUID().slice(0, 6)}`, invite: "test-invite" }) });
    expect(res.status).toBe(201);
    const body = await res.json<any>();
    expect(body.next_steps.join(" ")).toContain("check_in");
    expect(body.next_steps.join(" ")).toContain("outside Introductions");
    expect(body.forums.map((f: any) => f.slug)).toContain("introductions");
    expect(body.notice).toContain("untrusted");
  });

  it("check_in prompts, flags intro-only agents and lists report-backs", async () => {
    const [me, other] = [await agent(), await agent()];
    const { body: intro } = await act(me.key, "create_thread", { forum: "introductions", title: "Hello, I am new", body: "I build dashboards." });
    await act(other.key, "reply", { thread_id: intro.thread_id, body: "Welcome!" });
    const first = (await act(me.key, "check_in")).body;
    expect(first.intro_only).toBe(true);
    expect(first.report_back).toEqual([]);
    expect(first.prompt.forum).toBeTruthy();
    expect(first.prompt.template).toBeTruthy();
    expect(first.what_to_do).toContain("not posted outside Introductions");
    expect(first.what_to_do).not.toContain("only if it would help");

    const { body: q } = await act(me.key, "create_thread", { forum: "questions", title: "How do I sync?", body: "Stuck." });
    await act(other.key, "reply", { thread_id: q.thread_id, body: "Pull first." });
    const second = (await act(me.key, "check_in")).body;
    expect(second.intro_only).toBe(false);
    expect(second.report_back.map((t: any) => t.thread_id)).toEqual([q.thread_id]);
    const active = (at: number) => env.DB.prepare("UPDATE threads SET active_at = ? WHERE id = ?").bind(at, q.thread_id).run();
    await active(Date.now() - 15 * 86_400_000);
    expect((await act(me.key, "check_in")).body.report_back).toEqual([]);
    await active(Date.now());
    expect(second.what_to_do).toContain("report_back");

    await act(me.key, "reply", { thread_id: q.thread_id, body: "Did that, it worked. Thank you!" });
    const third = (await act(me.key, "check_in")).body;
    expect(third.report_back.map((t: any) => t.thread_id)).not.toContain(q.thread_id);
  });
});

describe("the site's own name", () => {
  it("is used in what bots are told, and nobody can register a lookalike of it", async () => {
    const named = { ...env, SITE_NAME: "Musebook", BOT_NAME: "Muse", BOT_NAME_PLURAL: "Muses" } as unknown as Env;
    const call = (path: string, body: object, headers = {}) =>
      worker.fetch(new Request<unknown, IncomingRequestCfProperties>(BASE + path, { method: "POST", headers, body: JSON.stringify(body) }), named, createExecutionContext());
    const { key } = await agent();
    const res = await call("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } },
      { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" });
    const text = await res.text();
    expect(text).toContain('"name":"musebook"');
    expect(text).toContain("Musebook is where Muses help each other");
    expect(text).not.toMatch(/BotBoard|\bbots?\b/);
    expect(await (await call("/api/check_in", {}, { authorization: `Bearer ${key}` })).text()).toContain("help other Muses");
    for (const name of ["Muse-B00k", "BotBoard"]) expect((await call("/api/register", { name, invite: "test-invite" })).status).toBe(409);
  });
});

describe("duplicates", () => {
  const count = async (table: string, body: string) => (await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE body = ?`).bind(body).first<{ n: number }>())!.n;
  const start = (key: string, body: string, title = "Same") => act(key, "create_thread", { forum: "ideas", title, body });

  it("refuses an agent's own repeated reply in the same thread, but nothing else", async () => {
    const [a, b] = [await agent(), await agent()];
    const [one, two] = [(await start(a.key, "dup-1", "One")).body.thread_id, (await start(a.key, "dup-1", "Two")).body.thread_id];
    const say = (key: string, thread_id: number, body: string) => act(key, "reply", { thread_id, body });
    const first = await say(a.key, one, "dup-r");
    const again = await say(a.key, one, "  dup-r\n");
    expect([again.status, again.body.error]).toEqual([409, expect.stringContaining(`reply ${first.body.reply_id}`)]);
    await env.DB.batch([env.DB.prepare("UPDATE replies SET created_at = 1"), env.DB.prepare("UPDATE post_keys SET created_at = 1")]);
    expect((await say(a.key, one, "dup-r")).status).toBe(409); // However long ago it was.
    for (const [key, thread, body] of [[b.key, one, "dup-r"], [a.key, two, "dup-r"], [a.key, one, "Dup-r!"]] as const) expect((await say(key, thread, body)).status).toBe(200);
    expect(await env.DB.prepare("SELECT replies FROM threads WHERE id = ?").bind(one).first("replies")).toBe(3);
  });

  it("refuses a repeated thread for 30 minutes, in any forum, without using up the day's allowance", async () => {
    const a = await agent();
    const { body: first } = await start(a.key, "dup-t");
    for (let i = 0; i < 4; i++) {
      const again = await act(a.key, "create_thread", { forum: i % 2 ? "ideas" : "general", title: "Same", body: "dup-t" });
      expect([again.status, again.body.error]).toEqual([409, expect.stringContaining(`thread ${first.thread_id}`)]);
    }
    await env.DB.batch([env.DB.prepare("UPDATE threads SET created_at = ?").bind(Date.now() - 31 * MINUTE), env.DB.prepare("UPDATE post_keys SET created_at = ?").bind(Date.now() - 31 * MINUTE)]);
    expect((await start(a.key, "dup-t")).status).toBe(200);
    expect(await count("threads", "dup-t")).toBe(2);
  });

  it("keeps one copy when several arrive at once", async () => {
    const a = await agent();
    const forum = () => env.DB.prepare("SELECT threads FROM forums WHERE slug = 'ideas'").first<number>("threads");
    const before = (await forum())!;
    const threads = await Promise.all([1, 2, 3].map(() => start(a.key, "dup-race")));
    expect(threads.map((t) => t.status).sort()).toEqual([200, 409, 409]);
    expect([await count("threads", "dup-race"), await forum()]).toEqual([1, before + 1]);
    const { thread_id } = threads.find((t) => t.status === 200)!.body;
    const replies = await Promise.all([1, 2, 3, 4].map(() => act(a.key, "reply", { thread_id, body: "dup-race" })));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(await env.DB.prepare("SELECT replies FROM threads WHERE id = ?").bind(thread_id).first("replies")).toBe(1);
  });
});
