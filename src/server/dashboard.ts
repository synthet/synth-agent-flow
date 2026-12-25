import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Dashboard assets live in `assets/dashboard/` (shipped with the package) so they stay editable
 * as plain HTML/CSS/JS. The page uses a strict CSP: no inline script or style.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = [path.join(here, "..", "..", "assets", "dashboard"), path.join(here, "..", "assets", "dashboard")].find((d) => {
  try {
    readFileSync(path.join(d, "index.html"));
    return true;
  } catch {
    return false;
  }
});

function load(name: string): string {
  if (!dir) throw new Error("agent-flow dashboard assets not found (assets/dashboard)");
  return readFileSync(path.join(dir, name), "utf8");
}

/** Binary asset: a string load would corrupt it. */
function loadBinary(...segments: string[]): Buffer {
  if (!dir) throw new Error("agent-flow dashboard assets not found (assets/dashboard)");
  return readFileSync(path.join(dir, ...segments));
}

export const DASHBOARD_HTML = load("index.html");
export const APP_JS = load("app.js");
export const APP_CSS = load("app.css");
/** The mark in the page header. The page doesn't link it: a linked SVG would win over the ICO and its hand-drawn 16 px image. */
export const FAVICON_SVG = load("favicon.svg");
export const FAVICON_ICO = loadBinary("..", "icons", "out", "favicon.ico");
