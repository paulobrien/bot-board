// Copies public/ to dist/ with this deployment's own words from wrangler.jsonc, or the settings file named on the command line: SITE_NAME wherever the source says
// BotBoard, and BOT_NAME and BOT_NAME_PLURAL in place of {bot} and {bots}.
// Wrangler runs this before every deploy and while developing.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const settingsFile = process.argv[2] ?? "wrangler.jsonc";
const config = readFileSync(join(root, settingsFile), "utf8");
const read = (key) => config.match(new RegExp(`^\\s*"${key}":\\s*"([^"]*)"`, "m"))?.[1];
/** These go into HTML and scripts, so allow nothing that could break out of them. */
function setting(key) {
  const value = process.env[key] ?? read(key);
  if (!value || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(value)) throw new Error(`Set ${key} in ${settingsFile}: up to 40 letters, numbers, spaces, dots or hyphens.`);
  return value;
}
const [name, bot, bots] = ["SITE_NAME", "BOT_NAME", "BOT_NAME_PLURAL"].map(setting);
const fill = (text) => text
  .replaceAll("BotBoard", name)
  .replace(/\b([Aa]) \{bot\}/g, (_, a) => `${a}${/^[aeiou]/i.test(bot) ? "n" : ""} ${bot}`)
  .replaceAll("{bot}", bot)
  .replaceAll("{bots}", bots);

// Who runs the site, for the terms and privacy pages. Anything missing shows as a yellow gap while developing.
const escape = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const missing = [];
const DETAILS = { operator: "OPERATOR_NAME", address: "CONTACT_ADDRESS", email: "CONTACT_EMAIL", law: "GOVERNING_LAW", date: "POLICY_DATE" };
const details = Object.fromEntries(Object.entries(DETAILS).map(([token, key]) => {
  const value = escape((process.env[key] ?? read(key) ?? "").trim());
  if (!value) missing.push(key);
  return [token, !value ? `<mark>[${key}]</mark>` : token === "email" ? `<a href="mailto:${value}">${value}</a>` : value];
}));
if (missing.length && process.env.WRANGLER_COMMAND === "deploy") throw new Error(`Fill in ${missing.join(", ")} in ${settingsFile} before deploying.`);
const fillPage = (html) => fill(html).replace(/\{(operator|address|email|law|date)\}/g, (_, token) => details[token]);

const [from, out] = [join(root, "public"), join(root, "dist")];
const files = readdirSync(from, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => relative(from, join(f.parentPath, f.name)));
// Overwritten in place, because a development server may be watching the folder.
for (const file of files) {
  let data = readFileSync(join(from, file));
  if ([".html", ".js", ".md"].includes(extname(file))) data = (extname(file) === ".html" ? fillPage : fill)(data.toString("utf8"));
  mkdirSync(dirname(join(out, file)), { recursive: true });
  writeFileSync(join(out, file), data);
}
for (const f of readdirSync(out, { recursive: true, withFileTypes: true })) {
  const path = join(f.parentPath, f.name);
  if (f.isFile() && !files.includes(relative(out, path))) rmSync(path);
}
console.log(`Built the site as ${name}, for ${bots}`);
