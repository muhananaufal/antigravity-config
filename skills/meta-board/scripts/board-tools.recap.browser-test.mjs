#!/usr/bin/env node
// Browser test for the two read-only menu entries of personal-aether-board-15: "Where were we" and "Daily update".
// The board is built from a throwaway database, never the real one, and opened from disk on a phone-sized screen.
//
//   node board-tools.recap.browser-test.mjs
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
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "board-recap-test-"));
const env = { ...process.env, AETHERIS_BOARD: path.join(TMP, "board.db") };
delete env.CLAUDE_CODE_SESSION_ID;
function tool(args, at) {
  const out = spawnSync(process.execPath, ["--no-warnings", TOOL, ...args], { encoding: "utf8", env: at ? { ...env, BOARD_NOW: at } : env });
  if (out.status !== 0) throw new Error(`board-tools ${args.join(" ")} failed:\n${out.stdout}${out.stderr}`);
  return out.stdout;
}
let counter = 0;
function add(project, title, extra = {}, at) {
  const dir = path.join(TMP, "work", project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(TMP, `ticket-${++counter}.json`);
  fs.writeFileSync(file, JSON.stringify({ title, summary: "Tiket yang dibuat untuk uji ringkasan, dengan ringkasan yang cukup panjang untuk diterima.",
    done_when: ["Karyawan melihat tombol ekspor di daftar klaim.", "Berkas yang diunduh memuat semua baris bulan itu."],
    sources: [{ claim: "Dibuat untuk uji", source: "board-tools.recap.browser-test.mjs" }], approved_by: "user", user_words: "ok", type: "feature", ...extra }));
  tool(["add", "--file", file, "--dir", dir], at);
}
let failed = 0;
const report = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? "  (" + String(detail).slice(0, 260) + ")" : ""}`);
};

// alpha: one ticket accepted today, one in progress with a note, one with a question for the owner, one in review.
add("alpha", "Ekspor klaim ke Excel");
tool(["set", "work-alpha-1", "--status", "doing"]);
tool(["set", "work-alpha-1", "--status", "review", "--evidence", "node tests: semua lulus"]);
tool(["set", "work-alpha-1", "--status", "done", "--words", "oke sudah aman"]);
add("alpha", "Batas klaim <b>per</b> bulan");
tool(["set", "work-alpha-2", "--status", "doing"]);
tool(["note", "work-alpha-2", "--text", "Catatan kerja: validasi sudah jalan, tinggal pesan error di form"]);
add("alpha", "Impor karyawan dari Excel", { decisions: [{ question: "Baris ganda ditolak atau ditimpa?" }] });
add("alpha", "Rapikan tabel klaim");
tool(["set", "work-alpha-4", "--status", "doing"]);
tool(["set", "work-alpha-4", "--status", "review", "--evidence", "node tests: semua lulus"]);
// alpha also has a ticket accepted ten days ago: inside the last 30 days, outside the last 7 (gemini-config-23).
const daysAgo = (n, hour) => { const d = new Date(Date.now() - n * 86400000); d.setHours(hour, 0, 0, 0); return d.toISOString(); };
add("alpha", "Arsip lama dirapikan", {}, daysAgo(12, 9));
tool(["set", "work-alpha-5", "--status", "doing"], daysAgo(11, 9));
tool(["set", "work-alpha-5", "--status", "review", "--evidence", "node tests: semua lulus"], daysAgo(11, 15));
tool(["set", "work-alpha-5", "--status", "done", "--words", "oke"], daysAgo(10, 10));
// beta: its only ticket was accepted long ago, so nothing is running there.
add("beta", "Laporan bulanan lama", {}, "2026-01-05T09:00:00+07:00");
tool(["set", "work-beta-1", "--status", "doing"], "2026-01-06T09:00:00+07:00");
tool(["set", "work-beta-1", "--status", "review", "--evidence", "node tests: semua lulus"], "2026-01-07T09:00:00+07:00");
tool(["set", "work-beta-1", "--status", "done", "--words", "oke"], "2026-01-08T09:00:00+07:00");
const site = path.join(TMP, "site");
tool(["report", "--out", site]);

const browser = await launch();
const until = async (probe, tries = 40) => { for (let i = 0; i < tries; i++) { const v = await browser.evaluate(probe).catch(() => null); if (v) return v; await sleep(150); } return null; };
const labels = () => browser.evaluate(`[...document.querySelectorAll("[data-palette-list] [role=option]")].map((o) => (o.querySelector("[data-label]") || o).textContent.trim())`);
const openMenu = async () => { await browser.evaluate(`document.querySelector("[data-palette-open]").click(); true`); await until(`document.querySelector("dialog[data-palette]").open`); };
const pick = async (label) => {
  const done = await browser.evaluate(`(() => { const o = [...document.querySelectorAll("[data-palette-list] [role=option]")].find((o) => (o.querySelector("[data-label]") || o).textContent.trim() === ${JSON.stringify(label || "")}); if (!o) return false; o.click(); return true; })()`);
  await sleep(250);
  return done;
};
const shown = () => until(`Boolean(document.querySelector("dialog[data-recap]") && document.querySelector("dialog[data-recap]").open)`);
const recap = () => browser.evaluate(`(() => { const d = document.querySelector("dialog[data-recap]"); if (!d || !d.open) return null;
  const box = d.querySelector("[data-recap-text]"); return { title: d.querySelector("[data-recap-title]").textContent, text: box.value, readOnly: box.readOnly, copy: Boolean(d.querySelector("[data-recap-copy]")),
    wide: document.documentElement.scrollWidth > window.innerWidth + 2, tall: [...d.querySelectorAll("button")].every((b) => b.getBoundingClientRect().height >= 44) }; })()`);
const range = () => browser.evaluate(`(() => { const d = document.querySelector("dialog[data-range]"); if (!d) return null;
  const edges = [...d.querySelectorAll("[data-day].edge")].map((b) => b.getAttribute("data-day"));
  const hiddenOf = (e) => !e || e.hidden || e.getBoundingClientRect().height === 0;
  return { open: d.open, title: d.querySelector("#range-title").textContent.trim(), edges: edges.join(","), today: (d.querySelector("[data-day].today") || { getAttribute: () => "" }).getAttribute("data-day"),
    fieldsHidden: hiddenOf(d.querySelector("[data-date-field]")), clearHidden: hiddenOf(d.querySelector("[data-range-clear]")) }; })()`);
const rangeOpen = () => until(`Boolean(document.querySelector("dialog[data-range]") && document.querySelector("dialog[data-range]").open)`);
const inRange = async (selector) => { const ok = await browser.evaluate(`(() => { const e = document.querySelector('dialog[data-range] ' + ${JSON.stringify(selector)}); if (!e) return false; e.click(); return true; })()`); await sleep(250); return ok; };
const boardDates = () => browser.evaluate(`(() => { const s = window.__boardFilters.read(); return s.from + "|" + s.dateLabel; })()`);
const closeRecap = () => browser.evaluate(`(() => { const d = document.querySelector("dialog[data-recap]"); if (d && d.open) d.close(); return true; })()`);
// The lines under one heading, up to the next heading (a line that ends with a colon and is not a list item).
const section = (text, heading) => {
  const lines = String(text || "").split("\n");
  const from = lines.indexOf(heading);
  if (from === -1) return "";
  const out = [];
  for (const line of lines.slice(from + 1)) { if (/^[^\s-].*:$/.test(line)) break; out.push(line); }
  return out.join("\n");
};

try {
  await browser.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 2, mobile: true });
  await browser.send("Page.navigate", { url: pathToFileURL(path.join(site, "index.html")).href });
  await until(`Boolean(window.__board && document.querySelector("a.ticket"))`);

  await openMenu();
  const first = await labels();
  report("the board's menu offers Where were we and Daily update, opened from disk", first.includes("Where were we") && first.includes("Daily update"), first.join(" | "));
  await pick("Where were we");
  const asked = await labels();
  report("with no project chosen it asks which project", asked.some((l) => /alpha/.test(l)) && asked.some((l) => /beta/.test(l)), asked.join(" | "));
  await pick(asked.find((l) => /alpha/.test(l)));
  const where = (await shown()) ? await recap() : null;
  const w = where ? where.text : "";
  report("Where were we names the project and shows its text in a box that cannot be edited", Boolean(where) && /alpha/.test(where.title) && where.readOnly === true && where.copy, JSON.stringify(where).slice(0, 200));
  report("it lists the ticket in progress with what it is done when", /work-alpha-2/.test(section(w, "Sedang dikerjakan:")) && /tombol ekspor/.test(section(w, "Sedang dikerjakan:")), w);
  report("it lists what waits for the owner: the open question and the work to check", /Baris ganda ditolak atau ditimpa\?/.test(section(w, "Menunggu kamu:")) && /work-alpha-4/.test(section(w, "Menunggu kamu:")), section(w, "Menunggu kamu:"));
  report("it shows the last note", /validasi sudah jalan/.test(w));
  report("a title with markup is shown as its text", w.includes("Batas klaim <b>per</b> bulan"));
  report("the dialog fits a phone and its buttons are big enough to tap", Boolean(where) && where.wide === false && where.tall === true);
  await browser.evaluate(`(() => { const b = document.querySelector("dialog[data-recap] [data-recap-copy]"); if (b) b.click(); return true; })()`);
  const said = await until(`(() => { const s = document.querySelector("dialog[data-recap] [data-recap-status]"); return s && s.textContent.trim() ? s.textContent.trim() : null; })()`, 20);
  report("Copy says what happened", /copied|select/i.test(said || ""), String(said));
  await closeRecap();

  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /alpha/.test(l)));
  const opened = (await rangeOpen()) ? await range() : null;
  report("Daily update opens the date dialog, titled for the update", Boolean(opened?.open) && /update/i.test(opened.title), JSON.stringify(opened));
  report("it opens with today chosen", Boolean(opened) && opened.today !== "" && opened.edges === opened.today, JSON.stringify(opened));
  report("the choices that only make sense for the board filter are not offered", Boolean(opened) && opened.fieldsHidden === true && opened.clearHidden === true, JSON.stringify(opened));
  const datesBefore = await boardDates();
  await inRange("[data-range-apply]");
  const daily = (await shown()) ? await recap() : null;
  report("for today the title is the day itself", /^Update \d{1,2} \S+ \d{4} · /.test(daily ? daily.text.split("\n")[0] : ""), daily && daily.text.split("\n")[0]);
  report("applying leaves the board's own date filter as it was", (await boardDates()) === datesBefore, `${datesBefore} -> ${await boardDates()}`);
  const d = daily ? daily.text : "";
  report("Daily update has its three parts", ["Selesai hari ini:", "Sedang dikerjakan:", "Menunggu:"].every((h) => d.split("\n").includes(h)), d);
  report("the ticket accepted today is under done", /Ekspor klaim ke Excel/.test(section(d, "Selesai hari ini:")), section(d, "Selesai hari ini:"));
  report("the ticket in progress is under in progress, and only there", /Batas klaim/.test(section(d, "Sedang dikerjakan:")) && !/Batas klaim/.test(section(d, "Selesai hari ini:")));
  report("what waits is named with what it waits for", /Impor karyawan.*Baris ganda/.test(section(d, "Menunggu:")) && /Rapikan tabel klaim/.test(section(d, "Menunggu:")), section(d, "Menunggu:"));
  report("notes and evidence stay out of the daily update", Boolean(d) && !/validasi sudah jalan/.test(d) && !/node tests/.test(d) && !/Catatan kerja/.test(d), d);
  await closeRecap();

  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /beta/.test(l)));
  await rangeOpen();
  await inRange("[data-range-apply]");
  const quiet = (await shown()) ? await recap() : null;
  report("a project with nothing running says so instead of showing empty parts", /Tidak ada yang berjalan/.test(quiet ? quiet.text : "") && !/Laporan bulanan lama/.test(quiet ? quiet.text : ""), quiet && quiet.text);
  await closeRecap();

  // ---- a range instead of a day (gemini-config-23) ----
  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /alpha/.test(l)));
  await rangeOpen();
  await inRange('[data-range-preset="last7"]');
  const seven = await range();
  report("Last 7 days marks a range that ends today", seven.edges.split(",").length === 2 && seven.edges.endsWith(seven.today), JSON.stringify(seven));
  await inRange("[data-range-apply]");
  const week = (await shown()) ? await recap() : null;
  const wk = week ? week.text : "";
  report("the week's text is titled with its range", /^Update .+ – .+ · work \/ alpha$/.test(wk.split("\n")[0]), wk.split("\n")[0]);
  report("it has the three parts of a range", ["Selesai:", "Dikerjakan:", "Menunggu (saat ini):"].every((h) => wk.split("\n").includes(h)), wk);
  report("the ticket accepted today is under done, the one accepted ten days ago is not", /Ekspor klaim ke Excel/.test(section(wk, "Selesai:")) && !/Arsip lama/.test(wk), section(wk, "Selesai:"));
  report("the ticket in progress is under worked on", /Batas klaim/.test(section(wk, "Dikerjakan:")) && !/Batas klaim/.test(section(wk, "Selesai:")), section(wk, "Dikerjakan:"));
  report("a ticket finished in the range is not also listed as worked on", !/Ekspor klaim/.test(section(wk, "Dikerjakan:")), section(wk, "Dikerjakan:"));
  report("what waits now is listed with what it waits for", /Impor karyawan.*Baris ganda/.test(section(wk, "Menunggu (saat ini):")), section(wk, "Menunggu (saat ini):"));
  report("notes and evidence stay out of a range too", Boolean(wk) && !/validasi sudah jalan/.test(wk) && !/node tests/.test(wk));
  await closeRecap();

  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /alpha/.test(l)));
  await rangeOpen();
  await inRange('[data-range-preset="last30"]');
  await inRange("[data-range-apply]");
  const month = (await shown()) ? await recap() : null;
  report("Last 30 days also lists the ticket accepted ten days ago", /Arsip lama dirapikan/.test(section(month ? month.text : "", "Selesai:")) && /Ekspor klaim/.test(section(month ? month.text : "", "Selesai:")), section(month ? month.text : "", "Selesai:"));
  await closeRecap();

  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /beta/.test(l)));
  await rangeOpen();
  await inRange('[data-range-preset="last7"]');
  await inRange("[data-range-apply]");
  const quietWeek = (await shown()) ? await recap() : null;
  report("a project with nothing in the range says so", /Tidak ada yang berjalan/.test(quietWeek ? quietWeek.text : "") && /rentang/.test(quietWeek ? quietWeek.text : ""), quietWeek && quietWeek.text);
  await closeRecap();

  await openMenu();
  await pick("Daily update");
  await pick((await labels()).find((l) => /alpha/.test(l)));
  await rangeOpen();
  await inRange("[data-range-cancel]");
  // The menu comes back a moment after the dialog closes: wait for it, not for a fixed pause (aether-board-19).
  await until(`document.querySelector("dialog[data-palette]").open`);
  report("Cancel shows no text, changes no filter and goes back to the menu", !(await browser.evaluate(`Boolean(document.querySelector("dialog[data-recap]") && document.querySelector("dialog[data-recap]").open)`))
    && (await boardDates()) === datesBefore && (await browser.evaluate(`document.querySelector("dialog[data-palette]").open`)), await boardDates());
  // The board's own date filter still uses the same dialog, with its own choices back.
  await pick((await labels()).find((l) => /^Date:/.test(l)));
  const own = (await rangeOpen()) ? await range() : null;
  report("the board's date filter opens the dialog with its own title and choices", Boolean(own?.open) && own.title === "Date range" && own.fieldsHidden === false && own.clearHidden === false, JSON.stringify(own));
  await inRange('[data-range-preset="last7"]');
  await inRange("[data-range-apply]");
  report("and applying there filters the board, as before", /^\d{4}-\d{2}-\d{2}\|/.test(await boardDates()) && !(await browser.evaluate(`Boolean(document.querySelector("dialog[data-recap]") && document.querySelector("dialog[data-recap]").open)`)), await boardDates());
  await browser.evaluate(`window.__boardFilters.clearDates(); true`);

  await browser.evaluate(`location.hash = "#work-alpha-2"; true`);
  await sleep(400);
  await openMenu();
  await pick("Where were we");
  const onTicket = (await shown()) ? await recap() : null;
  report("on a ticket page it goes straight to that ticket's project", Boolean(onTicket) && /alpha/.test(onTicket.title) && /work-alpha-2/.test(onTicket.text), JSON.stringify(onTicket).slice(0, 160));
  report("no script errors on the page", browser.pageErrors.length === 0, browser.pageErrors.slice(0, 3).join(" | "));
} finally {
  browser.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failure(s)` : "\nall checks passed");
process.exit(failed ? 1 : 0);
