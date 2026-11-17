#!/usr/bin/env node
// Opens a generated board in a real headless browser and uses its filters: project, title search,
// date range (created and updated), the calendar's keys, and the sideways scroll.
// The board is built from a throwaway database, never the real one.
//
//   node board-tools.browser-test.mjs [--shots <dir>]
//
// Exit 0 = all checks passed, 1 = a check failed, 3 = no browser found (nothing was tested; not a pass).
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { launch, findBrowser, sleep } from "../../meta-prd/scripts/lib/browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, "board-tools.mjs");
const shotsAt = process.argv.indexOf("--shots");
const SHOTS = shotsAt === -1 ? null : path.resolve(process.argv[shotsAt + 1] || "shots");

if (!findBrowser()) {
  console.log("NO BROWSER: no Edge or Chrome found; set DOC_BROWSER. Nothing was tested.");
  process.exit(3);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "board-browser-test-"));
const DB = path.join(TMP, "board.db");
let board = DB;
function tool(args, at) {
  // The claude session running this test is left out: a write would otherwise link it to every test ticket.
  const env = { ...process.env, AETHERIS_BOARD: board, BOARD_NOW: at };
  delete env.CLAUDE_CODE_SESSION_ID;
  const out = spawnSync(process.execPath, ["--no-warnings", TOOL, ...args], { encoding: "utf8", env });
  if (out.status !== 0) throw new Error(`board-tools ${args.join(" ")} failed:\n${out.stdout}${out.stderr}`);
}
let counter = 0;
function add(project, title, at, extra = {}) {
  const dir = path.join(TMP, "work", project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(TMP, `ticket-${++counter}.json`);
  fs.writeFileSync(file, JSON.stringify({
    title, summary: "A ticket made for the browser test, with a summary long enough to be accepted.",
    done_when: ["The filter shows or hides this card as expected."], sources: [{ claim: "Made for the test", source: "board-tools.browser-test.mjs" }],
    approved_by: "user", user_words: "ok", type: "feature", ...extra,
  }));
  tool(["add", "--file", file, "--dir", dir], at);
}

// Created on three different days; ticket 2 is updated later than it was created.
add("alpha", "Export claims to Excel", "2026-11-02T09:00:00+07:00");
add("alpha", "Claim limit per month", "2026-11-05T09:00:00+07:00");
add("beta", "Excel import for employees", "2026-11-09T09:00:00+07:00");
tool(["set", "work-alpha-2", "--status", "doing"], "2026-11-20T09:00:00+07:00");
const site = path.join(TMP, "site");
tool(["report", "--out", site], "2026-11-21T09:00:00+07:00");

// A second board with one crowded column, for "show more".
// It lives in its own folder: the pages are kept beside the board file, and two boards must not share one "site".
const CROWDED_DB = path.join(TMP, "crowded-board", "board.db");
fs.mkdirSync(path.dirname(CROWDED_DB), { recursive: true });
board = CROWDED_DB;
for (let i = 1; i <= 23; i++) add("gamma", `Bulk ticket number ${String(i).padStart(2, "0")}`, `2026-10-${String(i).padStart(2, "0")}T09:00:00+07:00`);
const crowded = path.join(TMP, "crowded-board", "site");
board = DB;

let failed = 0;
function report(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? "ok    " : "FAIL  "} ${name}${detail !== undefined && !ok ? ` (${typeof detail === "string" ? detail : JSON.stringify(detail)})` : ""}`);
}

const browser = await launch();
try {
  await browser.viewport(1280, 900);
  await browser.colorScheme("light");
  // The page draws itself from data.js after loading, so a check waits until the view is there.
  const drawn = async (probe) => { for (let i = 0; i < 80; i++) { if (await browser.evaluate(probe).catch(() => false)) return true; await sleep(100); } return false; };
  const openBoard = async (file) => { await browser.open(file); await drawn("Boolean(window.__board) && Boolean(document.querySelector('.board'))"); };
  const openTicket = async (dir, key) => { await browser.open(path.join(dir, "index.html")); await drawn("Boolean(window.__board)"); await browser.evaluate(`location.hash = ${JSON.stringify("#" + key)}`); await drawn(`document.body.classList.contains("view-ticket")`); };
  await openBoard(path.join(site, "index.html"));
  const visible = () => browser.evaluate(`[...document.querySelectorAll("a.ticket")].filter((a) => !a.hidden).map((a) => a.querySelector("h4").textContent.split(" · ")[0]).sort().join(",")`);
  // A missing element is not an error here: each check judges what happened afterwards, so it fails visibly instead.
  const click = (selector) => browser.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.click(); })()`);
  const key = (name) => browser.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))`);
  const typeInto = (selector, text) => browser.evaluate(`(() => { const box = document.querySelector(${JSON.stringify(selector)}); if (!box) return; box.value = ${JSON.stringify(text)}; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  // WCAG checks: a contrast ratio from any CSS colour (through a 1x1 canvas), and a real Tab press that moves focus.
  const contrast = (fg, bg) => browser.evaluate(`(() => { const cv = document.createElement("canvas"); cv.width = cv.height = 1; const cx = cv.getContext("2d", { willReadFrequently: true });
    const L = (c) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1); return [...cx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0); };
    const x = L(${fg}), y = L(${bg}); return Math.round(100 * (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)) / 100; })()`);
  const realShiftTab = async () => {
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, modifiers: 8 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 });
    await sleep(40);
  };
  const realTab = async () => {
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await sleep(40);
  };
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const size = await browser.evaluate(`({ width: innerWidth, height: Math.max(innerHeight, document.documentElement.scrollHeight) })`);
    await browser.screenshot(path.join(SHOTS, `${name}.png`), { x: 0, y: 0, ...size });
  };

  report("all three tickets show at first", (await visible()) === "work-alpha-1,work-alpha-2,work-beta-1", await visible());
  await shot("board-1280");

  // Sorting: the Ready column holds #1 (2 Nov, "Export claims to Excel") and #3 (9 Nov, "Excel import for employees").
  const ready = () => browser.evaluate(`[...[...document.querySelectorAll("[data-column]")].find((c) => c.querySelector("h3").textContent.startsWith("Ready")).querySelectorAll("a.ticket")].filter((a) => !a.hidden).map((a) => a.getAttribute("data-id")).join(",")`);
  const sortBy = (field) => browser.evaluate(`document.querySelector(${JSON.stringify(`[data-sort-option="${field}"]`)}).click()`);
  const sortNow = () => browser.evaluate(`document.querySelector("[data-sort-option][aria-selected=true]").getAttribute("data-value") + "|" + document.querySelector("[data-sort-open]").textContent`);
  report("cards start sorted by last update, newest first", (await ready()) === "3,1" && (await sortNow()) === "updated|Sort: updated", await ready());
  await click("[data-sort-dir]");
  report("the direction button flips the order", (await ready()) === "1,3" && /ascending/i.test(await browser.evaluate(`document.querySelector("[data-sort-dir]").getAttribute("aria-label")`)), await ready());
  await sortBy("title");
  report("sorting by title, ascending", (await ready()) === "3,1", await ready());
  await click("[data-sort-dir]");
  report("sorting by title, descending", (await ready()) === "1,3", await ready());
  await sortBy("number");
  report("sorting by ticket number, descending", (await ready()) === "3,1", await ready());
  await sortBy("created");
  await click("[data-sort-dir]");
  report("sorting by created date, ascending", (await ready()) === "1,3", await ready());
  await openBoard(path.join(site, "index.html"));
  report("the chosen sort survives a reload", (await ready()) === "1,3" && (await sortNow()) === "created|Sort: created", await ready());
  await sortBy("updated");
  await click("[data-sort-dir]");

  // The board header holds only the title: filters, sort and theme live in the command menu (gemini-config-20, option A).
  // The old filter row stays in the page as the filter engine the menu drives, but nothing of it is on screen.
  const fabBox = `(() => { const b = document.querySelector(".fab"); if (!b) return null; const r = b.getBoundingClientRect(); return { right: Math.round(innerWidth - r.right), bottom: Math.round(innerHeight - r.bottom), w: Math.round(r.width), h: Math.round(r.height), pos: getComputedStyle(b).position, name: b.innerText.replace(/\\s+/g, " ").trim() }; })()`;
  const headNow = () => browser.evaluate(`(() => { const shown = (el) => el.getClientRects().length > 0; return { controls: [...document.querySelectorAll("header.doc button, header.doc input, .filters button, .filters input")].filter(shown).length, title: document.querySelector("header.doc h1").textContent.trim() }; })()`);
  report("the board header shows only the title; no filter, sort or theme control is on screen", (await headNow()).controls === 0 && (await headNow()).title === "Aetheris Board" && (await browser.evaluate("document.title")) === "Aetheris Board", await headNow());
  const wideFab = await browser.evaluate(fabBox);
  report("a floating Commands button sits at the bottom right", Boolean(wideFab) && wideFab.pos === "fixed" && wideFab.right >= 8 && wideFab.right <= 32 && wideFab.bottom >= 8 && wideFab.bottom <= 32 && wideFab.h >= 44 && wideFab.name === "/" && wideFab.w === wideFab.h, wideFab);
  // The button is a circle holding only "/" (owner, 2026-11-12); its name still says what it opens and which keys do it.
  const slashRatio = await contrast(`getComputedStyle(document.querySelector(".fab")).color`, `getComputedStyle(document.querySelector(".fab")).backgroundColor`);
  const round = await browser.evaluate(`(() => { const b = document.querySelector(".fab"); const r = b.getBoundingClientRect(); return { circle: Math.abs(r.width - r.height) < 1 && parseFloat(getComputedStyle(b).borderTopLeftRadius) >= r.width / 2 - 1, name: b.getAttribute("aria-label") || "" }; })()`);
  report("the button is a circle, its / reads at 4.5:1 or more, and its name says Command menu and Ctrl /", round.circle && slashRatio >= 4.5 && round.name === "Command menu (Ctrl /)", { slashRatio, ...round });
  // WCAG 2.2 4.1.2: each theme button states whether it is chosen, from the first load.
  report("every theme button carries aria-pressed from the first load", (await browser.evaluate(`[...document.querySelectorAll("[data-theme-set]")].map((b) => b.getAttribute("aria-pressed")).join(",")`)) === "false,false,true");
  // WCAG 2.2 4.1.3: a changed title filter announces how many tickets are shown (here driven through the filter engine).
  await typeInto("[data-title-search]", "Excel");
  const announced = await browser.evaluate(`(() => { const s = document.querySelector("[data-board-status]"); return { role: s && s.getAttribute("role"), text: s && s.textContent.trim(), hiddenVisually: s ? s.getBoundingClientRect().width <= 1 : false }; })()`);
  report("a title filter announces the number of tickets shown through a status region", announced.role === "status" && announced.text === "2 tickets shown" && announced.hiddenVisually, announced);
  await typeInto("[data-title-search]", "");
  report("clearing the title filter announces the full count again", (await browser.evaluate(`((document.querySelector("[data-board-status]") || {}).textContent || "").trim()`)) === "3 tickets shown");
  // A filter that leaves no card at all must not push the board down the screen (owner's screenshot, 2026-11-12).
  await typeInto("[data-title-search]", "zzzz-nothing-matches");
  const emptyBoard = await browser.evaluate(`(() => { const h = document.querySelector("header.doc").getBoundingClientRect(); const b = document.querySelector(".board").getBoundingClientRect(); return { gapUnderHeader: Math.round(b.top - h.bottom), gapBelow: Math.round(innerHeight - b.bottom), shown: document.querySelectorAll("a.ticket:not([hidden])").length }; })()`);
  report("with no card shown, the board still starts right under the header and reaches the bottom", emptyBoard.shown === 0 && emptyBoard.gapUnderHeader >= 0 && emptyBoard.gapUnderHeader <= 24 && emptyBoard.gapBelow >= 0 && emptyBoard.gapBelow <= 24, emptyBoard);
  await typeInto("[data-title-search]", "");
  report("the Filters and Board headings take no room", await browser.evaluate(`[...document.querySelectorAll("section.bare > h2")].every((h) => h.getBoundingClientRect().width <= 1)`));

  // Project and sort are chosen in the command menu (checked further down); the browser's own select is never used.
  report("there is no native select on the page", (await browser.evaluate(`document.querySelectorAll("select").length`)) === 0);

  await click('[data-board-filter="work-alpha"]');
  report("project filter keeps only that project", (await visible()) === "work-alpha-1,work-alpha-2", await visible());
  report("column counters follow the filter", (await browser.evaluate(`[...document.querySelectorAll("[data-count]")].reduce((sum, b) => sum + Number(b.textContent), 0)`)) === 2);
  await click('[data-board-filter=""]');

  await browser.evaluate(`(() => { const box = document.querySelector("[data-title-search]"); box.value = "excel  EXPORT"; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  report("title search matches every word, any order, any case", (await visible()) === "work-alpha-1", await visible());
  await browser.evaluate(`(() => { const box = document.querySelector("[data-title-search]"); box.value = "excel"; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  report("title search with one word finds both", (await visible()) === "work-alpha-1,work-beta-1", await visible());
  await browser.evaluate(`(() => { const box = document.querySelector("[data-title-search]"); box.value = ""; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);

  // Date range on the created date: pick 4 Nov, then 6 Nov.
  await click("[data-range-open]");
  report("the range dialog opens", await browser.evaluate(`document.querySelector("dialog[data-range]").open`));
  for (let i = 0; i < 24 && !(await browser.evaluate(`Boolean(document.querySelector('[data-day="2026-11-04"]'))`)); i++) {
    const first = await browser.evaluate(`document.querySelector("[data-day]").getAttribute("data-day")`);
    await click(`[data-range-shift="${first > "2026-11-04" ? -1 : 1}"]`);
  }
  await click('[data-day="2026-11-04"]');
  await click('[data-day="2026-11-06"]');
  report("two clicks mark the ends and the days between", await browser.evaluate(`document.querySelector('[data-day="2026-11-04"]').classList.contains("edge") && document.querySelector('[data-day="2026-11-05"]').classList.contains("in-range") && document.querySelector('[data-day="2026-11-06"]').classList.contains("edge")`));
  const fit = await browser.evaluate(`(() => { const d = document.querySelector("dialog.range").getBoundingClientRect(); return [...document.querySelectorAll("dialog.range table, dialog.range .range-row, dialog.range .chips")].every((el) => { const r = el.getBoundingClientRect(); return r.left >= d.left - 1 && r.right <= d.right + 1; }); })()`);
  report("everything in the dialog fits inside it", fit);
  const rhythm = await browser.evaluate(`(() => { const d = document.querySelector("dialog.range"); const blocks = [...d.children].map((c) => c.getBoundingClientRect()); const between = blocks.slice(1).map((b, i) => Math.round(b.top - blocks[i].bottom)); const gapOf = (sel) => { const b = [...d.querySelectorAll(sel)].map((el) => el.getBoundingClientRect()); return b.slice(1).map((x, i) => Math.round(x.left - b[i].right)); }; return { between, presets: gapOf("[data-range-preset]"), arrows: gapOf("[data-range-shift]"), actions: gapOf("[data-range-cancel], [data-range-apply]") }; })()`);
  report("the dialog keeps one rhythm between its blocks and between its buttons", rhythm.between.every((gap) => gap === 20) && [...rhythm.presets, ...rhythm.arrows, ...rhythm.actions].every((gap) => gap === 12), rhythm);
  await shot("range-dialog-1280");
  report("nothing is filtered before Apply", (await visible()) === "work-alpha-1,work-alpha-2,work-beta-1", await visible());
  await click("[data-range-apply]");
  report("created range keeps the ticket created inside it", (await visible()) === "work-alpha-2", await visible());
  report("the button shows the chosen range", (await browser.evaluate(`document.querySelector("[data-range-open]").textContent`)) === "Created: 4 Nov 2026 – 6 Nov 2026");

  // The date the range applies to is chosen in the dialog and takes effect with Apply.
  await click("[data-range-open]");
  await click('[data-date-field="updated"]');
  report("choosing the updated date changes nothing before Apply", (await visible()) === "work-alpha-2", await visible());
  await click("[data-range-apply]");
  report("the same range on the updated date hides a ticket updated later", (await visible()) === "", await visible());
  report("the button names the date it filters on", /^Updated: 4 Nov 2026/.test(await browser.evaluate(`document.querySelector("[data-range-open]").textContent`)));
  await click("[data-range-open]");
  await click('[data-date-field="created"]');
  await click("[data-range-apply]");

  // Keyboard: from the focused end day, ArrowRight then Enter starts a new range one day later.
  await click("[data-range-open]");
  const focusedBefore = await browser.evaluate(`document.activeElement.getAttribute("data-day")`);
  await key("ArrowRight");
  const focusedAfter = await browser.evaluate(`document.activeElement.getAttribute("data-day")`);
  report("the dialog opens with the range start focused, and ArrowRight moves one day", focusedBefore === "2026-11-04" && focusedAfter === "2026-11-05", `${focusedBefore} -> ${focusedAfter}`);
  await key("PageDown");
  report("PageDown moves one month and keeps the day in view", (await browser.evaluate(`document.activeElement.getAttribute("data-day")`)) === "2026-12-05");
  await click("[data-range-cancel]");
  report("Cancel leaves the applied range alone", (await visible()) === "work-alpha-2", await visible());

  // Presets, then Clear.
  await click("[data-range-open]");
  await click('[data-range-preset="last7"]');
  report("a preset fills both ends", await browser.evaluate(`document.querySelectorAll("[data-range-grid] .edge").length >= 1`));
  await click("[data-range-clear]");
  await click("[data-range-apply]");
  report("Clear then Apply removes the range", (await visible()) === "work-alpha-1,work-alpha-2,work-beta-1" && /Any date/.test(await browser.evaluate(`document.querySelector("[data-range-open]").textContent`)), await visible());

  // Filters are remembered across a reload.
  await click('[data-board-filter="work-beta"]');
  await openBoard(path.join(site, "index.html"));
  report("the chosen project survives a reload", (await visible()) === "work-beta-1", await visible());
  await click('[data-board-filter=""]');

  // WCAG 2.2 1.4.10: at 320 CSS px (1280 at 400% zoom) the page does not scroll sideways; only the board does.
  await browser.viewport(320, 700);
  await openBoard(path.join(site, "index.html"));
  const narrow = await browser.evaluate(`({ page: document.documentElement.scrollWidth, screen: innerWidth })`);
  report("at 320 CSS px the page does not scroll sideways", narrow.page <= narrow.screen, narrow);
  await browser.viewport(1280, 900);
  await openBoard(path.join(site, "index.html"));
  // Phone width, with the longest labels the row can get: a project chosen and a date range applied.
  await browser.evaluate(`localStorage.setItem("board-filters", JSON.stringify({ project: "work-alpha", field: "created", from: "2026-11-01", to: "2026-11-30", title: "" }))`);
  await browser.viewport(390, 800);
  await openBoard(path.join(site, "index.html"));
  await sleep(150);
  const layout = await browser.evaluate(`(() => { const board = document.querySelector(".board"); const cols = [...board.querySelectorAll("[data-column]")].map((c) => c.getBoundingClientRect()); return { sameRow: cols.length === 7 && cols.every((c) => Math.abs(c.top - cols[0].top) < 2), scrolls: board.scrollWidth > board.clientWidth + 50, pageWide: document.documentElement.scrollWidth <= innerWidth + 1, width: Math.round(cols[0].width) }; })()`);
  report("on a phone the columns sit side by side and the board scrolls sideways, the page does not", layout.sameRow && layout.scrolls && layout.pageWide, layout);
  report("on a phone the board header also shows only the title", (await headNow()).controls === 0, await headNow());
  const phoneFab = await browser.evaluate(fabBox);
  report("on a phone the Commands button stays at the bottom right, inside the screen, without the key hint", Boolean(phoneFab) && phoneFab.right >= 8 && phoneFab.right <= 32 && phoneFab.bottom >= 8 && phoneFab.bottom <= 32 && phoneFab.h >= 44 && phoneFab.name === "/", phoneFab);
  const phoneFill = await browser.evaluate(`(() => { const board = document.querySelector(".board").getBoundingClientRect(); return { pageFits: document.documentElement.scrollHeight <= innerHeight + 1, gapBelow: Math.round(innerHeight - board.bottom) }; })()`);
  report("on a phone the page does not scroll either, and the board reaches the bottom", phoneFill.pageFits && phoneFill.gapBelow >= 0 && phoneFill.gapBelow <= 24, phoneFill);
  await shot("board-390");
  await key("Escape");

  // A crowded column shows ten cards and offers the rest in steps.
  await browser.viewport(1280, 900);
  await browser.evaluate(`localStorage.removeItem("board-filters")`);
  await openBoard(path.join(crowded, "index.html"));
  const shownCards = () => browser.evaluate(`[...document.querySelectorAll("a.ticket")].filter((a) => !a.hidden).length`);
  const text = (selector) => browser.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((b) => !b.hidden); return el ? el.textContent : ""; })()`);
  report("a column of 23 shows 10 and counts all 23", (await shownCards()) === 10 && (await browser.evaluate(`[...document.querySelectorAll("[data-count]")].map((b) => b.textContent).join(",")`)).includes("23"), await shownCards());
  report("the button says how many more and how many are left", (await text("[data-more]")) === "Show 10 more (13 left)" && (await text("[data-less]")) === "", await text("[data-more]"));
  await click("[data-more]:not([hidden])");
  report("Show more adds ten", (await shownCards()) === 20 && (await text("[data-more]")) === "Show 3 more (3 left)" && (await text("[data-less]")) === "Show less", `${await shownCards()} ${await text("[data-more]")}`);
  await click("[data-more]:not([hidden])");
  report("the last step shows the rest and drops the button", (await shownCards()) === 23 && (await text("[data-more]")) === "");
  await typeInto("[data-title-search]", "number 2");
  // "2" is in 02, 12 and 20 to 23; with the newest first, 02 and 12 sit beyond the first ten.
  report("a search reaches cards beyond the first ten", (await shownCards()) === 6 && (await text("[data-more]")) === "", await shownCards());
  await typeInto("[data-title-search]", "");
  await click("[data-less]:not([hidden])");
  report("Show less returns to ten", (await shownCards()) === 10 && (await text("[data-less]")) === "");
  await shot("crowded-1280");

  // The board page itself never scrolls: the board fills what is left of the screen and only its cards move.
  const fill = await browser.evaluate(`(() => { const board = document.querySelector(".board").getBoundingClientRect(); return { pageFits: document.documentElement.scrollHeight <= innerHeight + 1, gapBelow: Math.round(innerHeight - board.bottom), boardScrolls: document.querySelector(".board").scrollHeight > document.querySelector(".board").clientHeight + 100, footer: document.querySelectorAll("footer.doc").length }; })()`);
  report("the page does not scroll; the board reaches the bottom of the screen and scrolls inside", fill.pageFits && fill.gapBelow >= 0 && fill.gapBelow <= 24 && fill.boardScrolls && fill.footer === 0, fill);

  // Scrolling down a long column keeps every column heading, with its counter, in view.
  await click("[data-more]:not([hidden])");
  const sticky = await browser.evaluate(`(() => { const board = document.querySelector(".board"); board.scrollTop = 700; const top = board.getBoundingClientRect().top; const heads = [...board.querySelectorAll("h3")].map((h) => Math.round(h.getBoundingClientRect().top - top)); const firstCard = board.querySelector("a.ticket:not([hidden])").getBoundingClientRect().top - top; return { scrolled: board.scrollTop > 300, heads, cardGone: firstCard < 0, opaque: getComputedStyle(board.querySelector("h3")).backgroundColor !== "rgba(0, 0, 0, 0)", counter: board.querySelectorAll("h3 [data-count]").length }; })()`);
  report("column headings and their counters stay at the top of the board while the cards scroll under them", sticky.scrolled && sticky.cardGone && sticky.opaque && sticky.counter === 7 && sticky.heads.slice(0, 4).every((y) => y === 0), sticky);
  await browser.evaluate(`document.querySelector(".board").scrollTop = 0; document.querySelector("[data-sort-dir]").focus()`);
  const tucked = [];
  for (let i = 0; i < 30; i++) {
    await (i < 15 ? realTab() : realShiftTab());
    const m = await browser.evaluate(`(() => { const el = document.activeElement; if (!el.matches("a.ticket")) return null; const r = el.getBoundingClientRect(); const h = el.closest("[data-column]").querySelector("h3").getBoundingClientRect(); const b = document.querySelector(".board").getBoundingClientRect(); const shown = Math.min(r.bottom, b.bottom) - Math.max(r.top, h.bottom, b.top); return { key: el.getAttribute("data-key"), pct: Math.round(100 * shown / r.height) }; })()`);
    if (m && m.pct < 100) tucked.push(m);
  }
  report("a card reached with Tab is never partly hidden under its column heading", tucked.length === 0, tucked);
  // On a board that can scroll (gemini-config-20). Here the column shows 20 of 23, so Show more and Show less are both under it:
  // ArrowDown goes last card -> Show more -> Show less, stays on Show less without scrolling, and ArrowUp walks back.
  const arrowKey = async (key, vk) => {
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, windowsVirtualKeyCode: vk });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, windowsVirtualKeyCode: vk });
    await sleep(150);
  };
  const focusNow = () => browser.evaluate(`document.activeElement.getAttribute("data-key") || (document.activeElement.matches("[data-more]") ? "more" : document.activeElement.matches("[data-less]") ? "less" : document.activeElement.tagName)`);
  const lastShown = await browser.evaluate(`(() => { const cards = [...document.querySelectorAll("a.ticket:not([hidden])")]; const last = cards[cards.length - 1]; document.querySelector(".board").scrollTop = 0; last.focus(); return last.getAttribute("data-key"); })()`);
  const bothShown = await browser.evaluate(`Boolean(document.querySelector("[data-more]:not([hidden])")) && Boolean(document.querySelector("[data-less]:not([hidden])"))`);
  await arrowKey("ArrowDown", 40);
  report("ArrowDown on the last card shown goes to the Show more button under it", bothShown && (await focusNow()) === "more", { bothShown, focus: await focusNow() });
  await arrowKey("ArrowDown", 40);
  report("ArrowDown on Show more goes to Show less", (await focusNow()) === "less", await focusNow());
  const boardTop = await browser.evaluate(`document.querySelector(".board").scrollTop`);
  await arrowKey("ArrowDown", 40);
  const afterEnd = await browser.evaluate(`({ top: document.querySelector(".board").scrollTop, canScroll: document.querySelector(".board").scrollHeight > document.querySelector(".board").clientHeight + 40 })`);
  report("on a board that scrolls, ArrowDown on the last button stays there and does not scroll", afterEnd.canScroll && (await focusNow()) === "less" && afterEnd.top === boardTop, { boardTop, ...afterEnd, focus: await focusNow() });
  await arrowKey("ArrowUp", 38);
  await arrowKey("ArrowUp", 38);
  report("ArrowUp walks back from the buttons to the last card shown", (await focusNow()) === lastShown, await focusNow());
  // The floating Commands button never hides content (owner, 2026-11-12). At 960 px the Ready column runs under the button.
  await browser.viewport(960, 700);
  await sleep(200);
  const overlapsFab = `((el) => { const f = document.querySelector(".fab"); if (!f) return true; const r = f.getBoundingClientRect(), b = el.getBoundingClientRect(); return b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom; })`;
  const columnUnderFab = await browser.evaluate(`(() => { const f = document.querySelector(".fab"); if (!f) return false; const r = f.getBoundingClientRect(); const col = [...document.querySelectorAll("[data-column]")].find((c) => c.querySelector("a.ticket:not([hidden])")).getBoundingClientRect(); return col.right > r.left && col.left < r.right; })()`);
  const underFab = await browser.evaluate(`(() => { const board = document.querySelector(".board"); board.scrollTop = board.scrollHeight; return [...board.querySelectorAll("a.ticket:not([hidden]), [data-more]:not([hidden]), [data-less]:not([hidden])")].filter(${overlapsFab}).map((el) => el.getAttribute("data-key") || el.textContent.trim()); })()`);
  report("scrolled to the end, nothing on the board sits under the Commands button", columnUnderFab && underFab.length === 0, { columnUnderFab, underFab });
  await browser.evaluate(`(() => { const board = document.querySelector(".board"); board.scrollTop = 0; document.querySelector("a.ticket:not([hidden])").focus(); })()`);
  const coveredByFab = [];
  for (let i = 0; i < 24; i++) {
    await realTab();
    const hit = await browser.evaluate(`(() => { const el = document.activeElement; if (!el.closest || !el.closest(".board")) return null; return (${overlapsFab})(el) ? (el.getAttribute("data-key") || el.textContent.trim()) : null; })()`);
    if (hit) coveredByFab.push(hit);
  }
  report("a card or button reached with Tab is never under the Commands button", columnUnderFab && coveredByFab.length === 0, { columnUnderFab, coveredByFab });
  await browser.viewport(1280, 900);
  await sleep(200);
  await shot("crowded-scrolled-1280");
  await browser.evaluate(`document.querySelector(".board").scrollTop = 0`);
  await click("[data-less]:not([hidden])");

  await browser.colorScheme("dark");
  await openTicket(site, "work-alpha-2");
  report("ticket page shows created and updated dates", /Created\s*5 Nov 2026/.test(await browser.evaluate(`document.querySelector("header.doc").textContent`)) && /Updated\s*20 Nov 2026/.test(await browser.evaluate(`document.querySelector("header.doc").textContent`)));
  report("a ticket page shows no theme switch; the theme is set from the command menu", await browser.evaluate(`[...document.querySelectorAll("[data-theme-set]")].every((b) => b.getClientRects().length === 0)`));
  await click('[data-theme-set="light"]');
  report("the hidden theme buttons still set the theme for the menu", (await browser.evaluate(`document.documentElement.getAttribute("data-theme")`)) === "light");
  // On a page that scrolls, the end of the ticket stays clear of the floating button (owner, 2026-11-12).
  await browser.viewport(1280, 500);
  await sleep(200);
  const ticketEnd = await browser.evaluate(`(() => { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }); const f = document.querySelector(".fab"); const last = [...document.querySelectorAll("#ticket section")].pop(); if (!f || !last) return null; return { lastBottom: Math.round(last.getBoundingClientRect().bottom), fabTop: Math.round(f.getBoundingClientRect().top), scrolls: document.documentElement.scrollHeight > innerHeight }; })()`);
  report("scrolled to the end of a ticket, its last section ends above the Commands button", Boolean(ticketEnd) && ticketEnd.scrolls && ticketEnd.lastBottom <= ticketEnd.fabTop, ticketEnd);
  // Instant, not the page's smooth scrolling: a smooth scroll here left the next call unanswered in about one run in five.
  await browser.evaluate(`window.scrollTo({ top: 0, behavior: "instant" }); true`);
  await browser.viewport(1280, 900);
  await sleep(200);
  const ticketHead = await browser.evaluate(`(() => { const s = getComputedStyle(document.querySelector("header.doc")); return { border: s.borderTopWidth, display: s.display, padding: s.paddingTop }; })()`);
  report("a ticket page keeps its header card", ticketHead.border !== "0px" && ticketHead.display === "grid" && ticketHead.padding !== "0px", ticketHead);
  await openBoard(path.join(site, "index.html"));
  await browser.evaluate(`document.querySelector('a.ticket[data-key="work-beta-1"]').click()`);
  await drawn(`document.body.classList.contains("view-ticket")`);
  await sleep(100);
  report("opening a ticket moves focus to its title", await browser.evaluate(`document.activeElement === document.querySelector("header.doc h1")`), await browser.evaluate(`document.activeElement.tagName`));
  report("the ticket's own words are marked as Indonesian, the page stays English", await browser.evaluate(`document.documentElement.lang === "en" && Boolean(document.querySelector("header.doc h1 [lang=id]")) && Boolean(document.querySelector("#summary [lang=id]")) && !document.querySelector("#summary footer [lang=id]")`));
  report("a ticket page has no back link above its header", await browser.evaluate(`!document.querySelector(".appbar") && ![...document.querySelectorAll("a")].some((a) => a.getClientRects().length && /Back to the board/.test(a.textContent))`));
  await browser.evaluate(`location.hash = "#board"`);
  await drawn(`document.body.classList.contains("view-board")`);
  await sleep(100);
  report("going back to the board puts focus on the card of the ticket just read", await browser.evaluate(`document.activeElement.getAttribute("data-key")`) === "work-beta-1", await browser.evaluate(`document.activeElement.getAttribute("data-key") || document.activeElement.tagName`));
  // An address typed by hand can hold anything; it must not break the way back to the board.
  const errorsBefore = browser.pageErrors.length;
  await browser.evaluate(`location.hash = "#a\\"b"`);
  await drawn(`document.body.classList.contains("view-ticket")`);
  await browser.evaluate(`location.hash = "#board"`);
  report("a hand-typed address with a quote does not break going back to the board", (await drawn(`document.body.classList.contains("view-board")`)) && browser.pageErrors.length === errorsBefore, browser.pageErrors.slice(errorsBefore));
  await shot("ticket-1280");

  // The command menu (gemini-config-19, extended by option A in gemini-config-20). Ctrl+/ opens it: Chrome keeps Ctrl+K for its
  // address bar even when the page has focus. No shortcut is a single printable key (WCAG 2.2 2.1.4). Keys are real key presses.
  const press = async (key, code, vk, modifiers = 0, text) => {
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
    await sleep(80);
  };
  const ctrlSlash = () => press("/", "Slash", 191, 2);
  const escape = () => press("Escape", "Escape", 27);
  const enter = () => press("Enter", "Enter", 13, 0, "\r");
  const down = () => press("ArrowDown", "ArrowDown", 40);
  const menuOpen = () => browser.evaluate(`Boolean(document.querySelector("dialog[data-palette]") && document.querySelector("dialog[data-palette]").open)`);
  const menuLabels = () => browser.evaluate(`[...document.querySelectorAll("[data-palette-list] [role=option]")].map((o) => (o.querySelector("[data-label]") || o).textContent.trim())`);
  const menuHeading = () => browser.evaluate(`(() => { const h = document.querySelector("[data-palette-heading]"); return h && !h.hidden ? h.textContent.trim() : ""; })()`);
  const marks = () => browser.evaluate(`[...document.querySelectorAll("[data-palette-list] [role=option]")].map((o) => (o.querySelector("[data-label]") || o).textContent.trim() + ":" + [o.querySelector("[data-current]") ? "current" : "", o.querySelector("[data-default]") ? "default" : ""].filter(Boolean).join(",")).join("|")`);
  const fabName = () => browser.evaluate(`(() => { const b = document.querySelector(".fab"); return b ? b.innerText.replace(/\\s+/g, " ").trim() : ""; })()`);
  const SHOW_ALL = ["Project: All projects", "Folders: all shown", "Date: Any date", "Sort: Updated", "Order: descending", "Where were we", "Daily update", "Theme: System"];
  await browser.viewport(1280, 900);
  await browser.evaluate(`localStorage.removeItem("board-filters")`);
  await openBoard(path.join(site, "index.html"));
  await click('[data-theme-set="system"]');
  await browser.evaluate(`document.activeElement && document.activeElement.blur(); true`);
  await ctrlSlash();
  report("Ctrl+/ opens the command menu with its input focused", (await menuOpen()) && (await browser.evaluate(`document.activeElement === document.querySelector("[data-palette-input]")`)));
  await escape();
  report("Escape closes the command menu", !(await menuOpen()));
  await browser.evaluate(`document.querySelector("a.ticket:not([hidden])").focus()`);
  const cardBefore = await browser.evaluate(`document.activeElement.getAttribute("data-key")`);
  await ctrlSlash();
  report("Ctrl+/ also opens it while a card has the focus", await menuOpen());
  await escape();
  report("closing the menu puts focus back where it was", (await browser.evaluate(`document.activeElement.getAttribute("data-key")`)) === cardBefore);
  await browser.evaluate(`document.activeElement.blur(); true`);
  await press("/", "Slash", 191, 0, "/");
  report("a plain / opens nothing", !(await menuOpen()));
  report("Ctrl+P is left to the browser", await browser.evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, bubbles: true, cancelable: true }))`));

  // What is active is shown inside the menu (owner, 2026-11-12): each setting with its current value.
  await ctrlSlash();
  report("an empty menu lists every board setting with its current value", JSON.stringify(await menuLabels()) === JSON.stringify(SHOW_ALL), await menuLabels());
  const chosen = await browser.evaluate(`(() => { const o = document.querySelector("[data-palette-list] [aria-selected=true]"); if (!o) return null; const s = getComputedStyle(o); return { fg: s.color, bg: s.backgroundColor }; })()`);
  const chosenRatio = chosen ? await contrast(JSON.stringify(chosen.fg), JSON.stringify(chosen.bg)) : 0;
  report("the chosen option reads at 4.5:1 or more", chosenRatio >= 4.5, chosenRatio);
  // WCAG 2.2 1.4.11: the border that marks the menu input as an input is at least 3:1 against the menu around it.
  for (const scheme of ["light", "dark"]) {
    await browser.colorScheme(scheme);
    await sleep(100);
    const border = await contrast(`getComputedStyle(document.querySelector("[data-palette-input]")).borderTopColor`, `getComputedStyle(document.querySelector("dialog[data-palette]")).backgroundColor`);
    report(`the menu input border is at least 3:1 in the ${scheme} theme`, border >= 3, border);
  }
  await browser.colorScheme("light");

  // Project: a list inside the menu, the current one marked; Escape steps back before it closes.
  await enter();
  report("Enter on the project setting opens the project list inside the menu, current one marked", (await menuHeading()) === "Project" && JSON.stringify(await menuLabels()) === JSON.stringify(["All projects", "work / alpha", "work / beta"]) && (await browser.evaluate(`document.querySelector("[data-palette-list] [role=option] [data-current]") !== null`)), { heading: await menuHeading(), labels: await menuLabels() });
  await escape();
  report("Escape in a list goes back to the settings and keeps the menu open", (await menuOpen()) && (await menuHeading()) === "" && JSON.stringify(await menuLabels()) === JSON.stringify(SHOW_ALL), await menuLabels());
  await enter();
  await down();
  await down();
  await enter();
  report("choosing a project filters the board and closes the menu", !(await menuOpen()) && (await visible()) === "work-beta-1", await visible());
  report("the round button shows only / even with a filter active", (await fabName()) === "/", await fabName());
  await ctrlSlash();
  report("the menu shows the chosen project", ((await menuLabels())[0] || "") === "Project: work / beta", await menuLabels());

  // Title: whatever is typed can become a title filter, offered after the settings that match it.
  await typeInto("[data-palette-input]", "Excel");
  report("typing offers the text as a title filter", ((await menuLabels())[0] || "") === 'Show titles containing "Excel"', await menuLabels());
  await enter();
  report("Enter applies the title filter", !(await menuOpen()) && (await visible()) === "work-beta-1" , { visible: await visible() });
  await ctrlSlash();
  report("an active title filter is listed with a way to clear it", (await menuLabels()).includes('Clear the title filter "Excel"'), await menuLabels());
  await typeInto("[data-palette-input]", "clear the title");
  await enter();
  report("clearing the title filter keeps the project filter", (await visible()) === "work-beta-1" && !(await browser.evaluate(`window.__boardFilters.read().title`)), await visible());
  await browser.evaluate(`window.__boardFilters?.setProject("")`);


  // Sort and order.
  await ctrlSlash();
  await typeInto("[data-palette-input]", "sort");
  report("typing sort finds the sort setting", ((await menuLabels())[0] || "") === "Sort: Updated", await menuLabels());
  await enter();
  report("the sort list holds the four fields", (await menuHeading()) === "Sort by" && JSON.stringify(await menuLabels()) === JSON.stringify(["Updated", "Created", "Title", "Ticket number"]), await menuLabels());
  report("in the sort list Updated is marked both current and default", (await marks()) === "Updated:current,default|Created:|Title:|Ticket number:", await marks());
  await down();
  await down();
  await enter();
  report("choosing Title sorts the board by title, still descending", (await ready()) === "1,3", await ready());
  await ctrlSlash();
  await typeInto("[data-palette-input]", "sort");
  await enter();
  report("after choosing Title, the sort list marks Title current and Updated still default", (await marks()) === "Updated:default|Created:|Title:current|Ticket number:", await marks());
  await escape();
  await escape();
  await ctrlSlash();
  await typeInto("[data-palette-input]", "order");
  await enter();
  report("the order setting opens its own list, Descending current and default", (await menuHeading()) === "Order" && (await marks()) === "Descending:current,default|Ascending:", await marks());
  await down();
  await enter();
  report("choosing Ascending flips the order", (await ready()) === "3,1", await ready());
  await browser.evaluate(`window.__boardFilters?.setSort("updated"); window.__boardFilters?.setDir("desc"); true`);

  // Date: the range dialog opens from the menu, and closing it hands the focus to the Commands button.
  await ctrlSlash();
  await typeInto("[data-palette-input]", "date");
  await enter();
  report("the date setting opens the date range dialog in place of the menu", !(await menuOpen()) && (await browser.evaluate(`document.querySelector("dialog[data-range]").open`)));
  await click("[data-range-cancel]");
  await sleep(150);
  report("Cancel on the date dialog goes back to the command menu, focus in its input", (await menuOpen()) && !(await browser.evaluate(`document.querySelector("dialog[data-range]").open`)) && (await browser.evaluate(`document.activeElement === document.querySelector("[data-palette-input]")`)) && JSON.stringify(await menuLabels()) === JSON.stringify(SHOW_ALL), await menuLabels());
  await typeInto("[data-palette-input]", "date");
  await enter();
  await escape();
  await sleep(150);
  report("Escape on the date dialog also goes back to the command menu", (await menuOpen()) && !(await browser.evaluate(`document.querySelector("dialog[data-range]").open`)));
  await escape();
  report("and the next Escape closes the menu", !(await menuOpen()));
  await ctrlSlash();
  await typeInto("[data-palette-input]", "date");
  await enter();
  await click('[data-range-preset="last30"]');
  await click("[data-range-apply]");
  await sleep(150);
  report("Apply on the date dialog applies the range and closes everything", !(await menuOpen()) && !(await browser.evaluate(`document.querySelector("dialog[data-range]").open`)) && (await browser.evaluate(`window.__boardFilters ? window.__boardFilters.read().from : ""`)) !== "");
  await browser.evaluate(`window.__boardFilters?.clearDates(); true`);

  // Theme.
  await ctrlSlash();
  await typeInto("[data-palette-input]", "theme");
  report("typing theme finds the theme setting", ((await menuLabels())[0] || "") === "Theme: System", await menuLabels());
  await enter();
  report("the theme list holds three themes, System current and default", (await menuHeading()) === "Theme" && (await marks()) === "Light:|Dark:|System:current,default", await marks());
  await down();
  await enter();
  report("choosing Dark sets the dark theme and closes the menu", (await browser.evaluate(`document.documentElement.getAttribute("data-theme")`)) === "dark" && !(await menuOpen()));
  await click('[data-theme-set="system"]');

  // Tickets by key or title.
  await ctrlSlash();
  await typeInto("[data-palette-input]", "beta-1");
  const ticketLabels = await menuLabels();
  report("typing a ticket key lists the ticket, with its title marked Indonesian", ticketLabels.includes("work-beta-1 · Excel import for employees") && (await browser.evaluate(`Boolean(document.querySelector("[data-palette-list] [role=option] [lang=id]"))`)), ticketLabels);
  for (let i = 0; i < ticketLabels.indexOf("work-beta-1 · Excel import for employees"); i++) await down();
  await enter();
  await drawn(`document.body.classList.contains("view-ticket")`);
  report("Enter on a ticket opens it", (await browser.evaluate(`location.hash`)) === "#work-beta-1");

  await ctrlSlash();
  report("on a ticket page the menu offers the way back, the two summaries and the theme", JSON.stringify(await menuLabels()) === JSON.stringify(["Back to the board", "Where were we", "Daily update", "Theme: System"]), await menuLabels());
  await escape();
  report("the first Escape only closes the menu", !(await menuOpen()) && (await browser.evaluate(`location.hash`)) === "#work-beta-1");
  await escape();
  await drawn(`document.body.classList.contains("view-board")`);
  report("Escape on a ticket page with nothing open goes back to the board", await browser.evaluate(`document.body.classList.contains("view-board")`));

  report("the Commands button announces Ctrl+/", (await browser.evaluate(`(document.querySelector(".fab") || {}).getAttribute?.("aria-keyshortcuts")`)) === "Control+/");
  await click(".fab");
  report("the Commands button opens the menu", await menuOpen());
  await escape();
  await browser.evaluate(`window.__boardFilters && window.__boardFilters.openDates(); true`);
  await ctrlSlash();
  report("Ctrl+/ does nothing while the date dialog is open", !(await menuOpen()) && (await browser.evaluate(`document.querySelector("dialog[data-range]").open`)));
  await click("[data-range-cancel]");

  // Indonesian words find the English settings (gemini-config-20); on the board the typed text is also offered as a title filter.
  await ctrlSlash();
  await typeInto("[data-palette-input]", "tema");
  report("typing tema finds the theme setting first", ((await menuLabels())[0] || "") === "Theme: System", await menuLabels());
  await typeInto("[data-palette-input]", "urutkan");
  report("typing urutkan finds sort and order", JSON.stringify((await menuLabels()).slice(0, 2)) === JSON.stringify(["Sort: Updated", "Order: descending"]), await menuLabels());
  await typeInto("[data-palette-input]", "proyek");
  report("typing proyek finds the project setting", ((await menuLabels())[0] || "") === "Project: All projects", await menuLabels());
  await typeInto("[data-palette-input]", "tanggal");
  report("typing tanggal finds the date setting", ((await menuLabels())[0] || "") === "Date: Any date", await menuLabels());
  await escape();
  await openTicket(site, "work-alpha-2");
  await ctrlSlash();
  await typeInto("[data-palette-input]", "kembali");
  report("on a ticket, typing kembali finds the way back", JSON.stringify(await menuLabels()) === JSON.stringify(["Back to the board"]), await menuLabels());
  await escape();

  // Arrow keys move between cards (gemini-config-20). The board has Ready: work-alpha-1 and work-beta-1, In progress: work-alpha-2.
  const arrow = (name, vk) => press(name, name, vk);
  const focusedKey = () => browser.evaluate(`document.activeElement.getAttribute("data-key") || document.activeElement.tagName`);
  await openBoard(path.join(site, "index.html"));
  const readyOrder = await browser.evaluate(`[...[...document.querySelectorAll("[data-column]")].find((c) => c.querySelector("h3").textContent.startsWith("Ready")).querySelectorAll("a.ticket:not([hidden])")].map((a) => a.getAttribute("data-key"))`);
  await browser.evaluate(`document.activeElement && document.activeElement.blur(); true`);
  await realTab();
  report("with the filter row gone, the first Tab lands on the first card", (await focusedKey()) === readyOrder[0], await focusedKey());
  await arrow("ArrowDown", 40);
  report("ArrowDown moves to the next card in the column", (await focusedKey()) === readyOrder[1], await focusedKey());
  const scrollBefore = await browser.evaluate(`document.querySelector(".board").scrollTop`);
  await arrow("ArrowDown", 40);
  report("ArrowDown on the last card stays there and the board does not scroll", (await focusedKey()) === readyOrder[1] && (await browser.evaluate(`document.querySelector(".board").scrollTop`)) === scrollBefore, await focusedKey());
  await arrow("ArrowRight", 39);
  report("ArrowRight moves to the next column that has cards, at the same row or its last card", (await focusedKey()) === "work-alpha-2", await focusedKey());
  await arrow("ArrowRight", 39);
  report("ArrowRight past the last column with cards stays put", (await focusedKey()) === "work-alpha-2", await focusedKey());
  await arrow("ArrowLeft", 37);
  report("ArrowLeft goes back to the column before, skipping empty ones", (await focusedKey()) === readyOrder[0], await focusedKey());
  await arrow("ArrowUp", 38);
  report("ArrowUp on the first card stays there", (await focusedKey()) === readyOrder[0], await focusedKey());
  await typeInto("[data-title-search]", "import");
  await browser.evaluate(`document.querySelector("a.ticket:not([hidden])").focus()`);
  report("with a title filter, the first card shown is the only match", (await focusedKey()) === "work-beta-1", await focusedKey());
  await arrow("ArrowDown", 40);
  report("a filtered-out card is skipped: ArrowDown stays on the only card shown", (await focusedKey()) === "work-beta-1", await focusedKey());
  await arrow("ArrowUp", 38);
  report("and the cards hidden by the filter are not reached", (await focusedKey()) === "work-beta-1", await focusedKey());
  await typeInto("[data-title-search]", "");

  // An open page follows the data by itself: no server, no manual reload.
  // A flag set on the page disappears when the page reloads, which is how a reload is told apart from no reload.
  const mark = () => browser.evaluate(`window.__stillTheSamePage = true`);
  const samePage = () => browser.evaluate(`window.__stillTheSamePage === true`).catch(() => false);
  const until = async (probe, seconds) => { for (let i = 0; i < seconds * 4; i++) { if (await probe().catch(() => false)) return true; await sleep(250); } return false; };
  const column = (name) => browser.evaluate(`[...[...document.querySelectorAll("[data-column]")].find((c) => c.querySelector("h3").textContent.startsWith(${JSON.stringify(name)})).querySelectorAll("a.ticket")].map((a) => a.getAttribute("data-id")).sort().join(",")`);

  await browser.colorScheme("light");
  await openBoard(path.join(site, "index.html"));
  await click('[data-board-filter="work-alpha"]');
  await mark();
  tool(["set", "work-alpha-1", "--status", "doing"], "2026-11-22T09:00:00+07:00");
  const moved = await until(async () => !(await samePage()) && (await column("In progress")) === "1,2", 12);
  report("an open board shows a change by itself within a few seconds", moved, `same page: ${await samePage()}, in progress: ${await column("In progress").catch(() => "?")}`);
  report("the chosen project filter is still in place after it reloaded itself", (await visible()) === "work-alpha-1,work-alpha-2", await visible());

  await click("[data-range-open]");
  await mark();
  tool(["note", "work-alpha-1", "--text", "A note written while the date dialog was open on the board."], "2026-11-22T10:00:00+07:00");
  await sleep(7000);
  report("it does not reload under an open dialog", (await samePage()) && (await browser.evaluate(`document.querySelector("dialog[data-range]").open`)));
  await click("[data-range-cancel]");
  // Cancel goes back to the command menu (owner, 2026-11-12), which is a dialog too: the page still waits.
  await sleep(4000);
  report("it keeps waiting while the command menu that Cancel returned to is open", (await samePage()) && (await menuOpen()));
  await escape();
  report("it catches up once the dialogs are closed", await until(async () => !(await samePage()), 12));
  await drawn("Boolean(document.querySelector('.board'))");
  await click('[data-board-filter=""]');

  await openTicket(site, "work-alpha-2");
  await mark();
  tool(["note", "work-alpha-1", "--text", "A change to another ticket must not reload this page."], "2026-11-22T11:00:00+07:00");
  await sleep(7000);
  report("a ticket page ignores changes to other tickets", await samePage());
  tool(["note", "work-alpha-2", "--text", "This note should appear on the open ticket page by itself."], "2026-11-22T12:00:00+07:00");
  report("an open ticket page shows its own change by itself", await until(async () => (await browser.evaluate(`document.body.textContent.includes("should appear on the open ticket page by itself")`)), 12));

  // A long board keeps its place when it reloads itself.
  board = CROWDED_DB;
  await openBoard(path.join(crowded, "index.html"));
  await browser.evaluate(`document.querySelector(".board").scrollTop = 320`);
  await mark();
  tool(["note", "work-gamma-5", "--text", "A change on the crowded board, to see the scroll position survive."], "2026-11-22T13:00:00+07:00");
  const reloaded = await until(async () => !(await samePage()), 12);
  await drawn("Boolean(document.querySelector('.board'))");
  await sleep(300);
  const top = await browser.evaluate(`document.querySelector(".board").scrollTop`);
  report("after reloading itself the board is scrolled where it was", reloaded && Math.abs(top - 320) <= 4, `reloaded: ${reloaded}, scrollTop: ${top}`);
  board = DB;

  // Aether Board, claude sessions (projects-personal-7): a ticket's command menu offers "Resume: <first prompt>" for each
  // of its sessions and "New claude for this ticket"; a ticket with a session running is marked active. Only when
  // Aether Board serves the board at /board/; opened from disk nothing changes.
  const S1 = "11111111-2222-4333-8444-555555555555";
  const S2 = "66666666-7777-4888-9999-000000000000";
  tool(["session", "work-alpha-2", "--id", S1], "2026-11-22T14:00:00+07:00");
  tool(["session", "work-alpha-2", "--id", S2], "2026-11-22T15:00:00+07:00");
  // Linked documents (aether-board-8): from disk they are file:/// links; served by Aether Board they open at /files/<key>/<n>.
  tool(["link", "work-alpha-2", "--label", "Acuan di web", "--target", "https://example.com/acuan"], "2026-11-22T15:10:00+07:00");
  tool(["link", "work-alpha-2", "--label", "Laporan swipe", "--target", "C:/Dokumen Uji/laporan swipe.html"], "2026-11-22T15:20:00+07:00");
  const docLinks = () => browser.evaluate(`[...document.querySelectorAll('#links li a')].map((a) => a.getAttribute("href"))`);
  await openTicket(site, "work-alpha-2");
  report("opened from disk, a linked document stays a file link", JSON.stringify(await docLinks()) === JSON.stringify(["https://example.com/acuan", "file:///C:/Dokumen%20Uji/laporan%20swipe.html"]), JSON.stringify(await docLinks()));
  report("a ticket page carries no Open in terminal link under its title", await browser.evaluate(`!document.querySelector('[data-slot="meta"] a[href^="/?ticket="]')`));
  report("a ticket page shows its claude sessions in its info row", await browser.evaluate(`/Claude\\s*2 sessions/.test(document.querySelector('[data-slot="meta"]').textContent)`));
  const terminalMarks = () => browser.evaluate(`[...document.querySelectorAll("[data-terminal-mark]")].map((m) => {
    const card = m.closest("a.ticket"); return card ? card.dataset.key : "ticket-page"; }).sort().join(",")`);
  await openBoard(path.join(site, "index.html"));
  report("a card shows how many claude sessions its ticket has", await browser.evaluate(`/2 claude sessions/.test(document.querySelector('a.ticket[data-key="work-alpha-2"]').textContent)`));
  await sleep(4500);
  report("opened from disk, the board marks no ticket as running", (await terminalMarks()) === "", await terminalMarks());
  // Stands in for Aether Board: the board's files at /board/, and /api/sessions answering from `running`.
  let running = true;
  let waitingNow = false; // a claude of the ticket asks the owner for permission (aether-board-17)
  const served = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://x");
    if (url.pathname === "/api/sessions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (url.searchParams.get("ticket") === "work-alpha-2") {
        res.end(JSON.stringify({ ticket: "work-alpha-2", sessions: [
          { id: S1, found: true, label: "rapikan menu slash di board", active: false },
          { id: S2, found: true, label: "riset tarif freelance", active: running, state: waitingNow ? "waiting" : "working" } ] }));
      } else if (url.searchParams.get("ticket")) {
        res.end(JSON.stringify({ ticket: url.searchParams.get("ticket"), sessions: [] }));
      } else {
        res.end(JSON.stringify({ tickets: { "work-alpha-2": { count: 2, active: running, waiting: waitingNow } } }));
      }
      return;
    }
    const name = decodeURIComponent(url.pathname).replace(/^\/board\//, "") || "index.html";
    const file = path.join(site, path.basename(name));
    if (!url.pathname.startsWith("/board/") || !fs.existsSync(file)) { res.writeHead(404); res.end("not the board"); return; }
    res.writeHead(200, { "Content-Type": file.endsWith(".js") ? "text/javascript" : "text/html" });
    res.end(fs.readFileSync(file));
  });
  await new Promise((resolve) => served.listen(0, "127.0.0.1", resolve));
  const servedTicket = `http://127.0.0.1:${served.address().port}/board/#work-alpha-2`;
  try {
    await browser.send("Page.navigate", { url: servedTicket });
    await drawn(`Boolean(window.__board) && Boolean(document.querySelector('[data-slot="meta"] li'))`);
    const pageMarked = await until(async () => (await terminalMarks()) === "ticket-page", 8);
    report("served at /board/, a linked document opens through /files/<key>/<n>; a web link is left alone",
      JSON.stringify(await docLinks()) === JSON.stringify(["https://example.com/acuan", "/files/work-alpha-2/2"]), JSON.stringify(await docLinks()));
    report("served at /board/, a ticket with a claude running says so in its info row", pageMarked
      && await browser.evaluate(`(() => { const m = document.querySelector('[data-slot="meta"] [data-terminal-mark]'); return Boolean(m) && /claude active/i.test(m.textContent); })()`), await terminalMarks());
    await ctrlSlash();
    const labels = await until(async () => (await menuLabels()).some((l) => /rapikan/.test(l)), 4) ? await menuLabels() : await menuLabels();
    report("served at /board/, a ticket's menu offers each of its sessions, a new claude, and closing idle tabs", JSON.stringify(labels.slice(0, 5)) === JSON.stringify(
      ["Back to the board", "Resume: riset tarif freelance · active", "Resume: rapikan menu slash di board", "New claude for this ticket", "Close idle terminal tabs"]), labels);
    await browser.evaluate(`(() => { const input = document.querySelector("[data-palette-input]"); input.value = "tutup tab"; input.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await sleep(150);
    await enter();
    report("choosing to close idle tabs goes to the terminal page, which asks first", await until(async () => (await browser.evaluate("location.pathname + location.search")) === "/?ticket=work-alpha-2&close=idle", 6), await browser.evaluate("location.href"));
    await browser.send("Page.navigate", { url: servedTicket });
    await drawn(`Boolean(window.__board) && Boolean(document.querySelector('[data-slot="meta"] li'))`);
    await until(async () => (await terminalMarks()) === "ticket-page", 8);
    await ctrlSlash();
    await until(async () => (await menuLabels()).some((l) => /rapikan/.test(l)), 4);
    // Aether Board's reply page (aether-board-10): reached from a ticket's menu.
    report("a ticket's menu offers accepting, sending back or answering", (await menuLabels()).includes("Accept, send back or answer") && !(await menuLabels()).includes("New idea"), await menuLabels());
    await browser.evaluate(`(() => { const input = document.querySelector("[data-palette-input]"); input.value = "terima"; input.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await sleep(150);
    await enter();
    report("choosing it goes to the reply page for that ticket", await until(async () => (await browser.evaluate("location.pathname + location.search")) === "/reply?ticket=work-alpha-2", 6), await browser.evaluate("location.href"));
    await browser.send("Page.navigate", { url: servedTicket });
    await drawn(`Boolean(window.__board) && Boolean(document.querySelector('[data-slot="meta"] li'))`);
    await until(async () => (await terminalMarks()) === "ticket-page", 8);
    await ctrlSlash();
    await until(async () => (await menuLabels()).some((l) => /rapikan/.test(l)), 4);
    await browser.evaluate(`(() => { const input = document.querySelector("[data-palette-input]"); input.value = "rapikan"; input.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await sleep(150);
    await enter();
    const went = await until(async () => (await browser.evaluate("location.pathname + location.search")) === `/?ticket=work-alpha-2&session=${S1}`, 6);
    report("choosing a session goes to the terminal page to resume it", went, await browser.evaluate("location.href"));

    await browser.send("Page.navigate", { url: servedTicket.replace("#work-alpha-2", "#board") });
    await drawn("Boolean(document.querySelector('.board'))");
    const cardMarked = await until(async () => (await terminalMarks()) === "work-alpha-2", 8);
    // The idea page (aether-board-13): reached from the board's menu, not from a ticket's.
    await ctrlSlash();
    report("served at /board/, the board's menu offers a new idea", (await menuLabels()).includes("New idea") && !(await menuLabels()).includes("Accept, send back or answer"), await menuLabels());
    await escape();
    report("served at /board/, only the card with a claude running is marked active", cardMarked, await terminalMarks());
    report("the card mark reads as a pill", await browser.evaluate(`(() => { const m = document.querySelector('a.ticket[data-key="work-alpha-2"] [data-terminal-mark]');
      return Boolean(m) && m.classList.contains("pill") && /active/i.test(m.textContent); })()`));

    const cardMark = () => browser.evaluate(`(() => { const m = document.querySelector('a.ticket[data-key="work-alpha-2"] [data-terminal-mark]'); return m ? m.className + "|" + m.textContent : ""; })()`);
    waitingNow = true;
    report("a claude waiting for the owner turns the card's mark yellow and says so", await until(async () => (await cardMark()) === "pill warn|claude waiting for you", 10), await cardMark());
    report("there is still one mark on the card, not two", (await browser.evaluate(`document.querySelectorAll('a.ticket[data-key="work-alpha-2"] [data-terminal-mark]').length`)) === 1);
    waitingNow = false;
    report("once answered, the mark goes back to active", await until(async () => (await cardMark()) === "pill ok|active", 10), await cardMark());

    running = false;
    const cleared = await until(async () => (await terminalMarks()) === "", 10);
    report("when the session stops, the mark goes away by itself", cleared, await terminalMarks());
  } finally {
    served.close();
  }
  report("no script errors on any page", browser.pageErrors.length === 0, browser.pageErrors.slice(0, 3));
} finally {
  browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failure(s)` : "\nall checks passed");
process.exit(failed ? 1 : 0);
