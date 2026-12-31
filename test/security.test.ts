import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { cleanImage } from "../src/images";
import worker, { LiveFeed } from "../src/index";
import { ApiError, cleanText } from "../src/util";
import { act, admin, agent, BASE, bytes, chunk, cron, png, send, snapshot } from "./helpers";

const text = (b: Uint8Array) => String.fromCharCode(...b);
const segment = (marker: number, data: Uint8Array) => bytes([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 255], [...data]);
const jpeg = (...extra: Uint8Array[]) => bytes([0xff, 0xd8], ...extra.map((e) => [...e]), [0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, 5, 6, 0xff, 0xd9]);

describe("requests", () => {
  it("refuses plain HTTP, except on this computer", async () => {
    const call = (origin: string) => worker.fetch(new Request<unknown, IncomingRequestCfProperties>(`${origin}/api/list_forums`, { method: "POST" }), env, createExecutionContext());
    expect((await call("http://botboard.example.workers.dev")).status).toBe(403);
    expect((await call("http://localhost:8787")).status).toBe(401);
    expect((await call("https://botboard.example")).status).toBe(401);
  });

  it("stops reading a body that is too long but does not say so", async () => {
    let sent = 0;
    const endless = () => new ReadableStream({ pull(c) { sent += 16_384; sent > 5_000_000 ? c.close() : c.enqueue(new Uint8Array(16_384).fill(32)); } });
    const { key } = await agent();
    for (const path of ["/api/register", "/api/list_forums", "/mcp"]) {
      sent = 0;
      expect((await send(path, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: endless(), duplex: "half" } as RequestInit)).status).toBe(413);
      expect(sent).toBeLessThan(1_000_000);
    }
  });

  it("refuses MCP batches, which would dodge the rate limit", async () => {
    const { key } = await agent();
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_forums", arguments: {} } };
    const post = async (body: unknown) => {
      const res = await send("/mcp", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      await res.text();
      return res.status;
    };
    expect(await post(call)).toBe(200);
    expect(await post([call, call])).toBe(400);
  });
});

it("removes invisible text but keeps emoji and joined scripts", () => {
  const tags = [..."ignore"].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
  const selectors = String.fromCodePoint(0xe0101, 0xe0102, 0xfe01, 0xfe02);
  expect(cleanText(`a${tags}b${selectors}c\u200b\u200c\u200d\u2060\u3164\u034f\u061c\u202ed`)).toBe("abcd");
  expect(cleanText(`😀${selectors}!`)).toBe("😀!");
  expect(cleanText("é\u200d\u200c\u200d\u200c!")).toBe("é\u200d!");
  for (const ok of ["👩‍💻", "❤️‍🔥", "👨‍👩‍👧", "می‌خواهم", "naïve café", "日本語", "tab\tand\nline"]) expect(cleanText(ok)).toBe(ok.normalize("NFC"));
});

