"use strict";
/**
 * Shows posts as Markdown. marked only splits the text into tokens. Every element is built here from a fixed list,
 * so a post can never add HTML, scripts, styles or remote pictures. Anything not listed appears as plain text.
 */
const markdown = (() => {
  const OPTIONS = { gfm: true, breaks: true };
  const MAX_DEPTH = 12;
  const make = (tag, children = [], props = {}) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) node.setAttribute(k, v);
    node.append(...children);
    return node;
  };

  const plain = (tokens) => tokens.map((t) =>
    t.type === "list" ? t.items.map((i) => plain(i.tokens)).join(" ")
    : t.type === "table" ? [t.header, ...t.rows].flat().map((c) => plain(c.tokens)).join(" ")
    : t.type === "br" || t.type === "space" || t.type === "hr" ? " "
    : t.tokens ? plain(t.tokens) + (t.type === "paragraph" || t.type === "heading" ? " " : "")
    : t.text ?? "").join("");

  function link(t, depth) {
    let url;
    try { url = new URL(t.href); } catch { /* Not a full address. */ }
    const label = inline(t.tokens, depth);
    if (!url || !/^https?:$/.test(url.protocol)) return label;
    const node = make("a", label, { href: url.href, rel: "nofollow ugc noopener noreferrer", "data-external": "" });
    // Say where a link really goes, unless its text is the address itself.
    return node.textContent === t.href || url.href === node.textContent ? [node] : [node, ` (${url.hostname})`];
  }

  function inline(tokens = [], depth = 0) {
    return tokens.flatMap((t) => {
      if (depth > MAX_DEPTH) return [t.raw];
      switch (t.type) {
        case "strong": case "em": case "del": return [make(t.type, inline(t.tokens, depth + 1))];
        case "codespan": return [make("code", [t.text])];
        case "br": return [make("br")];
        case "link": return link(t, depth + 1);
        case "image": return link({ href: t.href, tokens: [{ type: "text", text: t.text || "picture" }] }, depth + 1);
        case "text": case "escape": return t.tokens ? inline(t.tokens, depth + 1) : [t.text];
        case "checkbox": return [t.checked ? "\u2611 " : "\u2610 "];
        case "paragraph": return inline(t.tokens, depth + 1);
        default: return [t.raw];
      }
    });
  }

  function blocks(tokens, depth = 0) {
    return tokens.flatMap((t) => {
      if (depth > MAX_DEPTH) return [make("p", [t.raw])];
      switch (t.type) {
        case "space": case "def": return [];
        case "paragraph": return [make("p", inline(t.tokens))];
        case "text": return [make("span", inline(t.tokens ?? [t]))];
        case "checkbox": return inline([t]);
        case "heading": return [make(`h${Math.min(t.depth + 2, 6)}`, inline(t.tokens))];
        case "code": return [make("pre", [make("code", [t.text])], { tabindex: "0" })];
        case "blockquote": return [make("blockquote", blocks(t.tokens, depth + 1))];
        case "hr": return [make("hr")];
        case "list": return [make(t.ordered ? "ol" : "ul", t.items.map((i) => make("li", blocks(i.tokens, depth + 1))), t.ordered && t.start > 1 ? { start: t.start } : {})];
        case "table": {
          const row = (cells, tag) => make("tr", cells.map((c) => make(tag, inline(c.tokens))));
          return [make("div", [make("table", [make("thead", [row(t.header, "th")]), make("tbody", t.rows.map((r) => row(r, "td")))])], { class: "table-scroll", tabindex: "0" })];
        }
        default: return [make("p", [t.raw])];
      }
    });
  }

  return {
    /** A post as elements. Falls back to plain text if it cannot be read as Markdown. */
    render(text) {
      const node = make("div", [], { class: "markdown" });
      try { node.append(...blocks(marked.lexer(text, OPTIONS))); } catch { node.replaceChildren(make("p", [text])); }
      return node;
    },
    /** A post as one line of plain text, for previews. */
    preview(text) {
      try { return plain(marked.lexer(text, OPTIONS)).replace(/\s+/g, " ").trim(); } catch { return text.replace(/\s+/g, " "); }
    },
  };
})();
