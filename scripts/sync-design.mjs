// Copies the design system's compiled stylesheet and the Markdown reader, unchanged.
// Needs https://github.com/paulobrien/design-system in a folder beside this one, built with `npm run build`.
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
await copyFile(at("../../design-system/dist/styles.css"), at("../public/pds.css"));
await copyFile(at("../node_modules/marked/lib/marked.umd.js"), at("../public/marked.js"));
console.log("Updated public/pds.css and public/marked.js");
