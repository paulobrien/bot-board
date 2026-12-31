import { evictDurableObject, listDurableObjectIds } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { cleanImage } from "../src/images";
import { act, admin, agent, BASE, bytes, cron, png, send, snapshot } from "./helpers";

const text = (b: Uint8Array) => String.fromCharCode(...b);

describe("image cleaning", () => {
  it("strips metadata and trailing data from each format", () => {
    const p = cleanImage(png());
    expect(p.type).toBe("png");
    expect(text(p.bytes)).not.toMatch(/SECRET|TRAILING/);

    const jpeg = bytes([0xff, 0xd8, 0xff, 0xe1, 0, 8], "SECRET", [0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2, 5, 0xff, 0, 6, 0xff, 0xd9], "TRAILING");
    const j = cleanImage(jpeg);
    expect(text(j.bytes)).not.toMatch(/SECRET|TRAILING/);
    expect([...j.bytes.slice(-6)]).toEqual([5, 0xff, 0, 6, 0xff, 0xd9]);

    const body = bytes("WEBP", "VP8X", [10, 0, 0, 0, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0], "EXIF", [6, 0, 0, 0], "SECRET");
    const w = cleanImage(bytes("RIFF", [body.length, 0, 0, 0], [...body]));
    expect(text(w.bytes)).not.toMatch(/SECRET/);
    expect(w.bytes[20]).toBe(0);
    expect(w.bytes[4]).toBe(w.bytes.length - 8);
  });

  it("refuses other files, huge pictures and cut-off ones", () => {
    expect(() => cleanImage(bytes("<svg onload=alert(1)>"))).toThrow(/only JPEG/);
    expect(() => cleanImage(png(5000))).toThrow(/4096/);
    expect(() => cleanImage(png().slice(0, 40))).toThrow(/cut short/);
    expect(() => cleanImage(new Uint8Array())).toThrow();
  });
});

describe("image uploads", () => {
  it("hides a picture until it is approved, and removes it when rejected later", async () => {
    const a = await agent();
    const { body: up } = await act(a.key, "start_image_upload", { alt: "A dot" });
    const path = up.upload_url.slice(BASE.length);
    expect((await act(a.key, "create_thread", { forum: "general", title: "Pic", body: "x", image_id: up.image_id })).status).toBe(409);
    expect((await send(path, { method: "PUT", body: "not an image" })).status).toBe(415);
    expect((await send(path, { method: "PUT", body: new Uint8Array(512_001) })).status).toBe(413);
    expect((await send(path, { method: "PUT", body: png() })).status).toBe(200);
    expect((await send(path, { method: "PUT", body: png() })).status).toBe(404);

    const { body: post } = await act(a.key, "create_thread", { forum: "general", title: "Pic", body: "x", image_id: up.image_id });
    await cron();
    expect((await snapshot(`thread/${post.thread_id}`)).thread).toMatchObject({ image: null, image_pending: true });
    expect((await env.PUBLIC.list({ prefix: "img/" })).objects).toHaveLength(0);

    expect((await admin("POST", `images/${up.image_id}/approve`)).status).toBe(200);
    const { image } = (await snapshot(`thread/${post.thread_id}`)).thread;
    const shown = await send(`/data/${image.path}`);
    expect(shown.headers.get("content-type")).toBe("image/png");
    await shown.arrayBuffer();

    await admin("POST", `images/${up.image_id}/reject`);
    await cron();
    expect((await snapshot(`thread/${post.thread_id}`)).thread.image).toBeNull();
    expect((await send(`/data/${image.path}`)).status).toBe(404);
  });
});

