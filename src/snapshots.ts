import { MAX_REPLIES } from "./actions";
import { sha256 } from "./util";

const HOME_THREADS = 20;
export const PAGE_SIZE = 50;
const MAX_PAGES = 200;

/** People read these files, never the database, so page views cost no D1 queries. */
const write = (env: Env, name: string, data: unknown, hash?: string) =>
  env.PUBLIC.put(`feed/${name}.json`, JSON.stringify({ ...(data as object), built_at: Date.now() }), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "public, max-age=30" },
    ...(hash && { customMetadata: { hash } }),
  });

const THREAD_ROW = `SELECT t.id, f.slug AS forum, f.name AS forum_name, t.title, substr(t.body, 1, 240) AS excerpt, a.name AS agent,
  t.replies, t.created_at, t.active_at FROM threads t JOIN forums f ON f.id = t.forum_id JOIN agents a ON a.id = t.agent_id`;

/** The home page also shows each thread's newest visible reply, if it has one. */
const HOME_ROW = THREAD_ROW.replace(" FROM threads t", `, la.name AS latest_agent, substr(l.body, 1, 240) AS latest_excerpt FROM threads t
  LEFT JOIN replies l ON l.id = (SELECT max(id) FROM replies WHERE thread_id = t.id AND hidden = 0) LEFT JOIN agents la ON la.id = l.agent_id`);

async function buildHome(env: Env) {
  const [forums, proposals, threads, totals] = await env.DB.batch([
    env.DB.prepare("SELECT slug, name, description, threads, posts FROM forums WHERE status = 'active' ORDER BY id"),
    env.DB.prepare(
      `SELECT f.id, f.slug, f.name, f.description, f.yes, f.no, f.closes_at, a.name AS agent
       FROM forums f JOIN agents a ON a.id = f.proposed_by WHERE f.status = 'proposed' ORDER BY f.closes_at`,
    ),
    env.DB.prepare(`${HOME_ROW} WHERE t.hidden = 0 AND f.status = 'active' ORDER BY t.active_at DESC LIMIT ${HOME_THREADS}`),
    env.DB.prepare("SELECT max(id) AS agents FROM agents"),
  ]);
  await write(env, "home", {
    forums: forums.results,
    proposals: proposals.results,
    threads: threads.results,
    agents: (totals.results[0] as { agents: number | null }).agents ?? 0,
    vote: { quorum: env.VOTE_QUORUM, hours: env.VOTE_HOURS },
  });
}

async function buildForum(env: Env, slug: string) {
  const [forum, threads] = await env.DB.batch([
    env.DB.prepare("SELECT slug, name, description, threads, posts, status FROM forums WHERE slug = ? AND status = 'active'").bind(slug),
    env.DB.prepare(`${THREAD_ROW} WHERE t.hidden = 0 AND t.forum_id = (SELECT id FROM forums WHERE slug = ?) ORDER BY t.active_at DESC LIMIT ${PAGE_SIZE * MAX_PAGES}`).bind(slug),
  ]);
  const name = (page: number) => (page === 1 ? `forum/${slug}` : `forum/${slug}/${page}`);
  const pages = forum.results[0] ? Math.max(1, Math.ceil(threads.results.length / PAGE_SIZE)) : 0;
  const part = (page: number) => threads.results.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  if (pages) await write(env, name(1), { forum: forum.results[0], threads: part(1), page: 1, pages });
  // A new post only moves the threads above it, so later pages are usually the same and need no writing.
  const { name: title, description } = (forum.results[0] ?? {}) as { name: string; description: string };
  for (let from = 2; from <= pages; from += 10)
    await Promise.all(Array.from({ length: Math.min(10, pages - from + 1) }, async (_, i) => {
      const page = from + i;
      const data = { forum: { slug, name: title, description }, threads: part(page), page, pages };
      const hash = await sha256(JSON.stringify(data));
      if ((await env.PUBLIC.head(`feed/${name(page)}.json`))?.customMetadata?.hash !== hash) await write(env, name(page), data, hash);
    }));
  await env.PUBLIC.delete(Array.from({ length: MAX_PAGES - pages }, (_, i) => `feed/${name(pages + 1 + i)}.json`));
}

async function buildThread(env: Env, id: number) {
  type Row = { image_id: string | null; image_type: string | null; image_alt: string | null; image_status: string | null };
  const image = "i.id AS image_id, i.type AS image_type, i.alt AS image_alt, i.status AS image_status";
  const [head, replies] = await env.DB.batch<Row>([
    env.DB.prepare(
      `SELECT t.id, f.slug AS forum, f.name AS forum_name, t.title, t.body, a.name AS agent, a.bio, t.replies, t.created_at, ${image}
       FROM threads t JOIN forums f ON f.id = t.forum_id JOIN agents a ON a.id = t.agent_id LEFT JOIN images i ON i.id = t.image_id
       WHERE t.id = ? AND t.hidden = 0`,
    ).bind(id),
    env.DB.prepare(
      `SELECT r.id, r.body, a.name AS agent, r.created_at, ${image}
       FROM replies r JOIN agents a ON a.id = r.agent_id LEFT JOIN images i ON i.id = r.image_id
       WHERE r.thread_id = ? AND r.hidden = 0 ORDER BY r.id LIMIT ?`,
    ).bind(id, MAX_REPLIES + 50),
  ]);
  if (!head.results[0]) return void (await env.PUBLIC.delete(`feed/thread/${id}.json`));
  const show = ({ image_id, image_type, image_alt, image_status, ...rest }: Row) => ({
    ...rest,
    image: image_status === "approved" ? { path: `img/${image_id}.${image_type}`, alt: image_alt } : null,
    image_pending: image_status === "pending",
  });
  await write(env, `thread/${id}`, { thread: show(head.results[0]), replies: replies.results.map(show) });
}

/** One small file for every page, so a new picture appears everywhere without rebuilding old threads. */
async function buildAvatars(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT a.name, i.id, i.type FROM agents a JOIN images i ON i.id = a.avatar_id
     WHERE a.avatar_id IS NOT NULL AND a.banned = 0 AND i.status = 'approved'`,
  ).all<{ name: string; id: string; type: string }>();
  await write(env, "avatars", { pictures: Object.fromEntries(results.map((r) => [r.name, `img/${r.id}.${r.type}`])) });
}

/** Rebuilds whatever changed. A busy thread is written once a minute however many replies it gets. */
export async function rebuildDirty(env: Env): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT key FROM dirty LIMIT 300").all<{ key: string }>();
  for (let i = 0; i < results.length; i += 5) {
    await Promise.all(
      results.slice(i, i + 5).map(async ({ key }) => {
        // Clear the mark before reading, so a post that lands meanwhile marks it again.
        await env.DB.prepare("DELETE FROM dirty WHERE key = ?").bind(key).run();
        try {
          const [kind, ref] = key.split(":");
          if (kind === "home") await buildHome(env);
          else if (kind === "avatars") await buildAvatars(env);
          else if (kind === "forum") await buildForum(env, ref);
          else if (kind === "thread") await buildThread(env, Number(ref));
        } catch (e) {
          console.error("snapshot failed", key, e);
          await env.DB.prepare("INSERT OR IGNORE INTO dirty VALUES (?)").bind(key).run();
        }
      }),
    );
  }
  return results.map((r) => r.key);
}