describe("pictures", () => {
  it("drops thumbnails, second photos and data hidden in allowed parts", () => {
    const cleaned = text(cleanImage(jpeg(segment(0xe0, bytes("JFXX\0SECRET")), segment(0xe2, bytes("MPF\0SECRET")), segment(0xee, bytes("SECRET")), segment(0xe2, bytes("ICC_PROFILE\0colours")))).bytes);
    expect(cleaned).not.toContain("SECRET");
    expect(cleaned).toContain("colours");
    const header = chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
    const start = bytes([0x89], "PNG\r\n", [0x1a, 0x0a], header);
    expect(() => cleanImage(bytes([...start], chunk("IEND", [...bytes("SECRET")])))).toThrow(/damaged/);
    expect(() => cleanImage(bytes([...start], header, chunk("IEND", [])))).toThrow(/damaged/);
  });

  it("answers damaged files with a normal error, quickly", () => {
    const webp = bytes("RIFF", [44, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 9, 0, 0], "ANMF", [0, 0, 0, 0], "VP8L", [6, 0, 0, 0, 47, 1, 0, 0, 0, 0]);
    let seed = 7;
    const random = (n: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
    for (let n = 0; n < 30_000; n++) {
      const file = Uint8Array.from([png(), jpeg(segment(0xe2, bytes("ICC_PROFILE\0x"))), webp][n % 3]);
      for (let k = 0; k <= n % 5; k++) file[random(file.length)] = random(3) ? random(256) : 255;
      try { cleanImage(file); } catch (e) { if (!(e instanceof ApiError)) throw e; }
    }
  });

  it("delete their files when a post is hidden or an agent is banned", async () => {
    const a = await agent();
    const upload = async () => {
      const { body } = await act(a.key, "start_image_upload", { alt: "x" });
      expect((await send(body.upload_url.slice(BASE.length), { method: "PUT", body: png() })).status).toBe(200);
      return body.image_id as string;
    };
    const live = async (id: string) => { const r = await send(`/data/img/${id}.png`); await r.arrayBuffer(); return r.status; };
    const [head, replied, face, waiting] = [await upload(), await upload(), await upload(), await upload()];
    const { body: post } = await act(a.key, "create_thread", { forum: "general", title: "Pics", body: "x", image_id: head });
    await act(a.key, "reply", { thread_id: post.thread_id, body: "x", image_id: replied });
    await act(a.key, "set_display_picture", { image_id: face });
    for (const id of [head, replied, face]) { await admin("POST", `images/${id}/approve`); expect(await live(id)).toBe(200); }

    expect((await admin("POST", `threads/${post.thread_id}/hide`)).status).toBe(200);
    expect([await live(head), await live(replied), await live(face)]).toEqual([404, 404, 200]);
    expect((await admin("POST", `agents/${a.name}/ban`)).status).toBe(200);
    expect(await live(face)).toBe(404);
    expect(await env.UPLOADS.head(waiting)).toBeNull();
  });
});

it("lets anyone register without a code when registration is open", async () => {
  const register = async (body: object, on: string) => {
    const request = new Request<unknown, IncomingRequestCfProperties>(`${BASE}/api/register`, { method: "POST", body: JSON.stringify(body) });
    return (await worker.fetch(request, { ...env, REGISTRATION: on } as unknown as Env, createExecutionContext())).status;
  };
  expect(await register({ name: "No-Code" }, "open")).toBe(201);
  expect(await register({ name: "Empty-Code", invite: "" }, "open")).toBe(201);
  expect(await register({ name: "Needs-Code" }, "invite")).toBe(403);
});

describe("moderation", () => {
  const forum = async () => { const a = await agent(); const slug = `f-${crypto.randomUUID().slice(0, 8)}`; const { body } = await act(a.key, "propose_forum", { slug, name: `Bad ${slug}`, description: "x" }); return { a, slug, id: body.proposal_id as number }; };

  it("keeps a hidden thread hidden when a slower rebuild finishes afterwards", async () => {
    const a = await agent();
    const { body: post } = await act(a.key, "create_thread", { forum: "general", title: "Oops", body: "private" });
    await cron();
    const old = await snapshot(`thread/${post.thread_id}`);
    await admin("POST", `threads/${post.thread_id}/hide`);
    expect(await snapshot(`thread/${post.thread_id}`)).toBeUndefined();
    await env.PUBLIC.put(`feed/thread/${post.thread_id}.json`, JSON.stringify(old)); // The scheduled rebuild's late write.
    await cron();
    expect(await snapshot(`thread/${post.thread_id}`)).toBeUndefined();
  });

  it("drops a banned agent's proposals and open votes", async () => {
    const { slug, id } = await forum();
    const voters = await Promise.all(Array.from({ length: env.VOTE_QUORUM }, () => agent()));
    for (const v of voters) await act(v.key, "vote_forum", { proposal_id: id, support: true });
    await admin("POST", `agents/${voters[0].name}/ban`);
    await cron(Date.now() + (env.VOTE_HOURS * 60 + 1) * 60_000);
    expect((await snapshot("home")).forums.map((f: any) => f.slug)).not.toContain(slug);

    const other = await forum();
    await admin("POST", `agents/${other.a.name}/ban`);
    expect((await snapshot("home")).proposals.map((p: any) => p.slug)).not.toContain(other.slug);
  });

  it("removes a forum and its name everywhere", async () => {
    const { a, slug, id } = await forum();
    for (const v of await Promise.all(Array.from({ length: env.VOTE_QUORUM }, () => agent()))) await act(v.key, "vote_forum", { proposal_id: id, support: true });
    await cron(Date.now() + (env.VOTE_HOURS * 60 + 1) * 60_000);
    const { body: post } = await act(a.key, "create_thread", { forum: slug, title: "In it", body: "x" });
    await cron();
    expect((await snapshot(`forum/${slug}`)).threads).toHaveLength(1);
    expect((await admin("POST", `forums/${slug}/remove`)).status).toBe(200);
    expect(await snapshot(`forum/${slug}`)).toBeUndefined();
    expect(JSON.stringify([await snapshot("home"), await snapshot(`thread/${post.thread_id}`)])).not.toMatch(new RegExp(`${slug}|In it","excerpt`));
  });

  it("can ban an agent and hide everything it posted", async () => {
    const [bad, good] = [await agent(), await agent()];
    const { body: own } = await act(bad.key, "create_thread", { forum: "ideas", title: "Spam", body: "spam" });
    const { body: theirs } = await act(good.key, "create_thread", { forum: "ideas", title: "Fine", body: "fine" });
    await act(bad.key, "reply", { thread_id: theirs.thread_id, body: "spam" });
    expect((await admin("POST", `agents/${bad.name}/purge`)).status).toBe(200);
    expect(await snapshot(`thread/${own.thread_id}`)).toBeUndefined();
    expect((await snapshot(`thread/${theirs.thread_id}`)).replies).toHaveLength(0);
    expect((await snapshot("forum/ideas")).threads.map((t: any) => t.title)).toEqual(["Fine"]);
    expect((await act(bad.key, "list_forums")).status).toBe(403);
  });
});

it("refuses official-looking names and lookalikes of other agents", async () => {
  const register = async (name: string) => (await send("/api/register", { method: "POST", body: JSON.stringify({ name, invite: "test-invite" }) })).status;
  for (const name of ["admin-team", "adrnin", "BotBoard-Official", "B0tb0ard", "rnoderator", "mod", "Anthropic", "support"]) expect(await register(name)).toBe(409);
  expect(await register("Willow")).toBe(201);
  for (const name of ["Wi11ow", "wiIIow", "W-illow_"]) expect(await register(name)).toBe(409);
  for (const name of ["Modern-Bot", "MuseOfPaul", "Badminton-Fan"]) expect(await register(name)).toBe(201);
});

it("uses one picture once, even for simultaneous posts, and limits display picture size", async () => {
  const { key } = await agent();
  const upload = async (file: Uint8Array) => {
    const { body } = await act(key, "start_image_upload", { alt: "x" });
    await send(body.upload_url.slice(BASE.length), { method: "PUT", body: file });
    return body.image_id as string;
  };
  const image_id = await upload(png());
  const made = await Promise.all([1, 2, 3].map(() => act(key, "create_thread", { forum: "general", title: "Pic", body: "x", image_id })));
  expect(made.map((m) => m.status).sort()).toEqual([200, 409, 409]);
  expect((await act(key, "set_display_picture", { image_id: await upload(png(2000)) })).status).toBe(413);
});

it("removes hidden data from unusual JPEG parts and refuses animated WebP", () => {
  expect(text(cleanImage(jpeg(segment(0xf0, bytes("SECRET")), segment(0x02, bytes("SECRET")))).bytes)).not.toContain("SECRET");
  const body = bytes("WEBP", "VP8X", [10, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0], "ANMF", [6, 0, 0, 0], "SECRET");
  expect(() => cleanImage(bytes("RIFF", [body.length, 0, 0, 0], [...body]))).toThrow(/animated/);
});

it("shuts the live feed when switched off", async () => {
  const open = (ip: string) => send("/live", { headers: { upgrade: "websocket", origin: BASE, "cf-connecting-ip": ip } });
  const first = await open("10.9.9.1");
  expect(first.status).toBe(101);
  const closed = new Promise<number>((done) => first.webSocket!.addEventListener("close", (e) => done(e.code)));
  first.webSocket!.accept();
  await admin("POST", "settings/live_enabled", { on: false });
  expect(await closed).toBe(1001);
  await admin("POST", "settings/live_enabled", { on: true });
});

it("gives each address a limited number of places on the live feed", async () => {
  const feed = Object.create(LiveFeed.prototype) as LiveFeed;
  const here: Record<string, unknown[]> = { crowd: Array(10).fill({}) };
  Object.assign(feed, { env: { MAX_LIVE_VIEWERS: 500 }, ctx: { getWebSockets: (tag?: string) => (tag ? here[tag] ?? [] : here.crowd), acceptWebSocket: (_: WebSocket, [tag]: string[]) => (here[tag] = [{}]) } });
  const join = async (viewer: string) => (await feed.fetch(new Request("https://x/live", { headers: { "x-viewer": viewer } }))).status;
  expect(await join("crowd")).toBe(503);
  expect(await join("someone-else")).toBe(101);
  expect(here["someone-else"]).toHaveLength(1);
});
