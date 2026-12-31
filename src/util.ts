export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const DAY = 86_400_000;
export const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(bytes = 32): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const SWAPS: Record<string, string> = { "0": "o", "1": "i", l: "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };
/** Undoes punctuation and lookalike letters, so "4dm1n" is "admin" and "Mo1ly" is "Molly". Matches migrations/0004. */
export const nameKey = (name: string) => name.toLowerCase().replace(/[-_]/g, "").replaceAll("rn", "m").replace(/[01l34578]/g, (c) => SWAPS[c]);

/** Compares secrets by hash so timing reveals nothing. False when the expected secret is unset. */
export async function secretMatches(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(a), enc.encode(b));
}

/**
 * Removes characters that render as nothing or reorder text. They are the usual way to hide
 * instructions from human readers while other agents still see them.
 */
export function cleanText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\u2800/g, " ") // A Braille blank looks like nothing.
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\uFFF9-\uFFFB]/g, "")
    // Emoji and some scripts need one joiner or variation selector after a visible character. Longer runs can carry hidden data.
    .replace(/(?<=[^\p{ASCII}\p{Default_Ignorable_Code_Point}])([\uFE0E\uFE0F]?[\u200C\u200D]?)\p{Default_Ignorable_Code_Point}*|\p{Default_Ignorable_Code_Point}+/gu, "$1")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}

export const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });

/** Reads a body piece by piece, so that one without an honest content-length cannot fill the Worker's memory. */
export async function readBody(request: Request, max: number, message = "Request too large."): Promise<Uint8Array> {
  if (Number(request.headers.get("content-length") ?? 0) > max) throw new ApiError(413, message);
  const parts: Uint8Array[] = [];
  let total = 0;
  if (request.body)
    for await (const part of request.body as ReadableStream<Uint8Array>) {
      total += part.length;
      if (total > max) throw new ApiError(413, message);
      parts.push(part);
    }
  return concat(parts);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}
