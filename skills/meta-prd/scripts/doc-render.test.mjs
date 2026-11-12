#!/usr/bin/env node
// Checks doc-render against two failures seen on 2026-11-11: a page whose web-font stylesheet never answers,
// and a page taller than the 40-slice cap whose end could not be rendered.
//
//   node doc-render.test.mjs
//
// Needs Edge or Chrome (exit 3 when none is found, which is not a pass).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findBrowser } from "./lib/browser.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const render = path.join(here, "doc-render.mjs");
if (!findBrowser()) { console.log("NO BROWSER: skipped; this is not a pass"); process.exit(3); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doc-render-test-"));
let failed = 0;
function expect(name, condition, detail = "") {
  console.log(`${condition ? "ok  " : "FAIL"}  ${name}`);
  if (!condition) { failed++; if (detail) console.log(String(detail).split("\n").map((l) => `      ${l}`).join("\n")); }
}
const run = (args) => {
  const r = spawnSync(process.execPath, [render, ...args], { encoding: "utf8", timeout: 240000 });
  return { code: r.status, text: `${r.stdout || ""}${r.stderr || ""}` };
};
const page = (name, body, head = "") => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8">${head}<title>t</title></head><body>${body}</body></html>`);
  return file;
};

// 1. A stylesheet on an address that never answers must not stop the render.
const hanging = page("hanging.html", "<main><p>teks</p></main>", '<link rel="stylesheet" href="https://10.255.255.1/fonts.css">');
const out1 = path.join(tmp, "out1");
const r1 = run([hanging, "--only", "light", "--width", "1280", "--out", out1]);
const images1 = fs.existsSync(out1) ? fs.readdirSync(out1).filter((f) => f.endsWith(".png")) : [];
expect("an unreachable stylesheet is skipped and the page still renders", images1.length > 0 && !/did not finish loading/.test(r1.text), r1.text);
expect("the report says which stylesheet was skipped", /10\.255\.255\.1/.test(r1.text), r1.text);

// 2. --no-webfonts blocks external stylesheets outright.
const out2 = path.join(tmp, "out2");
const r2 = run([hanging, "--only", "light", "--width", "1280", "--out", out2, "--no-webfonts"]);
expect("--no-webfonts renders without waiting for any external stylesheet", fs.existsSync(out2) && fs.readdirSync(out2).some((f) => f.endsWith(".png")), r2.text);

// 3. --from renders the end of a page taller than the slice cap.
const tall = page("tall.html", '<main><div style="height:70000px;background:linear-gradient(#fff,#000)"></div></main>');
const out3 = path.join(tmp, "out3");
const r3 = run([tall, "--only", "light", "--width", "1280", "--out", out3, "--from", "41"]);
const names3 = fs.existsSync(out3) ? fs.readdirSync(out3).filter((f) => f.endsWith(".png")).sort() : [];
expect("--from 41 writes slices starting at 41 and reaches the end of the page", names3[0] === "tall-light-1280-41.png" && names3.includes("tall-light-1280-50.png"), `${names3.slice(0, 3).join(", ")} ... ${names3.slice(-2).join(", ")}\n${r3.text}`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