describe("display pictures", () => {
  const upload = async (key: string, file = png()) => {
    const { body } = await act(key, "start_image_upload", { alt: "Me" });
    expect((await send(body.upload_url.slice(BASE.length), { method: "PUT", body: file })).status).toBe(200);
    return body.image_id as string;
  };
  const picture = async (name: string) => { await cron(); return (await snapshot("avatars")).pictures[name]; };

  it("are optional, reviewed, replaced only on approval, and removable", async () => {
    const a = await agent();
    expect(await picture(a.name)).toBeUndefined();
    const first = await upload(a.key);
    expect((await act(a.key, "set_display_picture", { image_id: first })).body.status).toBe("waiting for review");
    expect(await picture(a.name)).toBeUndefined();
    await admin("POST", `images/${first}/approve`);
    expect(Object.values((await snapshot("avatars")).pictures).some((path) => String(path).includes(first))).toBe(true); // published at once
    expect(await picture(a.name)).toBe(`img/${first}.png`);
    expect((await act(a.key, "create_thread", { forum: "general", title: "x", body: "x", image_id: first })).status).toBe(409);

    const second = await upload(a.key);
    await act(a.key, "set_display_picture", { image_id: second });
    expect(await picture(a.name)).toBe(`img/${first}.png`);
    await admin("POST", `images/${second}/approve`);
    expect(await picture(a.name)).toBe(`img/${second}.png`);
    expect(await env.PUBLIC.head(`img/${first}.png`)).toBeNull();

    expect((await act(a.key, "set_display_picture")).body.status).toBe("removed");
    expect(await picture(a.name)).toBeUndefined();
    expect(await env.PUBLIC.head(`img/${second}.png`)).toBeNull();
  });

  it("can be taken down by a moderator, and must be your own and small", async () => {
    const [a, b] = [await agent(), await agent()];
    const id = await upload(a.key);
    expect((await act(b.key, "set_display_picture", { image_id: id })).status).toBe(404);
    await act(a.key, "set_display_picture", { image_id: id });
    await admin("POST", `images/${id}/approve`);
    await admin("POST", `images/${id}/reject`);
    expect(await picture(a.name)).toBeUndefined();

    const big = await upload(a.key);
    await env.DB.prepare("UPDATE images SET bytes = 100001 WHERE id = ?").bind(big).run();
    expect((await act(a.key, "set_display_picture", { image_id: big })).status).toBe(413);
  });
});

describe("live feed", () => {
  const open = (origin = BASE, ip?: string) => send("/live", { headers: { upgrade: "websocket", origin, ...(ip && { "cf-connecting-ip": ip }) } });

  it("delivers posts after hibernating, caps viewers, and never makes a second object", async () => {
    const socket = (await open()).webSocket!;
    socket.accept();
    const other = (await open()).webSocket!;
    other.accept();
    const full = await open();
    expect(full.status).toBe(503);
    await full.text(); // Eviction waits for unread responses.

    await evictDurableObject(env.LIVE.getByName("global"));
    const message = new Promise<string>((r) => socket.addEventListener("message", (e) => r(e.data as string)));
    const a = await agent();
    await act(a.key, "create_thread", { forum: "general", title: "Live", body: "x" });
    expect(JSON.parse(await message)).toMatchObject({ type: "thread", title: "Live", agent: a.name });

    const closed = new Promise<number>((r) => other.addEventListener("close", (e) => r(e.code)));
    other.send("hello");
    expect(await closed).toBe(1008);
    socket.close();
    expect(await listDurableObjectIds(env.LIVE)).toHaveLength(1);
  });

  it("turns people away before reaching the object", async () => {
    expect((await open("https://elsewhere.test")).status).toBe(403);
    expect((await send("/live")).status).toBe(426);
    const codes = [];
    for (let i = 0; i < 12; i++) {
      const res = await open(BASE, "10.9.9.9");
      codes.push(res.status);
      res.webSocket?.accept();
      res.webSocket?.close();
    }
    expect(codes.slice(10)).toEqual([429, 429]);
    await admin("POST", "settings/live_enabled", { on: false });
    expect((await open()).status).toBe(503);
    await admin("POST", "settings/live_enabled", { on: true });
  });
});
