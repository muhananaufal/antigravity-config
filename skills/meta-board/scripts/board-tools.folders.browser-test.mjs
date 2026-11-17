#!/usr/bin/env node
// Browser test for hiding parent folders on the board (gemini-config-22). On the board the filter row is unseen and
// the command menu is the one way to filter (gemini-config-20), so folders are hidden and shown from the menu:
// "Folders: ..." opens a list that stays open, one "Hide <name>" or "Show <name>" per folder.
// The board is built from a throwaway database, never the real one, and opened from disk on a phone-sized screen.
//
//   node board-tools.folders.browser-test.mjs
//
// Exit 0 = all checks passed, 1 = a check failed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launch, sleep } from "../../meta-prd/scripts/lib/browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, "board-tools.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "board-folders-test-"));
const env = { ...process.env, AETHERIS_BOARD: path.join(TMP, "board.db") };
delete env.CLAUDE_CODE_SESSION_ID;
function tool(args) {
  const out = spawnSync(process.execPath, ["--no-warnings", TOOL, ...args], { encoding: "utf8", env });
  if (out.status !== 0) throw new Error(`board-tools ${args.join(" ")} failed:\n${out.stdout}${out.stderr}`);
}
let counter = 0;
function add(folder, project, title) {
  const dir = path.join(TMP, folder, project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(TMP, `ticket-${++counter}.json`);
  fs.writeFileSync(file, JSON.stringify({ title, summary: "A ticket made for the folder filter test, with a summary long enough to be accepted.",
    done_when: ["The folder filter shows or hides this card as expected."], sources: [{ claim: "Made for the test", source: "board-tools.folders.browser-test.mjs" }],
    approved_by: "user", user_words: "ok", type: "feature" }));
  tool(["add", "--file", file, "--dir", dir]);
}
let failed = 0;
const report = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? "  (" + String(detail).slice(0, 260) + ")" : ""}`);
};

// Three folders, four projects, six tickets.
add("work", "alpha", "Export claims to Excel");
add("work", "alpha", "Claim limit per month");
add("work", "beta", "Import employees from Excel");
add("home", "gamma", "Sort the photo archive");
add("home", "gamma", "Renew the domain name");
add("lab", "delta", "Try the new parser");
tool(["set", "work-alpha-2", "--status", "doing"]);
const site = path.join(TMP, "site");
tool(["report", "--out", site]);

const browser = await launch();
const until = async (probe, tries = 60) => { for (let i = 0; i < tries; i++) { const v = await browser.evaluate(probe).catch(() => null); if (v) return v; await sleep(150); } return null; };
const load = async () => {
  await browser.send("Page.navigate", { url: pathToFileURL(path.join(site, "index.html")).href });
  await until(`Boolean(window.__board && window.__boardFilters && document.querySelector("a.ticket"))`);
};
const shown = () => browser.evaluate(`[...document.querySelectorAll("a.ticket")].filter((c) => !c.hidden).map((c) => c.getAttribute("href").slice(1)).sort().join(",")`);
const counts = () => browser.evaluate(`[...document.querySelectorAll("[data-count]")].reduce((sum, e) => sum + Number(e.textContent), 0)`);
const hidden = () => browser.evaluate(`window.__boardFilters.read().hiddenFolders.join(",")`).catch(() => "unreadable");
const labels = () => browser.evaluate(`[...document.querySelectorAll("[data-palette-list] [role=option]")].map((o) => (o.querySelector("[data-label]") || o).textContent.trim())`);
const heading = () => browser.evaluate(`(() => { const h = document.querySelector("[data-palette-heading]"); return h && !h.hidden ? h.textContent.trim() : ""; })()`);
const marked = () => browser.evaluate(`((document.querySelector('[data-palette-list] [aria-selected="true"]') || {}).textContent || "").trim()`);
const status = () => browser.evaluate(`document.querySelector("[data-board-status]").textContent`);
const menuOpen = () => browser.evaluate(`Boolean(document.querySelector("dialog[data-palette]").open)`);
const openMenu = async () => { await browser.evaluate(`document.querySelector("[data-palette-open]").click(); true`); await until(`document.querySelector("dialog[data-palette]").open`); };
const closeMenu = async () => { await browser.evaluate(`(() => { const d = document.querySelector("dialog[data-palette]"); if (d.open) d.close(); return true; })()`); await sleep(150); };
// A real click at the middle of the choice: the menu closes on a click outside its box, and a scripted click() has no position.
const pick = async (label) => {
  const at = await browser.evaluate(`(() => { const o = [...document.querySelectorAll("[data-palette-list] [role=option]")].find((o) => (o.querySelector("[data-label]") || o).textContent.trim() === ${JSON.stringify(label || "")}); if (!o) return null; o.scrollIntoView({ block: "nearest" }); const r = o.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (!at) return false;
  for (const type of ["mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
  await sleep(250);
  return true;
};
const type = async (text) => { await browser.evaluate(`(() => { const i = document.querySelector("[data-palette-input]"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`); await sleep(200); };
const ALL = "home-gamma-1,home-gamma-2,lab-delta-1,work-alpha-1,work-alpha-2,work-beta-1";

try {
  await browser.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 2, mobile: true });
  await load();
  report("every ticket shows to begin with", (await shown()) === ALL, await shown());
  report("the cards carry their folder", (await browser.evaluate(`document.querySelector('a.ticket[href="#home-gamma-1"]').getAttribute("data-group")`)) === "home");

  await openMenu();
  const menu = await labels();
  report("the menu has a Folders entry right after the project, saying all are shown", menu.indexOf("Folders: all shown") > -1 && menu.indexOf("Folders: all shown") === menu.indexOf("Project: All projects") + 1, menu.join(" | "));
  await pick("Folders: all shown");
  report("it opens a list with one Hide choice per folder, in name order", JSON.stringify(await labels()) === JSON.stringify(["Hide home", "Hide lab", "Hide work"]) && (await heading()) === "Folders: all shown", `${await heading()} | ${(await labels()).join(" | ")}`);
  await pick("Hide work");
  report("after hiding one folder the menu stays on the list", (await menuOpen()) && (await heading()) === "Folders: 1 hidden", await heading());
  report("the list now offers to show that folder, and to show all", JSON.stringify(await labels()) === JSON.stringify(["Show all folders", "Hide home", "Hide lab", "Show work"]), (await labels()).join(" | "));
  await pick("Hide lab");
  report("a second folder is hidden in the same visit", (await menuOpen()) && (await hidden()) === "lab,work" && (await heading()) === "Folders: 2 hidden", `${await hidden()} | ${await heading()}`);
  report("the choice just used stays marked", (await marked()).includes("Show lab"), await marked());
  await closeMenu();
  report("hiding two folders hides every ticket of both", (await shown()) === "home-gamma-1,home-gamma-2", await shown());
  report("the column numbers follow", (await counts()) === 2, String(await counts()));
  report("the change is announced with the number of tickets shown", /2 tickets shown/.test(await status()), await status());
  report("the page still fits the phone", (await browser.evaluate(`document.documentElement.scrollWidth > window.innerWidth + 2`)) === false);

  await load();
  report("after a reload the same folders are still hidden", (await shown()) === "home-gamma-1,home-gamma-2" && (await hidden()) === "lab,work", `${await shown()} | ${await hidden()}`);
  await openMenu();
  report("and the menu says so without opening the list", (await labels()).includes("Folders: 2 hidden"), (await labels()).join(" | "));
  await closeMenu();

  await browser.evaluate(`window.__boardFilters.setProject("work-alpha"); true`);
  await sleep(200);
  report("choosing one project from a hidden folder still shows its tickets", (await shown()) === "work-alpha-1,work-alpha-2", await shown());
  await browser.evaluate(`window.__boardFilters.setProject(""); true`);
  await sleep(200);
  report("back on all projects the folders are hidden again", (await shown()) === "home-gamma-1,home-gamma-2", await shown());

  await openMenu();
  await pick("Folders: 2 hidden");
  await pick("Show lab");
  report("showing one folder brings its tickets back", (await shown()) === "home-gamma-1,home-gamma-2,lab-delta-1" && (await hidden()) === "work", `${await shown()} | ${await hidden()}`);
  await pick("Show all folders");
  report("Show all folders brings everything back in one step", (await shown()) === ALL && (await hidden()) === "" && (await heading()) === "Folders: all shown", `${await shown()} | ${await heading()}`);
  report("with nothing hidden the list no longer offers Show all", JSON.stringify(await labels()) === JSON.stringify(["Hide home", "Hide lab", "Hide work"]), (await labels()).join(" | "));

  await pick("Hide home");
  await pick("Hide lab");
  await pick("Hide work");
  await closeMenu();
  const empty = await browser.evaluate(`({ cards: [...document.querySelectorAll("a.ticket")].filter((c) => !c.hidden).length, texts: [...document.querySelectorAll("[data-column] .column-empty")].filter((e) => !e.hidden).length, columns: document.querySelectorAll("[data-column]").length })`);
  report("with every folder hidden each column shows its empty text", empty.cards === 0 && empty.columns > 0 && empty.texts === empty.columns && (await counts()) === 0, JSON.stringify(empty));
  await openMenu();
  await type("exclude");
  report("typing 'exclude' finds the entry", (await labels()).includes("Folders: 3 hidden"), (await labels()).join(" | "));
  await closeMenu();

  // ---- a folder that no longer exists is forgotten ----
  await browser.evaluate(`(() => { const saved = JSON.parse(localStorage.getItem("board-filters") || "{}"); saved.folders = "ghost/work"; localStorage.setItem("board-filters", JSON.stringify(saved)); return true; })()`);
  await load();
  report("a saved folder that is no longer on the board is dropped; the rest still applies", (await hidden()) === "work" && (await shown()) === "home-gamma-1,home-gamma-2,lab-delta-1", `${await hidden()} | ${await shown()}`);

  // ---- on a ticket page there is nothing to filter ----
  await browser.evaluate(`location.hash = "#home-gamma-1"; true`);
  await sleep(400);
  await openMenu();
  report("a ticket page's menu has no Folders entry", !(await labels()).some((l) => /^Folders:/.test(l)), (await labels()).join(" | "));
  await closeMenu();
  report("no script errors on the page", browser.pageErrors.length === 0, browser.pageErrors.slice(0, 3).join(" | "));
} finally {
  browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failure(s)` : "\nall checks passed");
process.exit(failed ? 1 : 0);
