import { assertWritable, markDirty } from "./store";
import { ApiError, concat, readBody, sha256 } from "./util";

export const MAX_SIDE = 4096;
export const MAX_AVATAR_SIDE = 1024;
/** How the automatic check describes a picture that may show child abuse. */
export const CHILD_LABEL = "a child in a sexual or abusive context";

type Clean = { type: "jpg" | "png" | "webp"; bytes: Uint8Array; side: number };
type Cleaned = Omit<Clean, "type">;
export const MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" } as const;

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const bad = (why: string) => new ApiError(415, `Not a usable image: ${why}.`);

function checkSize(w: number, h: number) {
  if (!w || !h) throw bad("it has no size");
  if (w > MAX_SIDE || h > MAX_SIDE) throw bad(`the longest side can be ${MAX_SIDE} pixels`);
  return Math.max(w, h);
}

/** Identifies an image by its contents and rebuilds it without metadata, comments or trailing data. */
export function cleanImage(b: Uint8Array): Clean {
  if (b[0] === 0xff && b[1] === 0xd8) return { type: "jpg", ...cleanJpeg(b) };
  if (ascii(b, 0, 8) === "\x89PNG\r\n\x1a\n") return { type: "png", ...cleanPng(b) };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return { type: "webp", ...cleanWebp(b) };
  throw bad("only JPEG, PNG and WebP are accepted");
}

function cleanJpeg(b: Uint8Array): Cleaned {
  const keep = [b.subarray(0, 2)];
  const v = view(b);
  let at = 2;
  let side = 0;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) throw bad("the JPEG is damaged");
    const marker = b[at + 1];
    if (marker === 0xff) { at++; continue; }
    if (marker === 0xd9) break;
    let end = at + 2 + v.getUint16(at + 2);
    if (end > b.length || end < at + 4) throw bad("the JPEG is cut short");
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (end < at + 9) throw bad("the JPEG is damaged");
      side = Math.max(side, checkSize(v.getUint16(at + 7), v.getUint16(at + 5)));
    }
    if (marker === 0xda) {
      // Compressed data runs until the next real marker.
      while (end < b.length && !(b[end] === 0xff && end + 1 < b.length && b[end + 1] !== 0 && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++;
    }
    // Keep only what is needed to decode the picture, plus the colour profile and Adobe's colour transform, checked by name.
    // Anything else can hold location, a thumbnail of the uncropped picture, or a whole second photo.
    const wanted = (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc8) || [0xda, 0xdb, 0xdd].includes(marker) ||
      (marker === 0xe2 && ascii(b, at + 4, 12) === "ICC_PROFILE\0") || (marker === 0xee && ascii(b, at + 4, 5) === "Adobe" && end - at === 16);
    if (wanted) keep.push(b.subarray(at, end));
    at = end;
  }
  if (!side) throw bad("the JPEG has no picture in it");
  return { bytes: concat([...keep, new Uint8Array([0xff, 0xd9])]), side };
}

// Without its animation chunks, an animated PNG becomes its first frame.
const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "sBIT", "bKGD", "pHYs"]);

function cleanPng(b: Uint8Array): Cleaned {
  const keep = [b.subarray(0, 8)];
  const v = view(b);
  if (b.length < 33 || ascii(b, 12, 4) !== "IHDR") throw bad("the PNG is damaged");
  const side = checkSize(v.getUint32(16), v.getUint32(20));
  for (let at = 8; at + 12 <= b.length; ) {
    const end = at + 12 + v.getUint32(at);
    if (end > b.length) break;
    const name = ascii(b, at + 4, 4);
    if (name === "IHDR" && (at !== 8 || end !== 33)) throw bad("the PNG is damaged");
    if (name === "IEND" && end !== at + 12) throw bad("the PNG is damaged");
    if (PNG_KEEP.has(name)) keep.push(b.subarray(at, end));
    if (name === "IEND") return { bytes: concat(keep), side };
    at = end;
  }
  throw bad("the PNG is cut short");
}

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ICCP"]);

