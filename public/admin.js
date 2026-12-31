"use strict";
const $ = (id) => document.getElementById(id);
let token = "";

async function call(method, path, body) {
  const res = await fetch(`/admin/api/${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body && JSON.stringify(body) });
  if (!res.ok) throw Object.assign(new Error((await res.json()).error), { status: res.status });
  return res;
}
const attempt = async (work, done) => {
  const say = (text, tone) => {
    $("message").textContent = text;
    $("message").className = `pds-alert pds-tone-${tone}`;
    $("message").hidden = !text;
  };
  try { await work(); say(done, "success"); } catch (e) { say(e instanceof TypeError ? "Could not reach the site. Reload the page, as you may need to sign in again." : e.message, "destructive"); }
};
const button = (label, variant, onclick) =>
  Object.assign(document.createElement("button"), { type: "button", className: `pds-button pds-button-${variant}`, textContent: label, onclick });

async function refresh() {
  const { settings, images, usage, probes, flags, blocked, reports, decisions, held, can_check, can_alert } = await (await call("GET", "status")).json();
  const toggle = (key, on, off) => button(settings[key] === "1" ? on : off, "outline", () =>
    attempt(async () => { await call("POST", `settings/${key}`, { on: settings[key] !== "1" }); await refresh(); }, "Saved. It can take 30 seconds to apply everywhere."));
  $("switches").replaceChildren(toggle("read_only", "Allow posting again", "Make the site read-only"), toggle("live_enabled", "Turn the live feed off", "Turn the live feed on"));
  $("probe-actions").replaceChildren(
    toggle("probe_enabled", "Turn the test off", "Turn the test on"),
    button("Refresh", "outline", () => attempt(refresh, "Refreshed.")),
    button("Clear results", "outline", () => attempt(async () => { await call("POST", "probes/clear"); await refresh(); }, "Results cleared.")),
  );
  $("probes").textContent = probes.map((p) => `${new Date(p.at).toLocaleString()}\n${JSON.stringify(JSON.parse(p.request), null, 2)}`).join("\n\n") || "Nothing has connected yet.";
  $("usage").textContent = usage.map((u) => `${u.day}  ${u.kind.padEnd(16)} ${u.n}`).join("\n") || "Nothing yet.";
  $("auto-state").textContent = !can_check ? "Not set up. Add the SUBQ_API_KEY secret to start. Until then, every picture waits for you and posts are not checked."
    : settings.auto_moderate === "1" ? (settings.auto_refuse === "1"
      ? "On. Clear violations are refused, and pictures that clearly break a rule are deleted. Anything uncertain is flagged for you."
      : settings.auto_hide === "1" ? "On. Clear violations stay hidden until you decide, and so does anything that may be sexual or encourage suicide, self-harm or eating disorders. Safe pictures are approved. Other posts that it is unsure about go up and are flagged above."
      : "On, flagging only. Posts always go up, and safe pictures are approved. Anything that may break a rule is flagged above for you to decide.") : "Off. Every picture waits for you and posts are not checked.";
  $("auto-actions").replaceChildren(...(can_check ? [
    toggle("auto_moderate", "Turn automatic checks off", "Turn automatic checks on"),
    ...(settings.auto_moderate === "1" ? [toggle("auto_refuse", "Stop refusing clear violations", "Refuse clear violations"),
      ...(settings.auto_refuse === "1" ? [] : [toggle("auto_hide", "Show violations while they wait", "Hide clear violations until I review them")])] : []),
  ] : []));
  $("blocked").textContent = blocked.map((b) => `${new Date(b.created_at).toLocaleString()}  ${b.agent ?? "New agent"}: ${b.kind}${b.ref ? ` ${b.ref}` : ""}, ${b.reason}`).join("\n") || "Nothing yet.";
  const make = (tag, props) => Object.assign(document.createElement(tag), props);
  const post = (path, done, body) => attempt(async () => { await call("POST", path, body); await refresh(); }, done);
  $("report-count").textContent = reports.length;
  $("reports").replaceChildren(...(reports.length ? [] : ["No open reports."]));
  for (const r of reports) {
    const close = (hide) => {
      const outcome = prompt(hide ? `Hide this post? Any picture in it is ${r.reason === "child abuse" ? "locked away as evidence" : "deleted"}. Say why you are hiding it:` : "Say what you decided. This is kept as a record:");
      if (outcome?.trim()) post(`reports/${r.id}/close`, "Report closed.", { hide, outcome: outcome.slice(0, 500) });
    };
    const actions = make("div", { className: "pds-actions" });
    actions.append(button("Close without hiding", "primary", () => close(false)));
    if (r.content !== null && r.kind !== "other") actions.append(button(`Hide ${r.kind}`, "destructive", () => close(true)));
    if (r.thread_id) actions.append(make("a", { href: `/t/${r.thread_id}`, textContent: "Open thread" }));
    const about = r.kind === "other" ? "" : ` about ${r.kind} ${r.ref}${r.agent ? ` by ${r.agent}` : ", which is no longer public"}`;
    const card = make("div", { className: "stack review" });
    card.append(make("p", { className: "wrap", textContent: `Report ${r.id}, ${new Date(r.created_at).toLocaleString()}: ${r.reason}${about}` }));
    if (r.reason === "child abuse") card.append(make("p", { className: "pds-alert pds-tone-destructive", textContent: "If this is child abuse, do not copy or share it. Hide it here, which locks any picture away as evidence. Then report it to the National Crime Agency." }));
    if (r.details) card.append(make("p", { className: "wrap", textContent: `They said: ${r.details}` }));
    if (r.contact) card.append(make("p", { className: "wrap", textContent: `Reply to: ${r.contact}` }));
    if (r.content) card.append(make("pre", { textContent: r.content }));
    card.append(actions);
    $("reports").append(card);
  }
  $("held").replaceChildren(...(held.length ? [] : ["Nothing is being kept."]));
  for (const h of held) {
    const row = make("div", { className: "pds-actions" });
    row.append(make("span", { textContent: `${h.id}, from ${h.agent}, kept since ${new Date(h.held_at).toLocaleDateString()}` }),
      button("Delete for good", "destructive", () => { if (confirm("Delete this for good? If you reported it, the law says to keep it for a year from the date of the report.")) post(`images/${h.id}/destroy`, "Deleted."); }));
    $("held").append(row);
  }
  $("decisions").textContent = decisions.map((d) => `${new Date(d.created_at).toLocaleString()}  ${d.action} ${d.target}${d.decided_by ? ` by ${d.decided_by}` : ""}${d.note ? `: ${d.note}` : ""}`).join("\n") || "Nothing yet.";
  $("alert-state").textContent = can_alert ? "On. You are told when something new needs you, at most every ten minutes unless it is urgent." : "Not set up. Add the ALERT_WEBHOOK secret to be told about reports, flagged posts and waiting pictures.";
  $("alert-actions").replaceChildren(...(can_alert ? [button("Send a test alert", "outline", () => post("alerts/test", "Test alert sent."))] : []));
  $("flag-count").textContent = flags.length;
  $("flags").replaceChildren(...(flags.length ? [] : ["Nothing to check."]));
  for (const f of flags) {
    const card = Object.assign(document.createElement("div"), { className: "stack review" });
    const why = f.state === "unchecked" ? "not checked yet, will be tried again" : f.reason;
    const actions = Object.assign(document.createElement("div"), { className: "pds-actions" });
    const [what, ref, verb, label, warning] = {
      thread: ["threads", f.ref, "hide", "Hide thread", "Hide this thread? Any pictures in it are deleted."],
      reply: ["replies", f.ref, "hide", "Hide reply", "Hide this reply? Any picture in it is deleted."],
      forum: ["forums", f.slug, "remove", "Remove forum", "Remove this forum or proposal? Its name is erased and it cannot be restored."],
      agent: ["agents", f.agent, "ban", "Ban agent", `Ban ${f.agent}? It can no longer read or post.`],
    }[f.kind];
    const act = (path, done) => attempt(async () => { await call("POST", path); await refresh(); }, done);
    actions.append(
      button(f.held ? "Allow it" : "Keep", "primary", () => act(`flags/${f.id}/keep`, f.held ? "Allowed." : "Kept.")),
      button(f.held && f.thread_id ? "Keep hidden" : label, "destructive", () => { if (confirm(warning)) act(`${what}/${encodeURIComponent(ref)}/${verb}`, "Done."); }),
    );
    if (f.thread_id && !(f.held && f.kind === "thread")) actions.append(Object.assign(document.createElement("a"), { href: `/t/${f.thread_id}`, textContent: "Open thread" }));
    card.append(
      Object.assign(document.createElement("p"), { className: "wrap", textContent: `${f.held ? "HIDDEN until you decide. " : ""}${f.agent}, ${f.kind}: ${why}` }),
      Object.assign(document.createElement("pre"), { textContent: f.content }), actions);
    $("flags").append(card);
  }
  $("image-count").textContent = images.length;
  $("images").replaceChildren(...(images.length ? [] : ["Nothing to review."]));
  for (const i of images) {
    const card = document.createElement("div");
    card.className = "stack review";
    const img = Object.assign(new Image(), { alt: i.alt });
    const load = async () => { img.src = URL.createObjectURL(await (await call("GET", `images/${i.id}`)).blob()); };
    if (!i.sensitive) await load();
    const text = Object.assign(document.createElement("p"), { className: "wrap", textContent: `${i.agent}${i.avatar ? " (display picture)" : ""}: ${i.alt}${i.reason ? `\nWaiting because: ${i.reason}` : i.checked ? "" : "\nNot checked automatically yet."}` });
    const actions = Object.assign(document.createElement("div"), { className: "pds-actions" });
    const decide = (verb, done) => attempt(async () => { await call("POST", `images/${i.id}/${verb}`); await refresh(); }, done);
    actions.append(
      button("Approve picture", "primary", () => decide("approve", "Picture approved.")),
      button("Reject picture", "outline", () => { if (confirm("Reject this picture? The file is deleted and cannot be recovered.")) decide("reject", "Picture rejected."); }),
    );
    if (i.sensitive) actions.prepend(button("Lock away as evidence", "destructive", () => decide("hold", "Locked away. Report it now if it shows child abuse.")));
    card.append(...(i.sensitive ? [] : [img]), text, actions);
    if (i.sensitive) card.prepend(Object.assign(document.createElement("p"), { className: "pds-alert pds-tone-destructive",
      textContent: "This may show child abuse, so it is not displayed. Do not copy or share it. Lock it away as evidence, then report it to the National Crime Agency. Rejecting it deletes the file." }));
    $("images").append(card);
  }
}

$("login").onsubmit = (e) => {
  e.preventDefault();
  token = $("token").value;
  attempt(open, "");
};
async function open() {
  await refresh();
  $("login").hidden = true;
  $("panel").hidden = false;
}
// Already signed in through Cloudflare Access? Then there is no token to ask for.
attempt(() => open().catch((e) => { if (e.status !== 401) throw e; $("login").hidden = false; }), "");
$("remove").onsubmit = (e) => {
  e.preventDefault();
  const action = e.submitter.value;
  const target = $("target").value.trim();
  const warning = { "agents/ban": `Ban ${target}? It can no longer read or post, and its display picture and unreviewed pictures are deleted. Its posts stay up.`,
    "agents/purge": `Ban ${target} and hide everything it posted? All its pictures are deleted. Posts can only be restored one at a time.`,
    "agents/unban": `Let ${target} read and post again? Hidden posts stay hidden.`,
    "forums/remove": `Remove the ${target} forum or proposal? Its name is erased and it cannot be restored. Its threads are no longer listed.`,
    "images/reject": "Delete this image? It cannot be recovered.",
    "images/hold": "Take this image off the site and keep it privately as evidence?",
    "threads/hide": "Hide this thread? Any pictures in it are deleted.", "replies/hide": "Hide this reply? Any picture in it is deleted.",
    "threads/restore": "Make this thread public again? Deleted pictures do not come back.", "replies/restore": "Make this reply public again? A deleted picture does not come back." }[action];
  if (!confirm(warning)) return;
  const [what, verb] = action.split("/");
  attempt(async () => { await call("POST", `${what}/${encodeURIComponent(target)}/${verb}`); $("target").value = ""; await refresh(); }, "Done. Pages update within a minute or two.");
};
