#!/usr/bin/env node
// Tests for phone-view.mjs against a local stand-in application with a cookie login. The swipe Chrome runs headless
// here (SWIPE_PHONE_HEADLESS=1) with a throwaway profile on a spare port, so no window opens and nothing of the
// owner's is touched.
//   node phone-view.test.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), "phone-view.mjs");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "phone-view-test-"));
const env = { ...process.env, SWIPE_PHONE_HEADLESS: "1", SWIPE_PHONE_PORT: "9344", SWIPE_PHONE_PROFILE: path.join(work, "profile") };
let failures = 0;
const report = (name, ok, detail = "") => {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
};

// The stand-in application: /dashboard needs the "role" cookie; /login/as-hrd is what the owner's own login would do.
const app = http.createServer((req, res) => {
  const role = (/(?:^|;\s*)role=([a-z]+)/.exec(req.headers.cookie || "") || [])[1];
  if (req.url === "/login/as-hrd") { res.writeHead(302, { "Set-Cookie": "role=hrd; Path=/", Location: "/dashboard" }); res.end(); return; }
  if (req.url === "/login") { res.writeHead(200, { "Content-Type": "text/html" }); res.end("<title>Masuk</title><h1>Silakan masuk</h1>"); return; }
  if (req.url === "/dashboard") {
    if (!role) { res.writeHead(302, { Location: "/login" }); res.end(); return; }
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<meta name="viewport" content="width=device-width, initial-scale=1"><title>Dasbor ${role}</title><h1>Halo ${role}</h1><div style="width:900px">tabel lebar</div>`);
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${app.address().port}`;
// The tool is run in a child process while this process keeps serving the stand-in application.
const run = (...args) => new Promise((resolve) => {
  import("node:child_process").then(({ execFile }) => execFile(process.execPath, [TOOL, ...args], { encoding: "utf8", env, timeout: 60000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, out: stdout || "", err: stderr || "" })));
});
const seen = (result) => { try { return JSON.parse(result.out); } catch { return {}; } };
const pngWidth = (file) => fs.readFileSync(file).readUInt32BE(16);

try {
  const before = await run("shot", `${base}/dashboard`, "--out", path.join(work, "x.png"));
  report("a screenshot before the swipe Chrome is started says how to start it", before.code === 2 && /open <url>/.test(before.err), before.err.trim());
  const refused = await run("open", "https://example.com/");
  report("an address that is not local or dev is refused until the owner confirms it", refused.code === 2 && /--confirmed/.test(refused.err), refused.err.trim());
  report("a file address is refused", (await run("open", "file:///C:/Windows/win.ini")).code === 2);

  const opened = await run("open", `${base}/login`);
  report("open starts the swipe Chrome with its own profile", opened.code === 0 && /own profile/.test(opened.out) && fs.existsSync(path.join(work, "profile")), (opened.out + opened.err).trim().slice(0, 160));
  report("open says the owner logs in and that it never types passwords", /never types passwords/.test(opened.out));
  report("opening again keeps the one that is running", /already running/.test((await run("open", `${base}/login`)).out));

  const loggedOut = seen(await run("shot", `${base}/dashboard`, "--out", path.join(work, "out.png")));
  report("without a login the page lands on the login page, and the result says so", loggedOut.redirected === true && /\/login$/.test(loggedOut.landed || "") && loggedOut.title === "Masuk", JSON.stringify(loggedOut));

  await run("shot", `${base}/login/as-hrd`, "--out", path.join(work, "login.png")); // stands in for the owner logging in
  const shot = path.join(work, "shots", "dashboard.png");
  const loggedIn = seen(await run("shot", `${base}/dashboard`, "--out", shot));
  report("after the login the session is still there in the next screenshot", loggedIn.redirected === false && loggedIn.title === "Dasbor hrd", JSON.stringify(loggedIn));
  report("the result names the phone width and the width of the content", loggedIn.width === 412 && loggedIn.contentWidth >= 900, JSON.stringify(loggedIn));
  report("content wider than the phone is reported", loggedIn.scrollsSideways === true);
  report("the screenshot is a PNG of the phone's width at double density", fs.existsSync(shot) && fs.readFileSync(shot).subarray(1, 4).toString() === "PNG" && pngWidth(shot) === 824, fs.existsSync(shot) ? String(pngWidth(shot)) : "missing");
  const wide = path.join(work, "wide.png");
  await run("shot", `${base}/dashboard`, "--out", wide, "--width", "390", "--height", "700");
  report("another width can be asked for", pngWidth(wide) === 780, String(pngWidth(wide)));
  report("the tool has no command that types into a page", !/Input\.(insertText|dispatchKeyEvent)/.test(fs.readFileSync(TOOL, "utf8")));

  const closed = await run("close");
  report("close stops the swipe Chrome", closed.code === 0 && /closed/.test(closed.out) && (await run("shot", `${base}/dashboard`, "--out", path.join(work, "y.png"))).code === 2);
} finally {
  spawnSync(process.execPath, [TOOL, "close"], { env, encoding: "utf8" });
  app.close();
  await new Promise((resolve) => setTimeout(resolve, 800));
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* the browser may still hold the profile for a moment */ }
}
console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed");
process.exit(failures ? 1 : 0);