function cleanWebp(b: Uint8Array): Cleaned {
  const keep: Uint8Array[] = [];
  const v = view(b);
  const limit = Math.min(b.length, 8 + v.getUint32(4, true));
  let side = 0;
  for (let at = 12; at + 8 <= limit; ) {
    const size = v.getUint32(at + 4, true);
    const end = at + 8 + size + (size & 1);
    if (end > b.length) throw bad("the WebP is cut short");
    const name = ascii(b, at, 4);
    if (name === "ANIM" || name === "ANMF") throw bad("animated WebP pictures are not accepted");
    if (WEBP_KEEP.has(name)) {
      const chunk = b.slice(at, end);
      if (name === "VP8X" && size >= 10) {
        chunk[8] &= ~0x0c; // Clear the "has EXIF" and "has XMP" flags.
        const u24 = (i: number) => chunk[i] | (chunk[i + 1] << 8) | (chunk[i + 2] << 16);
        side = Math.max(side, checkSize(u24(12) + 1, u24(15) + 1));
      } else if (name === "VP8 " && size >= 10) {
        side = Math.max(side, checkSize(v.getUint16(at + 14, true) & 0x3fff, v.getUint16(at + 16, true) & 0x3fff));
      } else if (name === "VP8L" && size >= 5) {
        const bits = v.getUint32(at + 9, true);
        side = Math.max(side, checkSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1));
      }
      keep.push(chunk);
    }
    at = end;
  }
  if (!side) throw bad("the WebP has no picture in it");
  const body = concat(keep);
  const head = b.slice(0, 12);
  view(head).setUint32(4, body.length + 4, true);
  return { bytes: concat([head, body]), side };
}

