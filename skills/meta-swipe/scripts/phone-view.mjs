#!/usr/bin/env node
// Phone-sized view for meta-swipe. The Chrome window the browser extension drives does not shrink, and a headless
// browser has no login session; this script uses a separate Chrome with its own profile instead:
//
//   node phone-view.mjs open <url>                 start that Chrome on <url>; the OWNER logs in there, once per role
//   node phone-view.mjs shot <url> --out <file.png> [--width 412] [--height 860] [--full]
//                                                  open <url> in it at phone size, save a screenshot, print what was seen
//   node phone-view.mjs close                      close that Chrome
//
// Options: --profile <dir> (default ~/.aetheris/swipe-profile), --port <n> (default 9333), --confirmed (a non-local
// address the owner has confirmed, as in meta-swipe section 0 point 2).
// It never types anything: there is no command for it. It never touches the owner's main Chrome profile.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

class UsageError extends Error {}
const args = process.argv.slice(2);
const command = args[0];
const option = (name, fallback) => { const i = args.indexOf(name); return i === -1 ? fallback : args[i + 1]; };
const flag = (name) => args.includes(name);
const PORT = Number(option("--port", process.env.SWIPE_PHONE_PORT || 9333));
const PROFILE = path.resolve(option("--profile", process.env.SWIPE_PHONE_PROFILE || path.join(os.homedir(), ".aetheris", "swipe-profile")));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The same rule as swipe-tools validate: local and dev addresses only, unless the owner confirmed another one.
function checkAddress(text) {
  let url;
  try { url = new URL(text); } catch { throw new UsageError(`${text} is not a web address`); }
  if (!/^https?:$/.test(url.protocol)) throw new UsageError("only http and https addresses are opened");
  const host = url.hostname.toLowerCase();
  const local = host === "localhost" || /\.(localhost|test|local)$/.test(host) || /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === "[::1]";
  if (!local && !flag("--confirmed")) throw new UsageError(`${host} is not a local or dev address; ask the owner to confirm it, then pass --confirmed`);
  return url.href;
}

function findBrowser() {
  const candidates = [process.env.DOC_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) throw new UsageError("no Chrome or Edge found; set DOC_BROWSER to its path");
  return found;
}

async function version() {
  try { const res = await fetch(`http://127.0.0.1:${PORT}/json/version`); return res.ok ? await res.json() : null; } catch { return null; }
}

/** One CDP connection to the browser; commands may carry a session id for a page. */
async function connect() {
  const info = await version();
  if (!info) throw new UsageError(`the swipe Chrome is not running on port ${PORT}; start it with: phone-view.mjs open <url>`);
  const socket = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("could not connect to the swipe Chrome")); });
  let next = 0;
  const waiting = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const entry = waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++next;
    waiting.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, close: () => socket.close() };
}

async function open() {
  const url = checkAddress(args[1] || "");
  if (await version()) { console.log(`the swipe Chrome is already running on port ${PORT} (profile ${PROFILE})`); return; }
  fs.mkdirSync(PROFILE, { recursive: true });
  const child = spawn(findBrowser(), [...(process.env.SWIPE_PHONE_HEADLESS === "1" ? ["--headless=new", "--disable-gpu"] : []),
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, "--no-first-run", "--no-default-browser-check", url], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 60 && !(await version()); i++) await sleep(250);
  if (!(await version())) throw new Error("the swipe Chrome did not start");
  console.log(`swipe Chrome started on port ${PORT} with its own profile: ${PROFILE}`);
  console.log(`opened ${url}; ask the owner to log in there. This script never types passwords.`);
}

async function shot() {
  const url = checkAddress(args[1] || "");
  const out = option("--out");
  if (!out) throw new UsageError("usage: phone-view.mjs shot <url> --out <file.png>");
  const width = Number(option("--width", 412));
  const height = Number(option("--height", 860));
  const cdp = await connect();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method, params) => cdp.send(method, params, sessionId);
    await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
    await page("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await page("Page.enable");
    await page("Page.navigate", { url });
    const evaluate = async (expression) => (await page("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    for (let i = 0; i < 80; i++) { await sleep(150); if (await evaluate("document.readyState === 'complete'").catch(() => false)) break; }
    await sleep(400);
    // A phone browser zooms out when content is wider than the screen, so innerWidth grows with it; the content's own
    // width against the phone's width is what tells whether the page overflows.
    const measured = await evaluate(`({ url: location.href, title: document.title, contentWidth: document.documentElement.scrollWidth })`);
    const seen = { ...measured, width, scrollsSideways: measured.contentWidth > width + 2 };
    const image = await page("Page.captureScreenshot", { format: "png", captureBeyondViewport: flag("--full") });
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, Buffer.from(image.data, "base64"));
    const landed = new URL(seen.url);
    const asked = new URL(url);
    console.log(JSON.stringify({ asked: url, landed: seen.url, redirected: landed.origin + landed.pathname !== asked.origin + asked.pathname, title: seen.title,
      width: seen.width, contentWidth: seen.contentWidth, scrollsSideways: seen.scrollsSideways, screenshot: path.resolve(out) }, null, 2));
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    cdp.close();
  }
}

async function close() {
  if (!(await version())) { console.log("the swipe Chrome is not running"); return; }
  const cdp = await connect();
  cdp.send("Browser.close").catch(() => {});
  for (let i = 0; i < 40 && (await version()); i++) await sleep(250);
  cdp.close();
  if (await version()) throw new Error("the swipe Chrome did not close");
  console.log("swipe Chrome closed");
}

try {
  if (command === "open") await open();
  else if (command === "shot") await shot();
  else if (command === "close") await close();
  else throw new UsageError("usage: phone-view.mjs <open|shot|close> ...");
} catch (error) {
  console.error(`${error instanceof UsageError ? "error" : "failed"}: ${error.message}`);
  process.exit(error instanceof UsageError ? 2 : 1);
}