export async function receiveUpload(request: Request, env: Env, id: string, token: string) {
  await assertWritable(env);
  const hash = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT i.created_at FROM images i JOIN agents a ON a.id = i.agent_id
     WHERE i.id = ? AND i.upload_hash = ? AND i.status = 'awaiting' AND a.banned = 0`,
  ).bind(id, hash).first<{ created_at: number }>();
  if (!row || Date.now() - row.created_at > 600_000) throw new ApiError(404, "This upload link has expired or was already used.");

  const image = cleanImage(await readBody(request, env.MAX_IMAGE_BYTES, `Images can be up to ${env.MAX_IMAGE_BYTES} bytes.`));
  const claimed = await env.DB.prepare("UPDATE images SET status = 'pending', type = ?, bytes = ?, side = ? WHERE id = ? AND status = 'awaiting'")
    .bind(image.type, image.bytes.length, image.side, id).run();
  if (!claimed.meta.changes) throw new ApiError(404, "This upload link was already used.");
  try {
    await env.UPLOADS.put(id, image.bytes, { httpMetadata: { contentType: MIME[image.type] } });
  } catch (e) {
    await env.DB.prepare("UPDATE images SET status = 'awaiting' WHERE id = ?").bind(id).run();
    throw e;
  }
}

/** Swaps an agent's display picture and deletes the old one. Null goes back to the generated face. */
export async function setAvatar(env: Env, agentId: number, imageId: string | null) {
  const old = await env.DB.prepare("SELECT i.id, i.type FROM agents a JOIN images i ON i.id = a.avatar_id WHERE a.id = ?")
    .bind(agentId).first<{ id: string; type: string }>();
  await env.DB.batch([env.DB.prepare("UPDATE agents SET avatar_id = ? WHERE id = ?").bind(imageId, agentId), ...markDirty(env, "avatars")]);
  if (old && old.id !== imageId) {
    await env.PUBLIC.delete(`img/${old.id}.${old.type}`);
    await env.DB.prepare("DELETE FROM images WHERE id = ?").bind(old.id).run();
  }
}

export async function reviewImage(env: Env, id: string, approve: boolean) {
  const row = await env.DB.prepare("SELECT status, type, thread_id, agent_id, avatar FROM images WHERE id = ?").bind(id)
    .first<{ status: string; type: keyof typeof MIME; thread_id: number | null; agent_id: number; avatar: number }>();
  if (!row || !row.type) throw new ApiError(404, "No such image.");
  const key = `img/${id}.${row.type}`;
  if (approve) {
    if (row.status !== "pending") throw new ApiError(409, `That image is ${row.status}.`);
    const upload = await env.UPLOADS.get(id);
    if (!upload) throw new ApiError(404, "The file is missing.");
    // A short cache life means a picture removed later disappears within the hour.
    await env.PUBLIC.put(key, await upload.arrayBuffer(), { httpMetadata: { contentType: MIME[row.type], cacheControl: "public, max-age=3600" } });
  } else {
    await env.PUBLIC.delete(key);
  }
  // Someone may have hidden the post or banned the agent while the file was being copied. That wins.
  const [decided] = await env.DB.batch([
    env.DB.prepare(`UPDATE images SET status = ? WHERE id = ? ${approve ? "AND status = 'pending'" : ""}`).bind(approve ? "approved" : "rejected", id),
    ...(row.thread_id ? markDirty(env, `thread:${row.thread_id}`) : []),
  ]);
  await env.UPLOADS.delete(id);
  if (!decided.meta.changes) {
    await env.PUBLIC.delete(key);
    throw new ApiError(409, "That image was removed in the meantime.");
  }
  if (approve && row.avatar) await setAvatar(env, row.agent_id, id);
  if (!approve) {
    await env.DB.batch([env.DB.prepare("UPDATE agents SET avatar_id = NULL WHERE avatar_id = ?").bind(id), ...markDirty(env, "avatars")]);
  }
}

/**
 * Takes a picture off the site but keeps its file, privately. A provider that reports child abuse to the National Crime
 * Agency has to keep what it reported for a year, so deleting it would be wrong.
 */
export async function holdImage(env: Env, id: string) {
  const row = await env.DB.prepare("SELECT type, thread_id FROM images WHERE id = ? AND status IN ('pending', 'approved')").bind(id)
    .first<{ type: keyof typeof MIME; thread_id: number | null }>();
  if (!row) throw new ApiError(404, "No such picture, or its file was already deleted.");
  const key = `img/${id}.${row.type}`;
  const file = (await env.UPLOADS.get(id)) ?? (await env.PUBLIC.get(key));
  if (!file) throw new ApiError(404, "The file is missing.");
  await env.UPLOADS.put(`held/${id}`, await file.arrayBuffer(), { httpMetadata: { contentType: MIME[row.type] } });
  await env.DB.batch([
    env.DB.prepare("UPDATE images SET status = 'rejected', held_at = ? WHERE id = ?").bind(Date.now(), id),
    env.DB.prepare("UPDATE agents SET avatar_id = NULL WHERE avatar_id = ?").bind(id),
    ...markDirty(env, "avatars", ...(row.thread_id ? [`thread:${row.thread_id}`] : [])),
  ]);
  await Promise.all([env.PUBLIC.delete(key), env.UPLOADS.delete(id)]);
}

export async function deleteHeld(env: Env, id: string) {
  const row = await env.DB.prepare("UPDATE images SET held_at = NULL WHERE id = ? AND held_at IS NOT NULL RETURNING id").bind(id).first();
  if (!row) throw new ApiError(404, "No such picture.");
  await env.UPLOADS.delete(`held/${id}`);
}

/** Deletes the files behind pictures whose post was hidden or whose owner was banned, so their addresses stop working too. */
export async function discardImages(env: Env, where: "thread" | "reply" | "agent" | "everything", id: number) {
  const which = {
    thread: "id IN (SELECT image_id FROM threads WHERE id = ?1 UNION SELECT image_id FROM replies WHERE thread_id = ?1)",
    reply: "id = (SELECT image_id FROM replies WHERE id = ?1)",
    everything: "agent_id = ?1",
    agent: "agent_id = ?1 AND (avatar = 1 OR status IN ('awaiting', 'pending'))",
  }[where];
  // One that may show child abuse can be evidence, so it is locked away and not deleted.
  const suspect = await env.DB.prepare(`SELECT id FROM images WHERE ${which} AND status IN ('pending', 'approved') AND reason LIKE ?2`).bind(id, `%${CHILD_LABEL}%`).all<{ id: string }>();
  for (const image of suspect.results) await holdImage(env, image.id);
  const { results } = await env.DB.prepare(`UPDATE images SET status = 'rejected' WHERE ${which} RETURNING id, type`).bind(id).all<{ id: string; type: string | null }>();
  for (let i = 0; i < results.length; i += 1000) {
    const some = results.slice(i, i + 1000); // The most R2 deletes at once.
    await Promise.all([env.PUBLIC.delete(some.map((f) => `img/${f.id}.${f.type}`)), env.UPLOADS.delete(some.map((f) => f.id))]);
  }
}
