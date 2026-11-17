#!/usr/bin/env node
// board-tools: one ticket board for every project, kept in a single SQLite file outside all repos.
//
// A ticket belongs to one project and is the only container: its summary, acceptance criteria,
// decisions, sources and history all live inside it. A decision never exists without its ticket.
//
//   node board-tools.mjs project ensure [--dir <path>]     create the project for a folder if it is not on the board yet
//   node board-tools.mjs project list
//   node board-tools.mjs add --file <ticket.json> [--dir <path>]
//   node board-tools.mjs approve <key> --file <approval.json>  an idea becomes agreed work
//   node board-tools.mjs decide <key> --file <decision.json> [--answers K<n>]
//   node board-tools.mjs source <key> --file <source.json>
//   node board-tools.mjs unverified <key> --file <guess.json>  a claim that is still a guess, with how to check it
//   node board-tools.mjs verify <key> U<n> --result <text>   the guess was checked; what was found
//   node board-tools.mjs link <key> --label <text> --target <path or URL>
//   node board-tools.mjs review <key> K<n>                   the owner has seen a decision the agent made
//   node board-tools.mjs note <key> --text <text>            where the work stands and what comes next
//   node board-tools.mjs session <key> --id <uuid>           link a claude session to a ticket (Aether Board, before it writes)
//   node board-tools.mjs merged <key> --into <branch>        the work is on that branch; checked against git
//   node board-tools.mjs hook <install|remove> [--dir <path>] [--existing chain|replace|skip]   the commit guard and the push guard
//   node board-tools.mjs project protect [--dir <path>] [--branches a,b,c | --default]        branches the push guard refuses
//   node board-tools.mjs set <key> --status <status> [--evidence <text>] [--reason <text>] [--words <owner's sentence>]
//   node board-tools.mjs list [--project p] [--group g] [--status s] [--waiting] [--limit n]
//                             [--created-from d] [--created-to d] [--updated-from d] [--updated-to d]
//   node board-tools.mjs show <key>                          the full text of one ticket
//   node board-tools.mjs search <words> [--project p]       ticket numbers and titles only
//   node board-tools.mjs export [--project p]               JSON
//   node board-tools.mjs report [--out <dir>] [--all]       rebuild the pages by hand; every write command already does it
//
// The board lives at ~/.aetheris/board/board.db; AETHERIS_BOARD overrides the path.
// Reading is deliberately narrow: `list` and `search` print one short line per ticket, and only `show`
// prints the long text, so an agent never loads the whole board to answer one question.
// The tool and its pages speak English; what the owner and the agent wrote is stored and shown as written.
// Exit codes: 0 ok, 1 the data was refused, 2 usage or environment error.
// No dependencies; needs a Node version with the built-in node:sqlite module.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOC_TOOLS = path.join(HERE, "..", "..", "meta-prd", "scripts", "doc-tools.mjs");
const DB_PATH = process.env.AETHERIS_BOARD || path.join(os.homedir(), ".aetheris", "board", "board.db");
// The pages are kept in a "site" folder beside the board file. A test board therefore writes its pages
// beside itself and never into the owner's real ones.
const SITE_DIR = path.join(path.dirname(DB_PATH), "site");
const WATCH_INTERVAL_MS = 3000;

// idea: recorded, not approved yet. review: the agent is done and attached evidence, the owner has not accepted it.
const STATUSES = ["idea", "ready", "doing", "review", "done", "cancelled"];
const STATUS_LABEL = { idea: "Idea", ready: "Ready", doing: "In progress", review: "Needs your check", done: "Done", cancelled: "Cancelled" };
// Board columns in order. "waiting" is not a status: it holds open tickets with a question for the owner.
const COLUMNS = [["idea", "Idea"], ["waiting", "Waiting for you"], ["ready", "Ready"], ["doing", "In progress"], ["review", "Needs your check"], ["done", "Done"], ["cancelled", "Cancelled"]];
// Cards a column shows before "Show more". Every ticket is still written to the page, so search and the date range reach all of them.
const PAGE_SIZE = 10;
// Work branches follow meta-git: the prefix is the ticket's type. A folder without git has no branch,
// so its tickets state the type, and may also be docs or chore.
const BRANCH_TYPES = ["feature", "fix", "refactor", "hotfix", "release"];
const TYPES = [...BRANCH_TYPES, "docs", "chore"];
const BRANCH_RULE = new RegExp(`^(${BRANCH_TYPES.join("|")})/[a-z0-9][a-z0-9._-]*$`);
const BRANCH_HINT = `${BRANCH_TYPES.map((t) => `${t}/`).join(", ")} followed by lowercase letters, digits, dots or dashes`;
// Integration branches carry no ticket of their own, so the commit guard leaves them alone.
const UNGUARDED = ["main", "master", "develop", "staging", "HEAD"];
// Integration branches the push guard refuses a direct push to, unless a project sets its own list.
const PROTECTED = ["main", "master", "develop", "staging"];
const GUARD_MARK = "board-tools commit guard";
const CHAINED = "pre-commit.before-board";
const CREDENTIAL_KEY = /pass(word|wd)?$|secret|token|api[-_]?key|cookie|authorization|credential/i;
const CREDENTIAL_QUERY = /[?&](token|access_token|password|passwd|secret|api_?key|key|signature)=[^&\s]+/i;
const URL_WITH_LOGIN = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i;
const REPORT_MARK = "board-tools-report";

class UsageError extends Error {}
class Refused extends Error {}

const isText = (value) => typeof value === "string" && value.trim().length > 0;
const words = (value) => (isText(value) ? value.trim().split(/\s+/).length : 0);
const kebab = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Local time with its offset, so a date on the board is the owner's date. BOARD_NOW pins it for tests. */
function now() {
  if (process.env.BOARD_NOW) return process.env.BOARD_NOW;
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

async function openDb() {
  let sqlite;
  try {
    sqlite = await import("node:sqlite");
  } catch {
    throw new UsageError("this Node version has no built-in node:sqlite module; the board needs a newer Node");
  }
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const db = new sqlite.DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS projects (
      key TEXT PRIMARY KEY, grp TEXT NOT NULL, name TEXT, dir TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL REFERENCES projects(key),
      number INTEGER,
      title TEXT NOT NULL, status TEXT NOT NULL,
      unanswered INTEGER NOT NULL DEFAULT 0, unseen INTEGER NOT NULL DEFAULT 0,
      follows INTEGER REFERENCES tickets(id),
      branch TEXT, type TEXT,
      data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tickets_project ON tickets(project, status);
    CREATE VIRTUAL TABLE IF NOT EXISTS tickets_fts USING fts5(title, body);
    CREATE TABLE IF NOT EXISTS ticket_sessions (
      ticket_id INTEGER NOT NULL REFERENCES tickets(id),
      session_id TEXT NOT NULL,
      first_at TEXT NOT NULL, last_at TEXT NOT NULL,
      PRIMARY KEY (ticket_id, session_id)
    );
  `);
  // Columns added after the first boards were created are added here, so an older board file keeps working.
  const columns = db.prepare("PRAGMA table_info(projects)").all().map((column) => column.name);
  if (!columns.includes("protected")) db.exec("ALTER TABLE projects ADD COLUMN protected TEXT");
  if (!columns.includes("name")) db.exec("ALTER TABLE projects ADD COLUMN name TEXT");
  const ticketColumns = db.prepare("PRAGMA table_info(tickets)").all().map((column) => column.name);
  if (!ticketColumns.includes("number")) db.exec("ALTER TABLE tickets ADD COLUMN number INTEGER");
  migrateToProjectKeys(db);
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS tickets_number ON tickets(project, number)");
  return db;
}

/**
 * Boards made before tickets were numbered per project used the folder name as the project key and one
 * number for the whole board. They become "<parent folder>-<folder>" and number each project's tickets from 1,
 * in the order the tickets were created. A follow-up then points at the number of the ticket it continues.
 */
function migrateToProjectKeys(db) {
  const projects = db.prepare("SELECT key, grp FROM projects WHERE name IS NULL").all();
  const unnumbered = db.prepare("SELECT id, project FROM tickets WHERE number IS NULL ORDER BY id").all();
  if (!projects.length && !unnumbered.length) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Tickets point at their project, so the project is copied under its new key first, the tickets are moved, and
    // only then is the old row removed.
    for (const p of projects) {
      const key = `${p.grp}-${p.key}`;
      db.prepare("INSERT INTO projects (key, grp, name, dir, created_at, protected) SELECT ?, grp, key, dir, created_at, protected FROM projects WHERE key = ?").run(key, p.key);
      db.prepare("UPDATE tickets SET project = ? WHERE project = ?").run(key, p.key);
      db.prepare("DELETE FROM projects WHERE key = ?").run(p.key);
    }
    for (const t of db.prepare("SELECT id, project FROM tickets WHERE number IS NULL ORDER BY id").all()) {
      const next = db.prepare("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM tickets WHERE project = ?").get(t.project).n;
      db.prepare("UPDATE tickets SET number = ? WHERE id = ?").run(next, t.id);
    }
    if (unnumbered.length) {
      for (const t of db.prepare("SELECT id, follows, data FROM tickets WHERE follows IS NOT NULL").all()) {
        const earlier = db.prepare("SELECT number FROM tickets WHERE id = ?").get(t.follows);
        const data = JSON.parse(t.data);
        data.follows = earlier ? earlier.number : undefined;
        db.prepare("UPDATE tickets SET data = ? WHERE id = ?").run(JSON.stringify(data), t.id);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
  args.splice(index, 2);
  return value;
}

function flag(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function readJson(file) {
  if (!file) throw new UsageError("--file <path.json> is required");
  if (!fs.existsSync(file)) throw new UsageError(`file not found: ${file}`);
  const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  try { return JSON.parse(text); } catch (error) {
    // A Windows path such as C:\Projects breaks JSON because \P is not an escape; say so instead of leaving a bare parser message.
    const hint = /[A-Za-z]:\\[^\\"]/.test(text) ? " (a Windows path needs forward slashes, C:/Projects/..., or doubled backslashes inside JSON strings)" : "";
    throw new UsageError(`${file} is not valid JSON: ${error.message}${hint}`);
  }
}

/** Runs git in a folder. Never throws: a missing git or a failing command is `ok: false`. */
function git(dir, args) {
  const out = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return { ok: out.status === 0, out: (out.stdout || "").trim(), err: (out.stderr || "").trim() };
}

const isRepo = (dir) => fs.existsSync(dir) && git(dir, ["rev-parse", "--is-inside-work-tree"]).out === "true";

/**
 * A project is named after its folder and grouped by the folder above it (personal, devivace, practice).
 * Its key carries both, so two folders with the same name in different groups are two projects:
 * C:\Projects\devivace\altrms is "devivace-altrms", and its tickets are devivace-altrms-1, -2, ...
 */
function projectOf(dir) {
  const full = path.resolve(dir || process.cwd());
  const name = kebab(path.basename(full));
  if (!name) throw new UsageError(`cannot name a project from the folder ${full}`);
  const grp = kebab(path.basename(path.dirname(full))) || "other";
  return { key: `${grp}-${name}`, grp, name, dir: full };
}

function ensureProject(db, dir) {
  const project = projectOf(dir);
  const found = db.prepare("SELECT key FROM projects WHERE key = ?").get(project.key);
  if (found) return { ...project, created: false };
  db.prepare("INSERT INTO projects (key, grp, name, dir, created_at) VALUES (?, ?, ?, ?, ?)").run(project.key, project.grp, project.name, project.dir, now());
  return { ...project, created: true };
}

/** The project a --project value means: its full key, or a folder name that only one project has. */
function projectKey(db, value) {
  const wanted = kebab(value);
  if (db.prepare("SELECT 1 FROM projects WHERE key = ?").get(wanted)) return wanted;
  const named = db.prepare("SELECT key FROM projects WHERE name = ? ORDER BY key").all(wanted).map((row) => row.key);
  if (named.length > 1) throw new UsageError(`more than one project is called ${wanted}: ${named.join(", ")}; give the full project key`);
  return named[0] || wanted;
}

/* ---------- validation ---------- */

function findCredentials(value, trail, problems) {
  if (Array.isArray(value)) value.forEach((item, index) => findCredentials(item, `${trail}[${index}]`, problems));
  else if (value !== null && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if (CREDENTIAL_KEY.test(key)) problems.push(`must not store credentials (key "${key}")`);
      else findCredentials(inner, trail ? `${trail}.${key}` : key, problems);
    }
  } else if (typeof value === "string") {
    if (URL_WITH_LOGIN.test(value)) problems.push(`${trail}: credentials inside a URL`);
    if (CREDENTIAL_QUERY.test(value)) problems.push(`${trail}: credential in a query string`);
  }
}

const isPending = (decision) => decision.decided_by === undefined && !isText(decision.chosen);

function validateDecision(decision, trail, problems) {
  if (decision === null || typeof decision !== "object" || Array.isArray(decision)) { problems.push(`${trail} must be an object`); return; }
  if (!isText(decision.question)) problems.push(`${trail} needs "question" as a full sentence`);
  if (isPending(decision)) return; // a question the owner has not answered yet
  if (!["user", "agent"].includes(decision.decided_by)) { problems.push(`${trail}: decided_by must be "user" or "agent"`); return; }
  for (const field of ["chosen", "reason"]) if (!isText(decision[field])) problems.push(`${trail} needs "${field}" as a full sentence`);
  const rejected = Array.isArray(decision.rejected) ? decision.rejected : [];
  if (!rejected.length || !rejected.every((r) => r && isText(r.option) && isText(r.reason))) problems.push(`${trail} needs "rejected": at least one option that was not taken, with its reason`);
  if (decision.decided_by === "user" && !isText(decision.user_words)) problems.push(`${trail}: a decision by the owner needs "user_words", what the owner actually wrote, verbatim`);
  if (decision.decided_by === "agent" && !isText(decision.authority)) problems.push(`${trail}: a decision by the agent needs "authority", the owner's sentence that let the agent decide, verbatim`);
}

function validateSource(source, trail, problems) {
  if (!source || !isText(source.claim) || !isText(source.source)) problems.push(`${trail} needs "claim" and "source" (a file and line, a URL, or a command and its result)`);
}

/** The type and branch of agreed work. In a git repository the branch decides the type; elsewhere the type is stated. */
function validateKind(ticket, repo, problems) {
  if (ticket.tags !== undefined) problems.push('free-form "tags" are not used; the only label is the type, taken from the branch');
  if (ticket.type !== undefined && !TYPES.includes(ticket.type)) { problems.push(`type must be one of ${TYPES.join(", ")}`); return; }
  if (!repo) {
    if (ticket.branch !== undefined) problems.push("this project folder is not a git repository, so its tickets have no branch; state the type instead");
    else if (ticket.type === undefined) problems.push(`a ticket in a folder without git needs "type": one of ${TYPES.join(", ")}`);
    return;
  }
  if (!isText(ticket.branch)) { problems.push(`a ticket in a git repository needs "branch": the work branch agreed for it (${BRANCH_HINT})`); return; }
  if (!BRANCH_RULE.test(ticket.branch)) { problems.push(`branch "${ticket.branch}" does not follow the naming rule: ${BRANCH_HINT}`); return; }
  const fromBranch = ticket.branch.split("/")[0];
  if (ticket.type !== undefined && ticket.type !== fromBranch) problems.push(`type "${ticket.type}" disagrees with branch "${ticket.branch}", which makes this a ${fromBranch} ticket; leave "type" out and it is taken from the branch`);
}

function validateTicket(ticket, { repo = false } = {}) {
  const problems = [];
  if (ticket === null || typeof ticket !== "object" || Array.isArray(ticket)) return ["the ticket must be a JSON object"];
  findCredentials(ticket, "", problems);
  // The board is read by a person months later. A one-word title or a clipped note does not survive that.
  if (words(ticket.title) < 3 || ticket.title.length > 140) problems.push("title must be a readable phrase of three words or more, at most 140 characters");
  if (words(ticket.summary) < 8) problems.push('"summary" must be two or three full sentences a person can read without the rest of the ticket');
  if (ticket.status !== undefined && !STATUSES.includes(ticket.status)) { problems.push(`status must be one of ${STATUSES.join(", ")}`); return problems; }
  if (ticket.decisions !== undefined && !Array.isArray(ticket.decisions)) problems.push('"decisions" must be a list');
  else (ticket.decisions || []).forEach((decision, index) => validateDecision(decision, `decisions[${index}]`, problems));
  if (ticket.follows !== undefined && !Number.isInteger(ticket.follows)) problems.push('"follows" must be the number of the ticket this one continues, in the same project (3 for devivace-altrms-3)');
  validateExtras(ticket, problems);
  // An idea is only a title and a summary. The rest is required once it becomes agreed work.
  if (ticket.status === "idea") {
    if (ticket.approved_by !== undefined) problems.push('an idea has no "approved_by" yet; use "approve" when the owner agrees to it');
    return problems;
  }
  if (!Array.isArray(ticket.done_when) || !ticket.done_when.length || !ticket.done_when.every(isText)) problems.push('"done_when" must list the acceptance criteria from the panel');
  if (!Array.isArray(ticket.sources) || !ticket.sources.length) problems.push('"sources" must list at least one claim with where it comes from');
  else ticket.sources.forEach((source, index) => validateSource(source, `sources[${index}]`, problems));
  if (!["user", "agent"].includes(ticket.approved_by)) problems.push('approved_by must be "user" or "agent"');
  if (ticket.approved_by === "user" && !isText(ticket.user_words)) problems.push('a ticket approved by the owner needs "user_words", the owner\'s approval verbatim');
  if (ticket.approved_by === "agent" && !isText(ticket.authority)) problems.push('a ticket opened by the agent needs "authority", the owner\'s sentence that allowed it, verbatim');
  if (["review", "done", "cancelled"].includes(ticket.status)) problems.push(`a new ticket starts as idea, ready or doing; "${ticket.status}" is reached with "set"`);
  validateKind(ticket, repo, problems);
  return problems;
}

/* ---------- storage ---------- */

/** Everything a person might search for, in one string for the full-text index. */
function searchable(t) {
  return [t.summary, t.body, t.user_words, t.authority, t.evidence, ...(t.done_when || []),
    ...(t.decisions || []).flatMap((d) => [d.question, d.chosen, d.reason, d.user_words, d.authority, ...(d.rejected || []).flatMap((r) => [r.option, r.reason])]),
    ...(t.sources || []).flatMap((s) => [s.claim, s.source]), ...(t.out_of_scope || []),
    ...(t.unverified || []).flatMap((u) => [u.claim, u.check, u.result]), ...(t.links || []).flatMap((l) => [l.label, l.target])].filter(isText).join("\n");
}

const counts = (t) => ({
  unanswered: (t.decisions || []).filter(isPending).length,
  unseen: (t.decisions || []).filter((d) => d.decided_by === "agent" && !d.reviewed).length,
  returned: (t.history || []).filter((h) => h.returned).length,
  unverified: (t.unverified || []).filter((u) => !isText(u.result)).length,
});

/**
 * Three optional parts of a ticket, each a plain list:
 * out_of_scope - what was deliberately left out, so nobody later wonders why it is missing;
 * unverified   - claims that were still guesses when the work was agreed, each with the way to check it;
 * links        - the documents made for this work (PRD, handover, swipe report, pull request).
 */
function validateExtras(ticket, problems) {
  if (ticket.out_of_scope !== undefined && (!Array.isArray(ticket.out_of_scope) || !ticket.out_of_scope.every(isText))) problems.push('"out_of_scope" must be a list of full sentences, each naming one thing that is deliberately not done');
  if (ticket.unverified !== undefined && !Array.isArray(ticket.unverified)) problems.push('"unverified" must be a list');
  else (ticket.unverified || []).forEach((item, index) => validateGuess(item, `unverified[${index}]`, problems));
  if (ticket.links !== undefined && !Array.isArray(ticket.links)) problems.push('"links" must be a list');
  else (ticket.links || []).forEach((item, index) => validateLink(item, `links[${index}]`, problems));
}

function validateGuess(item, trail, problems) {
  if (!item || !isText(item.claim) || !isText(item.check)) problems.push(`${trail} needs "claim" (what is still a guess) and "check" (the cheapest way to find out)`);
}

function validateLink(item, trail, problems) {
  if (!item || !isText(item.label) || !isText(item.target)) problems.push(`${trail} needs "label" (what the document is) and "target" (its path or URL)`);
}

/**
 * The board column a ticket sits in. Anything that needs the owner wins over the plain status, with one
 * exception: an idea stays an idea when all it has is an agent decision the owner has not seen. Nothing in an
 * idea is binding yet (the panel weighs it again before the work starts), and on 2026-11-12 an idea sitting
 * under "Needs your check" read as work waiting to be accepted. A question for the owner still moves it.
 */
function columnOf(t) {
  if (t.status === "done" || t.status === "cancelled") return t.status;
  const c = counts(t);
  if (c.unanswered) return "waiting";
  if (t.status === "review" || (c.unseen && t.status !== "idea")) return "review";
  return t.status;
}

// A ticket is known by its key, "<project key>-<number>". The internal id only links rows inside the database.
function rowToTicket(row) {
  return { id: row.id, key: `${row.project}-${row.number}`, number: row.number, project: row.project, group: row.grp, name: row.name, dir: row.dir,
    title: row.title, status: row.status, created_at: row.created_at, updated_at: row.updated_at, ...JSON.parse(row.data) };
}

const SELECT = "SELECT t.*, p.grp, p.name, p.dir FROM tickets t JOIN projects p ON p.key = t.project";

/** Another open ticket of the project on the same branch, if any: without a number in the branch name they could not be told apart. */
function branchTwin(db, project, branch, exceptId) {
  if (!branch) return null;
  return db.prepare("SELECT project || '-' || number AS key FROM tickets WHERE project = ? AND branch = ? AND status NOT IN ('done', 'cancelled') AND id != ?").get(project, branch, exceptId ?? 0) || null;
}

function getTicket(db, keyText) {
  const text = String(keyText ?? "").trim().toLowerCase();
  const any = db.prepare("SELECT key FROM projects ORDER BY rowid LIMIT 1").get();
  const example = `${any ? any.key : "devivace-altrms"}-1`;
  // Every project counts from 1, so a number alone could mean a ticket in any of them.
  if (/^#?\d+$/.test(text)) throw new UsageError(`give the full ticket key, for example ${example}; every project counts its tickets from 1, so a number alone is not enough`);
  const match = /^([a-z0-9][a-z0-9-]*)-(\d+)$/.exec(text);
  if (!match) throw new UsageError(`"${keyText ?? ""}" is not a ticket key; a key looks like ${example}`);
  const row = db.prepare(`${SELECT} WHERE t.project = ? AND t.number = ?`).get(match[1], Number(match[2]));
  if (!row) throw new UsageError(`no ticket ${text}`);
  return rowToTicket(row);
}

function save(db, ticket) {
  const { id, key, number, project, group, name, dir, title, status, created_at: created, updated_at: updated, ...data } = ticket;
  const c = counts(data);
  db.prepare("UPDATE tickets SET status = ?, unanswered = ?, unseen = ?, branch = ?, type = ?, data = ?, updated_at = ? WHERE id = ?")
    .run(status, c.unanswered, c.unseen, data.branch ?? null, data.type ?? null, JSON.stringify(data), now(), id);
  db.prepare("DELETE FROM tickets_fts WHERE rowid = ?").run(id);
  db.prepare("INSERT INTO tickets_fts (rowid, title, body) VALUES (?, ?, ?)").run(id, title, searchable(data));
  recordSession(db, id);
}

// claude sets CLAUDE_CODE_SESSION_ID for the commands it runs, so a write made from inside a claude session can say
// which conversation it came from. One session may touch many tickets and a ticket many sessions (projects-personal-7).
// Only a well-formed id is kept; a write made outside claude records nothing.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function recordSession(db, ticketId) {
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (session && SESSION_ID.test(session)) linkSession(db, ticketId, session);
}

function linkSession(db, ticketId, session, stamp = now()) {
  db.prepare(`INSERT INTO ticket_sessions (ticket_id, session_id, first_at, last_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (ticket_id, session_id) DO UPDATE SET last_at = excluded.last_at`).run(ticketId, session.toLowerCase(), stamp, stamp);
}

/**
 * Links a claude session to a ticket by its id. Aether Board starts a claude for a ticket with an id it chose
 * (claude --session-id), so the ticket lists that claude before it has written anything to the board.
 */
async function cmdSession(args) {
  const id = option(args, "--id");
  if (!args[0] || !id) throw new UsageError("usage: session <key> --id <claude session id>");
  if (!SESSION_ID.test(id)) throw new Refused("--id must be a claude session id, a UUID such as 9d8371d6-6247-43d9-b25d-eb659ee5611a");
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const stamp = now();
  linkSession(db, ticket.id, id, stamp);
  // The update time is what an open page watches, so the new session shows up there by itself.
  db.prepare("UPDATE tickets SET updated_at = ? WHERE id = ?").run(stamp, ticket.id);
  console.log(`${ticket.key}: claude session ${id.toLowerCase()} linked`);
  return 0;
}

/** The claude sessions that wrote to a ticket, oldest first. */
function sessionsOf(db, ticketId) {
  return db.prepare("SELECT session_id AS id, first_at, last_at FROM ticket_sessions WHERE ticket_id = ? ORDER BY first_at, session_id").all(ticketId)
    .map((row) => ({ id: row.id, first_at: row.first_at, last_at: row.last_at }));
}

/** "K3" or "3" to a zero-based index into the ticket's decisions. */
function decisionIndex(ticket, label) {
  const match = /^K?(\d+)$/i.exec(label || "");
  const index = match ? Number(match[1]) - 1 : -1;
  if (!ticket.decisions?.[index]) throw new UsageError(`ticket ${ticket.key} has no decision ${label || "(none given)"}; it has ${ticket.decisions?.length || 0}`);
  return index;
}

/* ---------- commands ---------- */

const short = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function line(t) {
  const c = counts(t);
  const marks = [c.unanswered ? `${c.unanswered} unanswered` : "", c.unseen ? `${c.unseen} agent decision*` : "", c.unverified ? `${c.unverified} unverified` : "", c.returned ? `sent back ${c.returned}x` : ""].filter(Boolean).join(", ");
  return `${t.key}  ${t.group}/${t.name}  ${t.status}${marks ? `  [${marks}]` : ""}  ${short(t.title, 90)}`;
}

function printRows(rows, total) {
  rows.forEach((t) => console.log(line(t)));
  if (total > rows.length) console.log(`... ${total - rows.length} more (narrow with --project, --status, a date range, or raise --limit)`);
  if (!rows.length) console.log("no tickets match");
  else if (rows.some((t) => counts(t).unseen)) console.log("* decided by the agent, not yet seen by the owner");
}

async function cmdProject(args) {
  const [action] = args.splice(0, 1);
  const db = await openDb();
  if (action === "ensure") {
    const project = ensureProject(db, option(args, "--dir"));
    console.log(`${project.created ? "created" : "exists"}: ${project.grp}/${project.name} (key ${project.key})`);
    return 0;
  }
  if (action === "list") {
    const rows = db.prepare("SELECT p.key, p.grp, p.name, COUNT(t.id) AS n FROM projects p LEFT JOIN tickets t ON t.project = p.key GROUP BY p.key ORDER BY p.grp, p.name").all();
    rows.forEach((row) => console.log(`${row.key}  ${row.grp}/${row.name}  ${row.n} ticket(s)`));
    if (!rows.length) console.log("no projects yet");
    return 0;
  }
  if (action === "protect") {
    // Which branches of this project the push guard refuses. Most projects use the standard list;
    // one whose staging or production branch has another name gets its own.
    const branches = option(args, "--branches");
    const standard = flag(args, "--default");
    const project = ensureProject(db, option(args, "--dir"));
    if (branches !== undefined) {
      const list = branches.split(",").map((name) => name.trim()).filter(Boolean);
      const bad = list.filter((name) => !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) || name.includes(".."));
      if (!list.length || bad.length) throw new Refused(`not a usable branch name: ${bad.join(", ") || "(empty list)"}; give the names separated by commas, for example: main, uat, prod`);
      db.prepare("UPDATE projects SET protected = ? WHERE key = ?").run([...new Set(list)].join(","), project.key);
    } else if (standard) {
      db.prepare("UPDATE projects SET protected = NULL WHERE key = ?").run(project.key);
    }
    const row = db.prepare("SELECT protected FROM projects WHERE key = ?").get(project.key);
    const own = isText(row.protected);
    console.log(`${project.grp}/${project.name} protects: ${(own ? row.protected.split(",") : PROTECTED).join(", ")}${own ? "" : " (the default list)"}`);
    return 0;
  }
  throw new UsageError("usage: project <ensure|list|protect> [--dir <path>] [--branches a,b,c | --default]");
}

async function cmdAdd(args) {
  const ticket = readJson(option(args, "--file"));
  const dir = option(args, "--dir");
  const problems = validateTicket(ticket, { repo: isRepo(projectOf(dir).dir) });
  if (problems.length) throw new Refused(problems.join("\n"));
  const db = await openDb();
  const project = ensureProject(db, dir);
  const { title, status = "ready", ...data } = ticket;
  if (data.branch) data.type = data.branch.split("/")[0];
  const twin = branchTwin(db, project.key, data.branch);
  if (twin) throw new Refused(`ticket ${twin.key} is already open on the same branch (${data.branch}); one branch carries one open ticket, so finish that one or agree on another branch`);
  // "follows" is the number of the earlier ticket in the same project; a ticket only continues work in its own project.
  let follows = null;
  if (data.follows !== undefined) {
    const earlier = db.prepare("SELECT id FROM tickets WHERE project = ? AND number = ?").get(project.key, data.follows);
    if (!earlier) throw new Refused(`"follows" points at ${project.key}-${data.follows}, which does not exist`);
    follows = earlier.id;
  }
  const stamp = now();
  data.decisions = (data.decisions || []).map((d) => (isPending(d) ? d : { ...d, decided_at: stamp }));
  data.history = [{ at: stamp, to: status }];
  const c = counts(data);
  // Taking the next number and inserting happen under one write lock, so two sessions cannot get the same number.
  db.exec("BEGIN IMMEDIATE");
  let number;
  try {
    number = db.prepare("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM tickets WHERE project = ?").get(project.key).n;
    const result = db.prepare("INSERT INTO tickets (project, number, title, status, unanswered, unseen, follows, branch, type, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(project.key, number, title.trim(), status, c.unanswered, c.unseen, follows, data.branch ?? null, data.type ?? null, JSON.stringify(data), stamp, stamp);
    db.prepare("INSERT INTO tickets_fts (rowid, title, body) VALUES (?, ?, ?)").run(Number(result.lastInsertRowid), title, searchable(data));
    recordSession(db, Number(result.lastInsertRowid));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (project.created) console.log(`created project: ${project.grp}/${project.name}`);
  console.log(`added ${project.key}-${number} to ${project.grp}/${project.name}: ${title.trim()}`);
  return 0;
}

/** An idea becomes agreed work: the criteria, sources and the owner's approval are added in one step. */
async function cmdApprove(args) {
  const patch = readJson(option(args, "--file"));
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  if (ticket.status !== "idea") throw new Refused(`${ticket.key} is "${ticket.status}", not an idea; only an idea is approved`);
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new Refused("the approval must be a JSON object");
  const stamp = now();
  const { decisions: added = [], title, status, ...fields } = patch;
  const merged = { ...ticket, ...fields, status: "ready", decisions: [...(ticket.decisions || []), ...(Array.isArray(added) ? added : [])] };
  const problems = validateTicket(merged, { repo: isRepo(ticket.dir) });
  if (problems.length) throw new Refused(problems.join("\n"));
  if (merged.branch) merged.type = merged.branch.split("/")[0];
  const twin = branchTwin(db, ticket.project, merged.branch, ticket.id);
  if (twin) throw new Refused(`ticket ${twin.key} is already open on the same branch (${merged.branch}); one branch carries one open ticket`);
  merged.decisions = merged.decisions.map((d) => (isPending(d) || d.decided_at ? d : { ...d, decided_at: stamp }));
  merged.history = [...(ticket.history || []), { at: stamp, from: "idea", to: "ready", words: merged.approved_by === "user" ? merged.user_words : merged.authority }];
  save(db, merged);
  console.log(`${ticket.key} approved: now ready`);
  return 0;
}

async function cmdDecide(args) {
  const decision = readJson(option(args, "--file"));
  const answers = option(args, "--answers");
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const problems = [];
  findCredentials(decision, "", problems);
  validateDecision(decision, "decision", problems);
  if (answers && isPending(decision)) problems.push("--answers needs a decision that has been made, not another open question");
  if (problems.length) throw new Refused(problems.join("\n"));
  const stored = isPending(decision) ? decision : { ...decision, decided_at: now() };
  ticket.decisions = ticket.decisions || [];
  let index;
  if (answers) {
    index = decisionIndex(ticket, answers);
    if (!isPending(ticket.decisions[index])) throw new Refused(`K${index + 1} on ticket ${ticket.key} is already decided; add a new decision instead of rewriting an old one`);
    ticket.decisions[index] = stored;
  } else {
    index = ticket.decisions.push(stored) - 1;
  }
  save(db, ticket);
  console.log(`${ticket.key} K${index + 1}: ${isPending(stored) ? "waiting for the owner's answer" : `decided by the ${stored.decided_by === "agent" ? "agent" : "owner"}`}`);
  return 0;
}

async function cmdSource(args) {
  const source = readJson(option(args, "--file"));
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const problems = [];
  findCredentials(source, "", problems);
  validateSource(source, "source", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  ticket.sources = ticket.sources || [];
  const index = ticket.sources.push(source);
  save(db, ticket);
  console.log(`${ticket.key} E${index}: source added`);
  return 0;
}

/** A claim found to be a guess while the work is under way. */
async function cmdUnverified(args) {
  const item = readJson(option(args, "--file"));
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const problems = [];
  findCredentials(item, "", problems);
  validateGuess(item, "the entry", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  ticket.unverified = ticket.unverified || [];
  const index = ticket.unverified.push({ claim: item.claim, check: item.check });
  save(db, ticket);
  console.log(`${ticket.key} U${index}: recorded as not yet verified`);
  return 0;
}

/** The guess has been checked: what was found is written next to it. A result is recorded once, like a decision. */
async function cmdVerify(args) {
  const result = option(args, "--result");
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const match = /^U?(\d+)$/i.exec(args[1] || "");
  const item = match ? ticket.unverified?.[Number(match[1]) - 1] : undefined;
  if (!item) throw new UsageError(`ticket ${ticket.key} has no entry ${args[1] || "(none given)"} under "not yet verified"; it has ${ticket.unverified?.length || 0}`);
  if (isText(item.result)) throw new Refused(`U${match[1]} on ticket ${ticket.key} was already checked on ${item.checked_at.slice(0, 10)}`);
  if (words(result) < 3) throw new Refused("--result must say what was found when the claim was checked, in a full sentence");
  const problems = [];
  findCredentials({ result }, "", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  item.result = result.trim();
  item.checked_at = now();
  save(db, ticket);
  console.log(`${ticket.key} U${match[1]}: checked`);
  return 0;
}

async function cmdLink(args) {
  const item = { label: option(args, "--label"), target: option(args, "--target") };
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const problems = [];
  findCredentials(item, "", problems);
  validateLink(item, "the link", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  ticket.links = ticket.links || [];
  const index = ticket.links.push({ label: item.label.trim(), target: item.target.trim() });
  save(db, ticket);
  console.log(`${ticket.key} L${index}: link added`);
  return 0;
}

async function cmdReview(args) {
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const index = decisionIndex(ticket, args[1]);
  const decision = ticket.decisions[index];
  if (decision.decided_by !== "agent") throw new Refused(`K${index + 1} on ticket ${ticket.key} was ${isPending(decision) ? "not decided yet" : "decided by the owner"}; only decisions made by the agent are reviewed`);
  decision.reviewed = true;
  save(db, ticket);
  console.log(`${ticket.key} K${index + 1} marked as seen by the owner`);
  return 0;
}

/**
 * The commit a ticket points at when it is handed over for checking. A sentence saying "tested" proves nothing,
 * so the repository is asked: the commit exists, was made after the ticket, sits on the ticket's branch,
 * and nothing tracked is left uncommitted. Returns the full hash.
 */
function checkedCommit(ticket, ref) {
  if (!isText(ref)) throw new Refused(`${ticket.key} is tied to branch ${ticket.branch}, so "review" needs --commit: the commit that holds the finished work`);
  const resolved = git(ticket.dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!resolved.ok || !resolved.out) throw new Refused(`${ref} is not a commit in ${ticket.dir}`);
  const hash = resolved.out;
  const committed = Number(git(ticket.dir, ["show", "-s", "--format=%ct", hash]).out);
  if (!(committed * 1000 >= Date.parse(ticket.created_at))) throw new Refused(`commit ${hash.slice(0, 10)} was made before the ticket was created, so it cannot be this ticket's work`);
  if (!git(ticket.dir, ["merge-base", "--is-ancestor", hash, ticket.branch]).ok) throw new Refused(`commit ${hash.slice(0, 10)} is not on ${ticket.branch}`);
  const dirty = git(ticket.dir, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty.out) throw new Refused(`there are uncommitted changes in ${ticket.dir}; commit them first:\n${dirty.out}`);
  return hash;
}

/**
 * Accepted is not the same as merged. Once the work is on an integration branch that fact is recorded in the
 * ticket's history, after asking the repository: the branch exists and holds the commit the ticket was handed over with.
 * It is not a status, so a ticket can be merged into develop and later into main.
 */
async function cmdMerged(args) {
  const into = option(args, "--into");
  if (!args[0] || !isText(into)) throw new UsageError("usage: merged <id> --into <branch>");
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  if (!ticket.branch) throw new Refused(`${ticket.key} has no branch (its project folder is not a git repository), so there is no merge to record`);
  if (!["review", "done"].includes(ticket.status)) throw new Refused(`${ticket.key} is "${ticket.status}"; a merge is recorded for work that is in review or done`);
  if (!isText(ticket.commit)) throw new Refused(`${ticket.key} carries no commit; it reaches review with --commit first`);
  if (mergedInto(ticket).includes(into)) throw new Refused(`${ticket.key} is already recorded as merged into ${into}`);
  if (!git(ticket.dir, ["rev-parse", "--verify", "--quiet", `${into}^{commit}`]).ok) throw new Refused(`there is no branch ${into} in ${ticket.dir}`);
  if (!git(ticket.dir, ["merge-base", "--is-ancestor", ticket.commit, into]).ok) throw new Refused(`commit ${ticket.commit.slice(0, 10)} of ticket ${ticket.key} is not on ${into}; merge it first`);
  ticket.history = [...(ticket.history || []), { at: now(), merged: into, commit: ticket.commit }];
  save(db, ticket);
  console.log(`${ticket.key}: merged into ${into}`);
  return 0;
}

/** A progress note: where the work stands and what comes next. It moves nothing; it is for the next session. */
async function cmdNote(args) {
  const text = option(args, "--text");
  if (!args[0]) throw new UsageError("usage: note <id> --text <where the work stands and what comes next>");
  if (words(text) < 5) throw new Refused("--text must say where the work stands and what comes next, in a full sentence");
  const problems = [];
  findCredentials({ text }, "", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  ticket.history = [...(ticket.history || []), { at: now(), note: text.trim() }];
  save(db, ticket);
  console.log(`${ticket.key}: note added`);
  return 0;
}

/* ---------- commit guard ---------- */

/** Where a repository keeps its hooks, and whether that place is shared with the team through the working tree. */
function hooksOf(dir) {
  if (!isRepo(dir)) throw new Refused(`${dir} is not a git repository, so there are no commits to guard`);
  const top = git(dir, ["rev-parse", "--show-toplevel"]).out;
  const gitDir = path.resolve(top, git(dir, ["rev-parse", "--git-dir"]).out);
  const configured = git(dir, ["config", "--get", "core.hooksPath"]).out;
  const hooks = path.resolve(top, git(dir, ["rev-parse", "--git-path", "hooks"]).out);
  const inside = (parent, child) => { const rel = path.relative(parent, child); return !rel.startsWith("..") && !path.isAbsolute(rel); };
  return { hooks, configured, shared: Boolean(configured) && inside(path.resolve(top), hooks) && !inside(gitDir, hooks) };
}

// The two guards. Each is one hook file; an earlier hook of the same name can be kept and run first.
const GUARDS = [
  { hook: "pre-commit", mark: GUARD_MARK, what: "commit guard" },
  { hook: "pre-push", mark: "board-tools push guard", what: "push guard" },
];
const chainedName = (hook) => (hook === "pre-commit" ? CHAINED : `${hook}.before-board`);

function guardScript(hook) {
  const tool = fileURLToPath(import.meta.url).replace(/\\/g, "/");
  const head = (mark, purpose) => `#!/bin/sh
# ${mark}: ${purpose}
# Installed by "board-tools hook install"; remove it with "board-tools hook remove".
hooks_dir=$(dirname "$0")
`;
  if (hook === "pre-push") {
    // git feeds the refs being pushed on stdin; an earlier hook would consume them, so they are kept and replayed.
    return `${head("board-tools push guard", "refuses a direct push to an integration branch; those are reached through a pull request.")}refs=$(cat)
if [ -f "$hooks_dir/${chainedName(hook)}" ]; then
  printf '%s\\n' "$refs" | "$hooks_dir/${chainedName(hook)}" "$@" || exit $?
fi
# There is no skip switch: an urgent fix goes through a hotfix branch and a pull request like any other.
if ! command -v node >/dev/null 2>&1; then
  echo "board guard: node was not found, so the push was not checked; push allowed" >&2
  exit 0
fi
printf '%s\\n' "$refs" | node --no-warnings "${tool}" hook check-push --dir "$(git rev-parse --show-toplevel)"
code=$?
[ "$code" -eq 1 ] && exit 1
[ "$code" -ne 0 ] && echo "board guard: the push could not be checked; push allowed" >&2
exit 0
`;
  }
  return `${head(GUARD_MARK, "refuses a commit on a work branch that has no ticket in progress.")}if [ -f "$hooks_dir/${CHAINED}" ]; then
  "$hooks_dir/${CHAINED}" "$@" || exit $?
fi
# The owner working alone can set BOARD_SKIP=1. Agents may not.
[ -n "$BOARD_SKIP" ] && exit 0
if ! command -v node >/dev/null 2>&1; then
  echo "board guard: node was not found, so the board was not checked; commit allowed" >&2
  exit 0
fi
node --no-warnings "${tool}" hook check --dir "$(git rev-parse --show-toplevel)"
code=$?
[ "$code" -eq 1 ] && exit 1
[ "$code" -ne 0 ] && echo "board guard: the board could not be checked; commit allowed" >&2
exit 0
`;
}

/** The integration branches of a project: its own list when one was set, the standard one otherwise. Never throws. */
async function protectedBranches(dir) {
  try {
    const db = await openDb();
    const row = db.prepare("SELECT protected FROM projects WHERE key = ?").get(projectOf(dir).key);
    if (row && isText(row.protected)) return { list: row.protected.split(","), own: true };
  } catch { /* a board that cannot be read must not unprotect the branches: fall through to the standard list */ }
  return { list: PROTECTED, own: false };
}

async function cmdHook(args) {
  const [action] = args.splice(0, 1);
  const dir = path.resolve(option(args, "--dir") || process.cwd());

  if (action === "check") {
    // Exit 0 lets the commit through, 1 refuses it, 2 means the board could not be asked (the guard then lets it through).
    try {
      const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).out;
      if (!branch || UNGUARDED.includes(branch)) return 0;
      const gitDir = path.resolve(dir, git(dir, ["rev-parse", "--git-dir"]).out);
      if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) return 0;
      const project = projectOf(dir).key;
      const db = await openDb();
      if (db.prepare("SELECT id FROM tickets WHERE project = ? AND branch = ? AND status IN ('doing', 'review')").get(project, branch)) return 0;
      const waiting = db.prepare("SELECT project || '-' || number AS key FROM tickets WHERE project = ? AND branch = ? AND status = 'ready'").get(project, branch);
      console.error(`board guard: no ticket in progress for branch ${branch} in project ${project}.`);
      console.error(waiting
        ? `  Ticket ${waiting.key} is ready but not started: board-tools set ${waiting.key} --status doing`
        : "  Record the approved work first (board-tools add), then start it (board-tools set <id> --status doing).");
      return 1;
    } catch (error) {
      console.error(`board guard: ${error.message}`);
      return 2;
    }
  }

  if (action === "check-push") {
    // git gives one line per ref on stdin: <local ref> <local object> <remote ref> <remote object>.
    // Exit 0 lets the push through, 1 refuses it, 2 means it could not be checked (the guard then lets it through).
    try {
      const lines = fs.readFileSync(0, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
      const targets = lines.map((l) => l.split(/\s+/)[2] || "").filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice("refs/heads/".length));
      const guarded = await protectedBranches(dir);
      const hit = [...new Set(targets.filter((branch) => guarded.list.includes(branch)))];
      if (!hit.length) return 0;
      console.error(`board guard: ${hit.join(", ")} ${hit.length > 1 ? "are integration branches" : "is an integration branch"} of this project and ${hit.length > 1 ? "are" : "is"} not pushed to directly.`);
      console.error("  Push your work branch and open a pull request into it instead.");
      console.error(`  Protected here: ${guarded.list.join(", ")}${guarded.own ? "" : " (the default list; change it with: board-tools project protect --branches ...)"}`);
      return 1;
    } catch (error) {
      console.error(`board guard: ${error.message}`);
      return 2;
    }
  }

  if (action === "install") {
    const existing = option(args, "--existing");
    if (existing !== undefined && !["chain", "replace", "skip"].includes(existing)) throw new UsageError("--existing must be chain, replace or skip");
    const where = hooksOf(dir);
    if (where.shared) {
      // Hooks kept in the working tree (core.hooksPath pointing inside it) are committed and reach the whole team.
      throw new Refused(`this repository keeps its hooks in ${where.hooks} (core.hooksPath = ${where.configured}), inside the working tree, where they are shared with everyone who clones it; the guard is not installed there. This project stays unguarded.`);
    }
    // Look at both hook files before touching either, so a refusal never leaves one guard installed and the other not.
    const foreign = GUARDS.filter((g) => { const file = path.join(where.hooks, g.hook); return fs.existsSync(file) && !fs.readFileSync(file, "utf8").includes(g.mark); });
    if (foreign.length && existing === undefined) {
      throw new Refused(`${foreign.map((g) => path.join(where.hooks, g.hook)).join(" and ")} already hold${foreign.length > 1 ? "" : "s"} another hook. Choose what happens to ${foreign.length > 1 ? "them" : "it"}:\n--existing chain    keep it; it runs first, then the guard\n--existing replace  the guard takes its place; the old hook is kept as a backup beside it\n--existing skip     leave this project unguarded`);
    }
    if (foreign.length && existing === "skip") { console.log(`left alone: ${foreign.map((g) => g.hook).join(", ")} (this project is not guarded)`); return 0; }
    if (existing === "chain") {
      const taken = foreign.map((g) => path.join(where.hooks, chainedName(g.hook))).filter((file) => fs.existsSync(file));
      if (taken.length) throw new Refused(`${taken.join(", ")} already exists; remove the earlier guard first with "hook remove"`);
    }
    fs.mkdirSync(where.hooks, { recursive: true });
    for (const g of GUARDS) {
      const file = path.join(where.hooks, g.hook);
      if (foreign.includes(g)) {
        fs.renameSync(file, path.join(where.hooks, existing === "chain" ? chainedName(g.hook) : `${g.hook}.backup-${now().slice(0, 19).replace(/[-:T]/g, "")}`));
      }
      fs.writeFileSync(file, guardScript(g.hook), { mode: 0o755 });
      console.log(`${g.what} installed: ${file}`);
    }
    return 0;
  }

  if (action === "remove") {
    const where = hooksOf(dir);
    let removed = 0;
    for (const g of GUARDS) {
      const file = path.join(where.hooks, g.hook);
      if (!fs.existsSync(file) || !fs.readFileSync(file, "utf8").includes(g.mark)) continue;
      fs.rmSync(file);
      const chained = path.join(where.hooks, chainedName(g.hook));
      if (fs.existsSync(chained)) fs.renameSync(chained, file);
      console.log(`${g.what} removed: ${file}`);
      removed++;
    }
    if (!removed) console.log("no guard installed here");
    return 0;
  }

  throw new UsageError("usage: hook <install|check|check-push|remove> [--dir <path>] [--existing chain|replace|skip]");
}

async function cmdSet(args) {
  const status = option(args, "--status");
  const evidence = option(args, "--evidence");
  const reason = option(args, "--reason");
  const said = option(args, "--words");
  const commitRef = option(args, "--commit");
  if (!args[0] || !status) throw new UsageError("usage: set <id> --status <status> [--evidence <text>] [--commit <hash>] [--reason <text>] [--words <the owner's sentence>]");
  if (!STATUSES.includes(status)) throw new Refused(`status must be one of ${STATUSES.join(", ")}`);
  const db = await openDb();
  const ticket = getTicket(db, args[0]);
  const from = ticket.status;
  if (from === status) throw new Refused(`${ticket.key} is already ${status}`);
  if (status === "idea") throw new Refused("a ticket cannot go back to being an idea");
  if (from === "idea" && status !== "cancelled") throw new Refused('an idea becomes work through "approve", which records the acceptance criteria, sources and the owner\'s approval');
  const step = { at: now(), from, to: status };
  if (status === "doing" && from === "ready" && ticket.branch) {
    // Work on a ticket happens on its branch, so the start is checked against the repository itself.
    const current = git(ticket.dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!current.ok) throw new Refused(`cannot read the current branch of ${ticket.dir}: ${current.err || "git failed"}`);
    if (current.out !== ticket.branch) throw new Refused(`${ticket.key} belongs to branch ${ticket.branch}, but the repository is on ${current.out}; switch to ${ticket.branch} before starting`);
  }
  if (status === "review") {
    // The agent's side of "done": there is something to point at.
    if (!isText(evidence)) throw new Refused('status "review" needs --evidence: the command and result, or swipe report, that shows the work is done');
    // Work cannot be handed over while it still rests on a guess.
    const open = (ticket.unverified || []).map((u, index) => (isText(u.result) ? "" : `U${index + 1}`)).filter(Boolean);
    if (open.length) throw new Refused(`${open.join(", ")} on ticket ${ticket.key} ${open.length > 1 ? "are" : "is"} not yet verified; check ${open.length > 1 ? "them" : "it"} and record what was found with "verify" before handing the work over`);
    if (ticket.branch) step.commit = checkedCommit(ticket, commitRef);
  } else if (status === "done") {
    // The owner's side of "done": the evidence exists and the owner accepted it.
    if (!isText(evidence) && !isText(ticket.evidence)) throw new Refused('status "done" needs --evidence, or a ticket that already carries evidence from "review"');
    if (!isText(said)) throw new Refused('status "done" needs --words: the owner\'s acceptance, verbatim');
  } else if (status === "doing" && (from === "review" || from === "done")) {
    // Sent back: the agreed criteria were not met. Changed criteria are a new ticket with "follows".
    if (!isText(reason) || !isText(said)) throw new Refused("sending a ticket back needs --reason (what is still missing) and --words (the owner's sentence, verbatim)");
    step.returned = true;
  } else if (status === "cancelled" && !isText(reason)) {
    throw new Refused('status "cancelled" needs --reason');
  }
  if (step.commit) ticket.commit = step.commit;
  if (isText(evidence)) { ticket.evidence = evidence.trim(); ticket.finished_at = step.at; step.evidence = ticket.evidence; }
  if (isText(reason)) step.reason = reason.trim();
  if (isText(said)) step.words = said.trim();
  const problems = [];
  findCredentials(step, "", problems);
  if (problems.length) throw new Refused(problems.join("\n"));
  ticket.status = status;
  ticket.history = [...(ticket.history || []), step];
  save(db, ticket);
  console.log(`${ticket.key} is now ${status}${step.returned ? " (sent back)" : ""}`);
  return 0;
}

async function cmdList(args) {
  const db = await openDb();
  const filters = [];
  const values = [];
  for (const [name, column] of [["--project", "t.project"], ["--group", "p.grp"], ["--status", "t.status"], ["--type", "t.type"]]) {
    const value = option(args, name);
    if (value === undefined) continue;
    filters.push(`${column} = ?`);
    values.push(name === "--project" ? projectKey(db, value) : name === "--group" ? kebab(value) : value);
  }
  // Stored stamps start with the owner's local date, so a date range is a comparison on that prefix.
  for (const [name, column, operator] of [["--created-from", "created_at", ">="], ["--created-to", "created_at", "<="], ["--updated-from", "updated_at", ">="], ["--updated-to", "updated_at", "<="]]) {
    const value = option(args, name);
    if (value === undefined) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new UsageError(`${name} must be a date as YYYY-MM-DD`);
    filters.push(`substr(t.${column}, 1, 10) ${operator} ?`);
    values.push(value);
  }
  // The same rule as columnOf: an idea waits for the owner only when it asks a question.
  if (flag(args, "--waiting")) filters.push("t.status NOT IN ('done', 'cancelled') AND (t.unanswered > 0 OR t.status = 'review' OR (t.unseen > 0 AND t.status <> 'idea'))");
  const limit = Number(option(args, "--limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError("--limit must be a positive number");
  const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
  const total = db.prepare(`SELECT COUNT(*) AS n FROM tickets t JOIN projects p ON p.key = t.project${where}`).get(...values).n;
  printRows(db.prepare(`${SELECT}${where} ORDER BY t.id DESC LIMIT ?`).all(...values, limit).map(rowToTicket), total);
  return 0;
}

const mergedInto = (t) => (t.history || []).filter((h) => h.merged).map((h) => h.merged);

const historyText = (h) => (h.note ? `${h.at.slice(0, 10)}: note: ${h.note}`
  : h.merged ? `${h.at.slice(0, 10)}: merged into ${h.merged}; commit: ${h.commit}`
  : [`${h.at.slice(0, 10)}: ${h.from ? `${h.from} to ${h.to}` : `recorded as ${h.to}`}${h.returned ? " (sent back)" : ""}`,
    h.reason ? `reason: ${h.reason}` : "", h.evidence ? `evidence: ${h.evidence}` : "", h.commit ? `commit: ${h.commit}` : "", h.words ? `owner's words: "${h.words}"` : ""].filter(Boolean).join("; "));

const byText = (d) => (isPending(d) ? "waiting for the owner" : d.decided_by === "agent" ? `decided by the agent, ${d.reviewed ? "seen" : "not yet seen"} by the owner` : "decided by the owner");

async function cmdShow(args) {
  const db = await openDb();
  const t = getTicket(db, args[0]);
  const out = [`${t.key}  ${t.group}/${t.name}  ${t.status}`, `Title: ${t.title}`, `Created: ${t.created_at}`, `Updated: ${t.updated_at}`];
  const add = (label, value) => { if (isText(value)) out.push("", `${label}:`, value.trim()); };
  const followers = db.prepare("SELECT project || '-' || number AS key FROM tickets WHERE follows = ? ORDER BY number").all(t.id).map((row) => row.key);
  if (t.type) out.push(`Type: ${t.type}`);
  if (t.branch) out.push(`Branch: ${t.branch}`);
  if (mergedInto(t).length) out.push(`Merged into: ${mergedInto(t).join(", ")}`);
  if (t.follows) out.push(`Follows: ${t.project}-${t.follows}`);
  if (followers.length) out.push(`Continued by: ${followers.join(", ")}`);
  add("Summary", t.summary);
  add("Details", t.body);
  out.push("", "Done when:", ...(t.done_when?.length ? t.done_when.map((item) => `- ${item}`) : ["(not set; this ticket is still an idea)"]));
  out.push("", "Decisions:");
  if (!t.decisions?.length) out.push("(none)");
  (t.decisions || []).forEach((d, index) => {
    out.push(`K${index + 1} (${byText(d)}${d.decided_at ? `, ${d.decided_at.slice(0, 10)}` : ""}): ${d.question}`);
    if (isPending(d)) return;
    out.push(`  Chosen: ${d.chosen}`, `  Reason: ${d.reason}`, ...d.rejected.map((r) => `  Rejected: ${r.option}: ${r.reason}`));
    out.push(d.decided_by === "agent" ? `  Owner's sentence the agent relied on: "${d.authority}"` : `  Owner's words: "${d.user_words}"`);
  });
  if (t.out_of_scope?.length) out.push("", "Out of scope:", ...t.out_of_scope.map((item) => `- ${item}`));
  if (t.unverified?.length) {
    out.push("", "Not yet verified:");
    t.unverified.forEach((u, index) => {
      out.push(`U${index + 1} (${isText(u.result) ? `checked ${u.checked_at.slice(0, 10)}` : "open"}): ${u.claim}`);
      out.push(isText(u.result) ? `  Found: ${u.result}` : `  How to check: ${u.check}`);
    });
  }
  if (t.links?.length) out.push("", "Links:", ...t.links.map((l, index) => `L${index + 1}: ${l.label} | ${l.target}`));
  // The conversations that worked on it, latest first, with the command that picks each one up again (aether-board-3).
  const sessions = sessionsOf(db, t.id).sort((a, b) => (a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0));
  if (sessions.length) out.push("", "Claude sessions:", ...sessions.map((s, index) => `S${index + 1}: ${s.id} (last wrote ${day(s.last_at)}) | claude --resume ${s.id}`));
  out.push("", "Sources:", ...(t.sources?.length ? t.sources.map((s, index) => `E${index + 1}: ${s.claim} | ${s.source}${isText(s.status) ? ` | ${s.status}` : ""}`) : ["(none)"]));
  if (t.approved_by) out.push("", t.approved_by === "agent" ? `Opened by the agent, relying on: "${t.authority}"` : `Approved by the owner: "${t.user_words}"`);
  add("Evidence", t.evidence ? `${t.evidence} (${t.finished_at})` : "");
  out.push("", "History:", ...(t.history || []).map(historyText));
  console.log(out.join("\n"));
  return 0;
}

async function cmdSearch(args) {
  const project = option(args, "--project");
  const text = args.join(" ").trim();
  if (!text) throw new UsageError("usage: search <words> [--project p]");
  const db = await openDb();
  const scope = project ? " AND t.project = ?" : "";
  const params = project ? [projectKey(db, project)] : [];
  let rows;
  try {
    rows = db.prepare(`${SELECT} JOIN tickets_fts f ON f.rowid = t.id WHERE tickets_fts MATCH ?${scope} ORDER BY t.id DESC LIMIT 20`).all(`"${text.replace(/"/g, '""')}"`, ...params);
  } catch {
    rows = [];
  }
  printRows(rows.map(rowToTicket), rows.length);
  return 0;
}

async function cmdExport(args) {
  const project = option(args, "--project");
  const db = await openDb();
  const rows = project ? db.prepare(`${SELECT} WHERE t.project = ? ORDER BY t.number`).all(projectKey(db, project)) : db.prepare(`${SELECT} ORDER BY t.project, t.number`).all();
  console.log(JSON.stringify({ exported_at: now(), tickets: rows.map((row) => ({ ...rowToTicket(row), sessions: sessionsOf(db, row.id) })) }, null, 2));
  return 0;
}

/* ---------- pages ---------- */

// Text from the board goes into HTML as text. Two extra guards keep an owner's sentence from tripping the
// document checker: it rejects template braces and the words it treats as unfinished-work markers.
const esc = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  .replace(/\{\{/g, "{&#8203;{")
  .replace(/\b(T)(ODO)\b|\b(T)(BD)\b|\b(F)(IXME)\b/g, (m, a, b, c, d, e, f) => `${a || c || e}&#8203;${b || d || f}`)
  .replace(/(lorem) (ipsum)/gi, "$1&#8203; $2");

// WCAG 2.2 3.1.2: the page is English (the tool's words), while what the owner and the agent write is Indonesian
// (AGENTS.md section 7), so every such passage carries its own language for screen readers.
const CONTENT_LANG = "id";
const say = (value) => `<span lang="${CONTENT_LANG}">${esc(value)}</span>`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => iso.slice(0, 10);
const showDate = (iso) => { const [y, m, d] = day(iso).split("-").map(Number); return `${d} ${MONTHS[m - 1]} ${y}`; };

// The board is an app-like set of pages, not a long document: no table of contents, one column,
// cards that are links, and a board that scrolls sideways. Everything else comes from the shared doc-style.
const PAGE_STYLE = `<style id="page-style">
  .wrap { grid-template-columns: minmax(0, 1fr); }
  /* The board wants the width of the screen; a ticket reads best at the width of its text. */
  body.view-board .wrap { max-width: 1840px; height: 100vh; height: 100dvh; padding-bottom: 16px; grid-template-rows: minmax(0, 1fr); }
  /* On the board the header is a plain bar that holds only the title: filters, sort and theme are set from the command
     menu (gemini-config-20, option A). The filter row stays in the page as the filter engine the menu drives, unseen,
     and the theme switch stays for the theme script the menu clicks. A ticket page keeps the header card. */
  body.view-board .wrap > main { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); row-gap: 16px; min-height: 0; }
  body.view-board header.doc { display: flex; align-items: center; padding: 0; border: 0; border-radius: 0; background: none; }
  /* Out of the grid: with display: contents its slot became a row of its own and pushed an empty board down (2026-11-12). */
  body.view-board #filters { position: absolute; width: 0; height: 0; overflow: hidden; }
  main .filters, header.doc .theme-switch { display: none; }
  body.view-board #board { align-self: stretch; margin-top: 0; }
  body.view-board #board, body.view-board #board > [data-slot] { min-height: 0; display: flex; flex-direction: column; }
  body.view-board #board > [data-slot] { flex: 1 1 auto; }
  /* Room under the content for the floating Commands button, so it never covers the end of a ticket. */
  body.view-ticket .wrap { max-width: 940px; padding-bottom: 120px; }
  html { scroll-padding-bottom: 96px; }
  nav.toc, .toc-mobile { display: none; }
  header.doc h1 { margin-bottom: 0; }
  header.doc .meta { margin: 12px 0 0; }
  @media print { header.doc .theme-switch { display: none; } }
  .sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  /* The title takes focus when a ticket opens so the change is announced; it is not a control, so no ring. */
  header.doc h1[tabindex]:focus { outline: none; }
  section.bare { margin-top: 20px; }
  section.bare + section.bare { margin-top: 28px; }
  #decisions .stack { gap: 16px; }
  #decisions .card > p { margin: 10px 0 0; }
  #decisions .card > ul { margin: 6px 0 0; }
  #decisions .card > blockquote { margin: 14px 0 0; }
  section.bare > h2 { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  /* One gap for all five controls, so Created and Updated do not sit closer together than their neighbours. */
  .filters { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
  .filters .chips { margin: 0; flex-wrap: nowrap; gap: 12px; }
  /* WCAG 2.2 1.4.11: the border is what marks the box as an input, so it needs 3:1; --line-strong measured 1.34:1. */
  .filters input[type="search"] { font: 500 15px var(--body); color: var(--ink); background: var(--surface); border: 1px solid var(--muted); border-radius: 999px; padding: 9px 16px; min-height: 40px; }
  .filters input[type="search"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .title-search { flex: 1 1 220px; max-width: 360px; min-width: 0; }
  .picker-panel.narrow { width: min(220px, 86vw); }
  .picker-panel.narrow ul { margin: 0; }
  .picker > button::after { content: "\\25BE"; margin-left: 8px; }
  .more { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0 0; }
  .more .chip { font-size: 13px; }
  .picker-panel { position: fixed; z-index: 5; width: min(320px, 86vw); background: var(--surface); border: 1px solid var(--line-strong); border-radius: 16px; padding: 10px; box-shadow: 0 12px 32px rgb(0 0 0 / .18); }
  .picker-panel input[type="search"] { width: 100%; }
  .picker-panel ul { list-style: none; margin: 8px 0 0; padding: 0; max-height: 280px; overflow-y: auto; }
  .picker-panel [role="option"] { display: block; width: 100%; text-align: left; border: 0; background: none; color: inherit; font: 500 15px var(--body); padding: 9px 12px; border-radius: 10px; cursor: pointer; }
  .picker-panel [role="option"]:hover, .picker-panel [role="option"]:focus-visible { background: var(--accent-soft); outline: none; }
  .picker-panel [role="option"][aria-selected="true"] { font-weight: 700; color: var(--accent); }
  /* When the controls do not fit, the row stays one row and scrolls sideways, like the board under it. */
  @media (max-width: 1000px) {
    /* The padding leaves room for a focus ring, which a scrolling row would otherwise cut off at its edges. */
    .filters { flex-wrap: nowrap; overflow-x: auto; padding: 4px 4px 8px; margin: -4px -4px 0; }
    .filters > * { flex: none; }
    .filters .chip { white-space: nowrap; }
    .title-search { width: 220px; max-width: none; }
  }
  /* The board page itself does not scroll: the board takes what is left of the screen and scrolls in both
     directions inside its own box, with the column headings pinned to its top while the cards move under them. */
  /* The padding keeps a card scrolled into view by focus clear of the sticky column heading (WCAG 2.2 2.4.11/2.4.12). */
  .board { overflow: auto; flex: 1 1 auto; min-height: 0; scroll-snap-type: x proximity; scroll-padding-top: 56px; scroll-padding-bottom: 96px; }
  /* The lanes are as tall as the longest column, so a short column's heading stays pinned as long as a long one's. */
  /* The bottom padding lets the last card of any column scroll clear of the floating Commands button. */
  .lanes { display: flex; gap: 16px; align-items: stretch; width: max-content; min-height: 100%; padding-bottom: 96px; }
  .lanes > div { flex: 0 0 min(300px, 82vw); scroll-snap-align: start; }
  .board h3 { position: sticky; top: 0; z-index: 2; background: var(--canvas); margin: 0; padding: 4px 0 14px; display: flex; align-items: center; gap: 8px; }
  .board .stack { margin: 0; }
  a.ticket { display: block; color: inherit; text-decoration: none; padding: 18px; }
  a.ticket:hover, a.ticket:focus-visible { border-color: var(--accent); }
  a.ticket h4 { margin: 0; line-height: 1.4; }
  a.ticket .pills { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 0; }
  a.ticket .pill { white-space: normal; vertical-align: 0; }
  a.ticket .dates { color: var(--muted); font-size: 13px; margin: 12px 0 0; }
  .column-empty { color: var(--muted); font-size: 14px; }
  dialog.range { border: 1px solid var(--line); border-radius: 20px; background: var(--surface); color: var(--ink); padding: 24px; width: min(700px, calc(100vw - 2rem)); }
  dialog.range::backdrop { background: rgb(0 0 0 / .45); }
  /* The command menu sits high on the screen like a search box; the chosen option uses the pressed-chip colours. */
  dialog.palette { border: 1px solid var(--line); border-radius: 20px; background: var(--surface); color: var(--ink); padding: 12px; width: min(560px, calc(100vw - 2rem)); margin-top: 12vh; }
  dialog.palette::backdrop { background: rgb(0 0 0 / .45); }
  dialog.recap { border: 1px solid var(--line); border-radius: 20px; background: var(--surface); color: var(--ink); padding: 20px; width: min(640px, calc(100vw - 2rem)); box-sizing: border-box; }
  dialog.recap::backdrop { background: rgb(0 0 0 / .45); }
  dialog.recap h3 { margin: 0 0 12px; }
  dialog.recap textarea { display: block; width: 100%; box-sizing: border-box; font: 14px/1.5 var(--mono); color: var(--ink); background: var(--canvas); border: 1px solid var(--muted); border-radius: 12px; padding: 12px; resize: vertical; }
  dialog.recap textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  dialog.recap .recap-foot { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: flex-end; margin-top: 12px; }
  dialog.recap .recap-foot span { margin-right: auto; color: var(--muted); }
  dialog.recap button { min-height: 44px; }
  dialog.palette input { width: 100%; box-sizing: border-box; font: 500 16px var(--body); color: var(--ink); background: var(--canvas); border: 1px solid var(--muted); border-radius: 12px; padding: 12px 14px; }
  dialog.palette input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  dialog.palette ul { list-style: none; margin: 10px 0 0; padding: 0; max-height: min(360px, 50vh); overflow-y: auto; }
  dialog.palette [role="option"] { padding: 10px 12px; border-radius: 10px; cursor: pointer; font: 500 15px var(--body); }
  dialog.palette [role="option"][aria-selected="true"] { background: var(--accent); color: var(--on-accent); }
  dialog.palette .column-empty { margin: 10px 12px; }
  .palette-key { font: 600 13px var(--mono); }
  .palette-help { margin: 10px 4px 2px; color: var(--muted); font-size: 13px; }
  .palette-help kbd { font: 600 12px var(--mono); border: 1px solid var(--line-strong); border-radius: 6px; padding: 0 5px; }
  .palette-heading { margin: 12px 12px 0; font: 700 12px var(--mono); color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
  .palette-current { margin-left: 10px; font: 600 11px var(--mono); text-transform: uppercase; }
  /* The one way into the command menu on every page; its colours are the pressed-chip colours. */
  .fab { position: fixed; right: 20px; bottom: 20px; z-index: 6; display: inline-flex; align-items: center; justify-content: center; width: 56px; height: 56px; padding: 0; border: 0; border-radius: 50%; background: var(--accent); color: var(--on-accent); font: 700 24px var(--mono); box-shadow: 0 10px 28px rgb(0 0 0 / .28); cursor: pointer; }
  .fab:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
  @media print { .fab { display: none; } }
  /* The dialog keeps one rhythm: 12px between buttons, 20px between its four blocks. */
  .range-row { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin: 0 0 20px; }
  .range-row h3 { margin: 0; }
  .range-row.foot { margin: 20px 0 0; padding-top: 20px; border-top: 1px solid var(--line); }
  .range-row > span { display: flex; gap: 12px; }
  dialog.range .chips { margin: 0 0 20px; gap: 12px; }
  .range-months { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px; }
  .range-months p { margin: 0 0 10px; }
  @media (max-width: 620px) { .range-months { grid-template-columns: minmax(0, 1fr); } }
  .range-months p { text-align: center; font-weight: 600; }
  .range-months th { padding-bottom: 8px; }
  .range-months table { width: 100%; min-width: 0; font-size: 14px; table-layout: fixed; border-collapse: collapse; text-align: center; border: 0; background: none; }
  .range-months th { font-size: 12px; color: var(--muted); padding: 0 0 4px; background: none; border: 0; text-align: center; }
  .range-months td { padding: 0; border: 0; }
  .range-months td button { width: 100%; height: 40px; border: 0; background: none; color: inherit; font: inherit; font-variant-numeric: tabular-nums; cursor: pointer; border-radius: 10px; }
  .range-months td button:hover { background: var(--accent-soft); }
  .range-months td button.in-range { background: var(--accent-soft); border-radius: 0; }
  .range-months td button.edge { background: var(--accent); color: var(--on-accent); font-weight: 700; border-radius: 10px; }
  .range-months td button.today { font-weight: 700; text-decoration: underline; text-underline-offset: 4px; }
</style>`;

// The range picker follows the one in the owner's pentahoot project (resources/js/date-range.js): dates are
// YYYY-MM-DD strings counted with UTC arithmetic, the first click starts a range and the second closes it,
// and the keys follow the W3C APG date grid (arrows, Page Up/Down, Home/End, Enter).
// Runs once, after the view script has put the filter row and the columns into the page.
const PAGE_SCRIPT = `<script id="page-script">
window.__initBoard = function () {
  var bar = document.querySelector("[data-board-filters]");
  if (!bar) return;
  var all = function (selector, root) { return [].slice.call((root || document).querySelectorAll(selector)); };
  var KEY = "board-filters";
  var DAY = 86400000;
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var SHORT = MONTHS.map(function (m) { return m.slice(0, 3); });
  var pad = function (n) { return String(n).padStart(2, "0"); };
  var local = new Date();
  var today = local.getFullYear() + "-" + pad(local.getMonth() + 1) + "-" + pad(local.getDate());

  function toTime(date) { var p = date.split("-").map(Number); return Date.UTC(p[0], p[1] - 1, p[2]); }
  function fromTime(time) { return new Date(time).toISOString().slice(0, 10); }
  function addDays(date, days) { return fromTime(toTime(date) + days * DAY); }
  function addMonths(date, months) {
    var p = date.split("-").map(Number);
    var target = new Date(Date.UTC(p[0], p[1] - 1 + months, 1));
    var last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(p[2], last));
    return fromTime(target.getTime());
  }
  function weekday(date) { return (new Date(toTime(date)).getUTCDay() + 6) % 7; }
  function firstOf(date) { return date.slice(0, 7) + "-01"; }
  function show(date) { var p = date.split("-").map(Number); return p[2] + " " + SHORT[p[1] - 1] + " " + p[0]; }

  var state = { project: "", folders: "", field: "created", from: "", to: "", title: "", sort: "updated", dir: "desc" };
  var searchBox = bar.querySelector("[data-title-search]");
  var sortDir = bar.querySelector("[data-sort-dir]");
  var PAGE = ${PAGE_SIZE};
  var columns = all("[data-column]");
  var limits = [];
  // Arrow keys move between cards while a card has the focus (gemini-config-20): up and down in its column, left and right
  // to the nearest column that has cards, keeping the row or taking that column's last card. Hidden cards are skipped.
  // At an edge the focus stays and the board does not scroll. Tab still reaches every card, and arrows are not printable
  // keys, so WCAG 2.2 2.1.4 does not apply. Up and down also reach the Show more and Show less buttons under a column
  // (owner's revision, 2026-11-12); left and right always land on a card.
  var shownCards = function () { return columns.map(function (col) { return all("a.ticket", col).filter(function (card) { return !card.hidden; }); }); };
  var shownButtons = function (col) { return all("[data-more], [data-less]", col).filter(function (button) { return !button.hidden; }); };
  // Not "MOVES": the date range calendar below declares a var by that name in this same function, and var hoisting lets
  // its later assignment replace this table (found 2026-11-12: ArrowDown on a card then moved nothing).
  var CARD_MOVES = { ArrowDown: [0, 1], ArrowUp: [0, -1], ArrowRight: [1, 0], ArrowLeft: [-1, 0] };
  var boardBox = document.querySelector(".board");
  if (boardBox) boardBox.addEventListener("keydown", function (event) {
    var move = CARD_MOVES[event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    var item = event.target.closest && event.target.closest("a.ticket, [data-more], [data-less]");
    if (!item) return;
    var cols = shownCards();
    var at = -1, row = -1;
    for (var c = 0; c < cols.length && at < 0; c++) {
      var items = cols[c].concat(shownButtons(columns[c]));
      var r = items.indexOf(item);
      if (r >= 0) { at = c; row = r; }
    }
    if (at < 0) return;
    event.preventDefault();
    var target = null;
    if (move[1]) target = cols[at].concat(shownButtons(columns[at]))[row + move[1]] || null;
    else for (var n = at + move[0]; n >= 0 && n < cols.length; n += move[0]) { if (cols[n].length) { target = cols[n][Math.min(row, cols[n].length - 1)]; break; } }
    if (target) target.focus();
  });
  var SORTS = {
    updated: function (card) { return Number(card.getAttribute("data-ut")); },
    created: function (card) { return Number(card.getAttribute("data-ct")); },
    number: function (card) { return card.getAttribute("data-project") + "-" + String(card.getAttribute("data-num")).padStart(8, "0"); },
    title: function (card) { var text = card.querySelector("h4").textContent; return text.slice(text.indexOf("\\u00b7") + 1).trim().toLowerCase(); }
  };
  try { var saved = JSON.parse(localStorage.getItem(KEY) || "{}"); for (var k in state) if (typeof saved[k] === "string") state[k] = saved[k]; } catch (e) { /* filters still work without storage */ }
  // One dropdown for every choice in the filter row: a chip that opens a list, with a search box when the list can be long.
  function makePicker(root, onPick) {
    var open = root.querySelector("[data-picker-open]");
    var panel = root.querySelector("[data-picker-panel]");
    var search = root.querySelector("[data-picker-search]");
    var none = root.querySelector("[data-picker-none]");
    var options = all('[role="option"]', root);
    var listed = function () { return options.filter(function (b) { return !b.parentNode.hidden; }); };
    function narrow() {
      var wanted = search ? search.value.trim().toLowerCase() : "";
      options.forEach(function (b) { b.parentNode.hidden = wanted !== "" && b.textContent.toLowerCase().indexOf(wanted) === -1; });
      if (none) none.hidden = listed().length > 0;
    }
    // The list is placed against the screen, not inside the filter row: on a phone that row scrolls sideways and would clip it.
    function place() {
      var button = open.getBoundingClientRect();
      panel.style.top = Math.round(button.bottom + 6) + "px";
      panel.style.left = Math.round(Math.max(8, Math.min(button.left, window.innerWidth - panel.offsetWidth - 8))) + "px";
    }
    function toggle(show) {
      panel.hidden = !show;
      open.setAttribute("aria-expanded", String(show));
      if (!show) return;
      if (search) search.value = "";
      narrow();
      place();
      (search || options.filter(function (b) { return b.getAttribute("aria-selected") === "true"; })[0] || options[0]).focus();
    }
    open.addEventListener("click", function () { toggle(panel.hidden); });
    if (search) search.addEventListener("input", narrow);
    options.forEach(function (b) { b.addEventListener("click", function () { toggle(false); onPick(b.getAttribute("data-value")); open.focus(); }); });
    // Arrow keys walk the options still listed, Enter in the search box takes the first one, Escape closes.
    root.addEventListener("keydown", function (event) {
      if (panel.hidden) return;
      var shown = listed();
      var at = shown.indexOf(document.activeElement);
      if (event.key === "Escape") { event.preventDefault(); toggle(false); open.focus(); }
      else if (event.key === "ArrowDown") { event.preventDefault(); if (shown.length) shown[Math.min(at + 1, shown.length - 1)].focus(); }
      else if (event.key === "ArrowUp") { event.preventDefault(); if (at <= 0) { if (search) search.focus(); } else shown[at - 1].focus(); }
      else if (event.key === "Enter" && search && document.activeElement === search) { event.preventDefault(); if (shown.length) shown[0].click(); }
    });
    document.addEventListener("click", function (event) { if (!panel.hidden && !root.contains(event.target)) toggle(false); });
    window.addEventListener("resize", function () { if (!panel.hidden) toggle(false); });
    window.addEventListener("scroll", function (event) { if (!panel.hidden && !panel.contains(event.target)) toggle(false); }, true);
    return {
      has: function (value) { return options.some(function (b) { return b.getAttribute("data-value") === value; }); },
      // Marks the chosen option and writes it on the chip.
      choose: function (value, label) {
        options.forEach(function (b) {
          var chosen = b.getAttribute("data-value") === value;
          b.setAttribute("aria-selected", String(chosen));
          if (chosen) open.textContent = label ? label(b.textContent) : b.textContent;
        });
      },
      open: open
    };
  }
  var projectPicker = makePicker(bar.querySelector("[data-project-picker]"), function (value) { state.project = value; apply(); });
  var sortPicker = makePicker(bar.querySelector("[data-sort-picker]"), function (value) { state.sort = value; apply(); });
  // Folders (gemini-config-22): a hidden folder's tickets are left out while the project filter is on "All projects",
  // so the board can be narrowed to the folders being worked on. Choosing one project still shows it, whatever its folder.
  var knownFolders = (bar.getAttribute("data-folders") || "").split("/").filter(Boolean);
  var hiddenFolders = [];
  function setFolder(name, shown) {
    var list = state.folders.split("/").filter(function (other) { return other !== "" && other !== name; });
    if (!shown) list.push(name);
    state.folders = list.join("/");
    apply();
  }
  function showAllFolders() { state.folders = ""; apply(); }
  var openButton = bar.querySelector("[data-range-open]");
  var dialog = document.querySelector("dialog[data-range]");
  // Which date the range filters on is chosen inside the dialog, next to the range itself, and applied with it.
  var fieldButtons = all("[data-date-field]", dialog);
  var draftField = "created";
  function showField() { fieldButtons.forEach(function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-date-field") === draftField)); }); }
  // Who the dialog is working for: null is the board's own date filter; a function is another caller that wants a range
  // (the menu's Daily update, gemini-config-23).
  var rangeFor = null;
  var rangeTitle = dialog.querySelector("#range-title");
  var rangeClear = dialog.querySelector("[data-range-clear]");
  function rangeMode(onApply) {
    rangeFor = onApply || null;
    rangeTitle.textContent = rangeFor ? "Update period" : "Date range";
    if (fieldButtons[0]) fieldButtons[0].parentNode.style.display = rangeFor ? "none" : "";
    rangeClear.style.display = rangeFor ? "none" : "";
  }
  var grid = dialog.querySelector("[data-range-grid]");
  var draft = { from: "", to: "" };
  var focusDay = today;
  var shownMonth = firstOf(today);

  var lastFilter = null;
  function apply() {
    if (!projectPicker.has(state.project)) state.project = "";
    if (state.field !== "updated") state.field = "created";
    var to = state.to || state.from;
    projectPicker.choose(state.project);
    projectPicker.open.setAttribute("aria-pressed", String(state.project !== ""));
    // A saved folder that is no longer on the board is forgotten here.
    hiddenFolders = state.folders.split("/").filter(function (name, at, list) { return name !== "" && knownFolders.indexOf(name) !== -1 && list.indexOf(name) === at; }).sort();
    state.folders = hiddenFolders.join("/");
    openButton.textContent = state.from ? (state.field === "updated" ? "Updated: " : "Created: ") + (to === state.from ? show(state.from) : show(state.from) + " – " + show(to)) : "Any date";
    if (!SORTS[state.sort]) state.sort = "updated";
    if (state.dir !== "asc") state.dir = "desc";
    sortPicker.choose(state.sort, function (text) { return "Sort: " + text.toLowerCase(); });
    sortDir.textContent = state.dir === "asc" ? "\\u2191" : "\\u2193";
    sortDir.setAttribute("aria-label", state.dir === "asc" ? "Ascending; switch to descending" : "Descending; switch to ascending");
    openButton.setAttribute("aria-pressed", String(Boolean(state.from)));
    var wanted = state.title.trim().toLowerCase().split(/\\s+/).filter(Boolean);
    if (searchBox.value !== state.title) searchBox.value = state.title;
    all("[data-project]").forEach(function (el) {
      var date = el.getAttribute("data-" + state.field) || "";
      var heading = el.querySelector("h4");
      var title = heading ? heading.textContent.toLowerCase() : "";
      var inProject = state.project === "" ? hiddenFolders.indexOf(el.getAttribute("data-group")) === -1 : el.getAttribute("data-project") === state.project;
      var inRange = !state.from || (date >= state.from && date <= to);
      // Every word typed must appear in the title, in any order.
      var inTitle = wanted.every(function (word) { return title.indexOf(word) !== -1; });
      el.boardMatch = inProject && inRange && inTitle;
    });
    var sign = state.dir === "asc" ? 1 : -1;
    var key = SORTS[state.sort];
    columns.forEach(function (col, index) {
      var stack = col.querySelector(".stack");
      var cards = all("[data-project]", stack);
      // Ties fall back to the ticket number, so the order never depends on where a card happened to be.
      cards.sort(function (a, b) { var x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : Number(a.getAttribute("data-id")) - Number(b.getAttribute("data-id"))) * sign; });
      cards.forEach(function (card) { stack.appendChild(card); });
      var matching = cards.filter(function (card) { return card.boardMatch; });
      var limit = Math.max(PAGE, limits[index] || PAGE);
      cards.forEach(function (card) { card.hidden = true; });
      matching.slice(0, limit).forEach(function (card) { card.hidden = false; });
      col.querySelector("[data-count]").textContent = String(matching.length);
      col.querySelector(".column-empty").hidden = matching.length > 0;
      var left = matching.length - limit;
      var more = col.querySelector("[data-more]");
      more.hidden = left <= 0;
      more.textContent = "Show " + Math.min(PAGE, left) + " more (" + left + " left)";
      col.querySelector("[data-less]").hidden = limit <= PAGE || matching.length <= PAGE;
    });
    // WCAG 2.2 4.1.3: a changed filter announces how many tickets are shown, without moving focus.
    // The first draw (and a reload, which restores the same filter) stays silent; only a change is news.
    var filterNow = JSON.stringify([state.project, state.folders, state.field, state.from, state.to, wanted.join(" ")]);
    if (lastFilter !== null && filterNow !== lastFilter) {
      var shownCount = columns.reduce(function (sum, col) { return sum + Number(col.querySelector("[data-count]").textContent); }, 0);
      var status = document.querySelector("[data-board-status]");
      if (status) status.textContent = shownCount + (shownCount === 1 ? " ticket shown" : " tickets shown");
    }
    lastFilter = filterNow;
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* see above */ }
    document.dispatchEvent(new CustomEvent("board:filters"));
  }

  function monthHtml(first) {
    var p = first.split("-").map(Number);
    var last = addDays(addMonths(first, 1), -1);
    var cursor = addDays(first, -weekday(first));
    var end = addDays(last, 6 - weekday(last));
    var rangeEnd = draft.to || draft.from;
    var rows = "";
    while (cursor <= end) {
      rows += "<tr>";
      for (var i = 0; i < 7; i++) {
        if (cursor.slice(0, 7) === first.slice(0, 7)) {
          var classes = [cursor === draft.from || cursor === draft.to ? "edge" : (draft.from && cursor >= draft.from && cursor <= rangeEnd ? "in-range" : ""), cursor === today ? "today" : ""].join(" ").trim();
          rows += '<td role="gridcell"><button type="button" data-day="' + cursor + '" tabindex="' + (cursor === focusDay ? 0 : -1) + '" aria-label="' + show(cursor) + '"' + (classes ? ' class="' + classes + '"' : "") + ">" + Number(cursor.slice(8)) + "</button></td>";
        } else rows += "<td></td>";
        cursor = addDays(cursor, 1);
      }
      rows += "</tr>";
    }
    var name = MONTHS[p[1] - 1] + " " + p[0];
    return "<div><p>" + name + '</p><table role="grid" aria-label="' + name + '"><thead><tr><th>Mo</th><th>Tu</th><th>We</th><th>Th</th><th>Fr</th><th>Sa</th><th>Su</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
  }
  function draw(focus) {
    grid.innerHTML = monthHtml(shownMonth) + monthHtml(addMonths(shownMonth, 1));
    if (focus) { var cell = grid.querySelector('[data-day="' + focusDay + '"]'); if (cell) cell.focus(); }
  }
  function pick(date) {
    if (draft.from === "" || draft.to !== "") draft = { from: date, to: "" };
    else draft = date < draft.from ? { from: date, to: draft.from } : { from: draft.from, to: date };
    focusDay = date;
    draw(true);
  }
  var PRESETS = {
    today: function () { return { from: today, to: today }; },
    last7: function () { return { from: addDays(today, -6), to: today }; },
    last30: function () { return { from: addDays(today, -29), to: today }; },
    month: function () { return { from: firstOf(today), to: addDays(addMonths(firstOf(today), 1), -1) }; }
  };
  var MOVES = { ArrowLeft: function (d) { return addDays(d, -1); }, ArrowRight: function (d) { return addDays(d, 1); }, ArrowUp: function (d) { return addDays(d, -7); }, ArrowDown: function (d) { return addDays(d, 7); },
    PageUp: function (d) { return addMonths(d, -1); }, PageDown: function (d) { return addMonths(d, 1); }, Home: function (d) { return addDays(d, -weekday(d)); }, End: function (d) { return addDays(d, 6 - weekday(d)); } };

  fieldButtons.forEach(function (b) { b.addEventListener("click", function () { draftField = b.getAttribute("data-date-field"); showField(); }); });
  searchBox.addEventListener("input", function () { state.title = searchBox.value; apply(); });
  sortDir.addEventListener("click", function () { state.dir = state.dir === "asc" ? "desc" : "asc"; apply(); });
  columns.forEach(function (col, index) {
    col.querySelector("[data-more]").addEventListener("click", function () { limits[index] = (limits[index] || PAGE) + PAGE; apply(); });
    col.querySelector("[data-less]").addEventListener("click", function () { limits[index] = PAGE; apply(); });
  });
  openButton.addEventListener("click", function () {
    rangeMode(null);
    draft = { from: state.from, to: state.to };
    draftField = state.field;
    showField();
    focusDay = state.from || today;
    shownMonth = firstOf(addMonths(focusDay, focusDay.slice(0, 7) === today.slice(0, 7) ? -1 : 0));
    dialog.showModal();
    draw(true);
  });
  grid.addEventListener("click", function (event) { var cell = event.target.closest("[data-day]"); if (cell) pick(cell.getAttribute("data-day")); });
  grid.addEventListener("keydown", function (event) {
    var move = MOVES[event.key];
    if (!move) return; // Enter and Space reach the focused day button as a click
    event.preventDefault();
    focusDay = move(focusDay);
    if (focusDay < shownMonth) shownMonth = firstOf(focusDay);
    else if (focusDay > addDays(addMonths(shownMonth, 2), -1)) shownMonth = firstOf(addMonths(focusDay, -1));
    draw(true);
  });
  all("[data-range-shift]", dialog).forEach(function (b) { b.addEventListener("click", function () { shownMonth = addMonths(shownMonth, Number(b.getAttribute("data-range-shift"))); draw(false); }); });
  all("[data-range-preset]", dialog).forEach(function (b) { b.addEventListener("click", function () { draft = PRESETS[b.getAttribute("data-range-preset")](); focusDay = draft.from; shownMonth = firstOf(draft.from); draw(false); }); });
  dialog.querySelector("[data-range-clear]").addEventListener("click", function () { draft = { from: "", to: "" }; draw(false); });
  dialog.querySelector("[data-range-cancel]").addEventListener("click", function () { dialog.close(); });
  dialog.querySelector("[data-range-apply]").addEventListener("click", function () {
    if (rangeFor) {
      // Another caller's range: the board's own date filter is not touched.
      var hand = rangeFor;
      var picked = { from: draft.from || today, to: draft.to || draft.from || today };
      dialog.close();
      hand(picked);
      return;
    }
    state.from = draft.from; state.to = draft.to; state.field = draftField; dialog.close(); apply();
  });
  // The command menu drives these filters (gemini-config-20, option A): the filter row above is no longer shown.
  var optionsOf = function (selector) { return all(selector + ' [role="option"]').map(function (b) { return [b.getAttribute("data-value"), b.textContent]; }); };
  var labelOf = function (list, value) { for (var i = 0; i < list.length; i++) if (list[i][0] === value) return list[i][1]; return value; };
  window.__boardFilters = {
    read: function () {
      return { project: state.project, projectLabel: labelOf(optionsOf("[data-project-picker]"), state.project), hiddenFolders: hiddenFolders.slice(), title: state.title, from: state.from,
        dateLabel: openButton.textContent, sort: state.sort, sortLabel: labelOf(optionsOf("[data-sort-picker]"), state.sort), dir: state.dir };
    },
    projects: function () { return optionsOf("[data-project-picker]"); },
    sorts: function () { return optionsOf("[data-sort-picker]"); },
    setProject: function (value) { state.project = value; apply(); },
    // Opens the date dialog on today for another caller; onApply gets { from, to } as YYYY-MM-DD.
    pickRange: function (onApply) {
      rangeMode(onApply);
      draft = { from: today, to: today };
      focusDay = today;
      shownMonth = firstOf(addMonths(today, -1));
      dialog.showModal();
      draw(true);
    },
    folders: function () { return knownFolders.slice(); },
    setFolder: setFolder,
    showAllFolders: showAllFolders,
    setTitle: function (value) { state.title = value; apply(); },
    setSort: function (value) { state.sort = value; apply(); },
    setDir: function (value) { state.dir = value; apply(); },
    clearDates: function () { state.from = ""; state.to = ""; apply(); },
    openDates: function () { openButton.click(); },
    // The starting values of state above: the menu marks them as the default choice.
    defaults: { sort: "updated", dir: "desc" }
  };
  // The date dialog is opened from the menu now. Cancel and Escape go back to the menu (owner, 2026-11-12); Apply closes
  // everything and hands the focus to the menu button, since the button that used to open the dialog is hidden.
  var applied = false;
  dialog.querySelector("[data-range-apply]").addEventListener("click", function () { applied = true; }, true);
  dialog.addEventListener("close", function () {
    rangeMode(null);
    var back = !applied;
    applied = false;
    setTimeout(function () {
      if (back && window.__openMenu) { window.__openMenu(); return; }
      var fab = document.querySelector(".fab");
      if (fab) fab.focus();
    }, 0);
  });
  apply();
};
</script>`;

const section = (id, number, heading, body, bare = false) => `    <section id="${id}"${bare ? ' class="bare"' : ""}>
      <h2><span class="num">${String(number).padStart(2, "0")}</span>${heading}</h2>
${body}
    </section>`;

function boardCard(t) {
  const c = counts(t);
  // No pill for the project: the key in the card title already names its group and folder.
  // Yellow is kept for what waits for the owner; checking a guess is the agent's job, so that pill is muted.
  const pills = [t.type ? `<span class="pill solid">${esc(t.type)}</span>` : "",
    columnOf(t) !== t.status ? `<span class="pill accent">${STATUS_LABEL[t.status]}</span>` : "",
    c.unanswered ? `<span class="pill warn">${c.unanswered} question${c.unanswered > 1 ? "s" : ""} for you</span>` : "",
    c.unseen ? `<span class="pill warn">${c.unseen} agent decision${c.unseen > 1 ? "s" : ""} to review</span>` : "",
    c.unverified ? `<span class="pill muted">${c.unverified} to verify</span>` : "",
    c.returned ? `<span class="pill danger">Sent back ${c.returned}×</span>` : "",
    ...mergedInto(t).map((branch) => `<span class="pill ok">Merged into ${esc(branch)}</span>`),
    // The claude sessions that worked on it (projects-personal-7); Aether Board adds "active" while one is running.
    (t.sessions || []).length ? `<span class="pill muted" data-sessions="${t.sessions.length}">${t.sessions.length} claude session${t.sessions.length > 1 ? "s" : ""}</span>` : ""].filter(Boolean).join(" ");
  return `          <a class="card ticket" href="#${t.key}" data-project="${esc(t.project)}" data-group="${esc(t.group)}" data-created="${day(t.created_at)}" data-updated="${day(t.updated_at)}" data-id="${t.id}" data-key="${t.key}" data-num="${t.number}" data-ct="${Date.parse(t.created_at)}" data-ut="${Date.parse(t.updated_at)}">
            <h4>${t.key} · ${say(t.title)}</h4>
            <p class="pills">${pills}</p>
            <p class="dates">Created ${showDate(t.created_at)} · Updated ${showDate(t.updated_at)}</p>
          </a>`;
}

const boardColumn = (title, tickets) => `        <div data-column>
          <h3>${title} <span class="pill muted" data-count>${tickets.length}</span></h3>
          <div class="stack">
${tickets.map(boardCard).join("\n")}
          </div>
          <p class="column-empty"${tickets.length ? " hidden" : ""}>Nothing here.</p>
          <p class="more"><button class="chip" type="button" data-more hidden>Show more</button> <button class="chip" type="button" data-less hidden>Show less</button></p>
        </div>`;

const RANGE_DIALOG = `      <dialog class="range" data-range aria-labelledby="range-title">
        <div class="range-row">
          <h3 id="range-title">Date range</h3>
          <span>
            <button class="chip" type="button" data-range-shift="-1" aria-label="Previous month">&lsaquo;</button>
            <button class="chip" type="button" data-range-shift="1" aria-label="Next month">&rsaquo;</button>
          </span>
        </div>
        <div class="chips" role="group" aria-label="Which date the range applies to">
          <button class="chip" type="button" data-date-field="created" aria-pressed="true">Date created</button>
          <button class="chip" type="button" data-date-field="updated" aria-pressed="false">Date updated</button>
        </div>
        <div class="chips" role="group" aria-label="Quick ranges">
          <button class="chip" type="button" data-range-preset="today">Today</button>
          <button class="chip" type="button" data-range-preset="last7">Last 7 days</button>
          <button class="chip" type="button" data-range-preset="last30">Last 30 days</button>
          <button class="chip" type="button" data-range-preset="month">This month</button>
        </div>
        <div class="range-months" data-range-grid></div>
        <div class="range-row foot">
          <button class="chip" type="button" data-range-clear>Clear</button>
          <span>
            <button class="chip" type="button" data-range-cancel>Cancel</button>
            <button class="chip" type="button" data-range-apply aria-pressed="true">Apply</button>
          </span>
        </div>
      </dialog>`;

/** The filter row and the columns, as the HTML the page puts into its two slots. */
function boardFragments(tickets, projects) {
  const options = ['<li><button type="button" role="option" data-board-filter="" data-value="" aria-selected="true">All projects</button></li>',
    ...projects.map((p) => `<li><button type="button" role="option" data-board-filter="${esc(p.key)}" data-value="${esc(p.key)}" aria-selected="false">${esc(p.grp)} / ${esc(p.name)}</button></li>`)].join("\n              ");
  const sorts = [["updated", "Updated"], ["created", "Created"], ["title", "Title"], ["number", "Ticket number"]]
    .map(([value, label], index) => `<li><button type="button" role="option" data-sort-option="${value}" data-value="${value}" aria-selected="${index === 0}">${label}</button></li>`).join("\n              ");
  // Written newest update first, which is also the order the page starts in.
  const recent = [...tickets].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || b.id - a.id);
  const columns = COLUMNS.map(([key, title]) => boardColumn(title, recent.filter((t) => columnOf(t) === key))).join("\n");
  // The parent folders (gemini-config-22), from the projects on the board, so a new folder shows up by itself.
  const folders = [...new Set(projects.map((p) => p.grp))].sort().map((name) => esc(name)).join("/");
  return { filters: `      <div class="filters" data-board-filters data-folders="${folders}">
        <div class="picker" data-project-picker>
          <button class="chip" type="button" data-picker-open data-project-open aria-haspopup="listbox" aria-expanded="false">All projects</button>
          <div class="picker-panel" data-picker-panel data-project-panel hidden>
            <input type="search" data-picker-search data-project-search placeholder="Find a project" aria-label="Find a project" autocomplete="off">
            <ul role="listbox" aria-label="Project">
              ${options}
            </ul>
            <p class="column-empty" data-picker-none data-project-none hidden>No project matches.</p>
          </div>
        </div>
        <input class="title-search" type="search" data-title-search placeholder="Search by title" aria-label="Search by title" autocomplete="off">
        <button class="chip" type="button" data-range-open aria-haspopup="dialog" aria-pressed="false">Any date</button>
        <div class="picker" data-sort-picker>
          <button class="chip" type="button" data-picker-open data-sort-open aria-haspopup="listbox" aria-expanded="false">Sort: updated</button>
          <div class="picker-panel narrow" data-picker-panel data-sort-panel hidden>
            <ul role="listbox" aria-label="Sort by">
              ${sorts}
            </ul>
          </div>
        </div>
        <button class="chip" type="button" data-sort-dir aria-label="Descending; switch to ascending">&darr;</button>
      </div>
      <p class="sr-only" role="status" data-board-status></p>
${RANGE_DIALOG}`,
  board: `      <div class="board"><div class="lanes">
${columns}
      </div></div>` };
}

function decisionCard(d, index) {
  const head = `<h4>K${index + 1} · ${say(d.question)}</h4>`;
  if (isPending(d)) return `      <div class="card">${head}<p><span class="pill warn">Waiting for your answer</span></p></div>`;
  const pill = d.decided_by === "agent"
    ? `<span class="pill ${d.reviewed ? "muted" : "warn"}">Decided by the agent${d.reviewed ? "" : ", not yet seen by you"}</span>`
    : '<span class="pill ok">Decided by you</span>';
  const quote = d.decided_by === "agent"
    ? `<blockquote><p>"${say(d.authority)}"</p><footer>Your sentence the agent relied on to decide.</footer></blockquote>`
    : `<blockquote><p>"${say(d.user_words)}"</p><footer>Your words.</footer></blockquote>`;
  return `      <div class="card">${head}
        <p>${pill} <span class="lbl">${showDate(d.decided_at)}</span></p>
        <p><b>Chosen.</b> ${say(d.chosen)}</p>
        <p><b>Reason.</b> ${say(d.reason)}</p>
        <p><b>Rejected.</b></p>
        <ul>${d.rejected.map((r) => `<li><b>${say(r.option)}:</b> ${say(r.reason)}</li>`).join("")}</ul>
        ${quote}
      </div>`;
}

function historyRow(h) {
  if (h.note) return `          <tr><td class="nowrap">${showDate(h.at)}</td><td>Progress note</td><td>${say(h.note)}</td></tr>`;
  if (h.merged) return `          <tr><td class="nowrap">${showDate(h.at)}</td><td><span class="pill ok">Merged into ${esc(h.merged)}</span></td><td><b>Commit.</b> <code>${esc(h.commit.slice(0, 10))}</code></td></tr>`;
  const what = h.returned ? `Sent back to ${STATUS_LABEL[h.to]}` : h.from ? `${STATUS_LABEL[h.from]} to ${STATUS_LABEL[h.to]}` : `Recorded as ${STATUS_LABEL[h.to]}`;
  const notes = [h.reason ? `<b>Reason.</b> ${say(h.reason)}` : "", h.evidence ? `<b>Evidence.</b> ${say(h.evidence)}` : "", h.commit ? `<b>Commit.</b> <code>${esc(h.commit.slice(0, 10))}</code>` : "", h.words ? `<b>Your words.</b> "${say(h.words)}"` : ""].filter(Boolean).join("<br>");
  return `          <tr><td class="nowrap">${showDate(h.at)}</td><td>${h.returned ? `<span class="pill danger">${what}</span>` : what}</td><td>${notes}</td></tr>`;
}

function ticketSections(t, followers) {
  const approval = !t.approved_by ? "<p>This ticket is still an idea: it has not been through a panel and you have not approved it.</p>"
    : t.approved_by === "agent"
      ? `<blockquote><p>"${say(t.authority)}"</p><footer>The agent opened this ticket, relying on your sentence above.</footer></blockquote>`
      : `<blockquote><p>"${say(t.user_words)}"</p><footer>Your approval.</footer></blockquote>`;
  const links = [t.follows ? `Follows <a href="#${t.project}-${t.follows}">${t.project}-${t.follows}</a>.` : "",
    followers.length ? `Continued by ${followers.map((key) => `<a href="#${key}">${key}</a>`).join(", ")}.` : ""].filter(Boolean).join(" ");
  // A web address is clickable, and so is an absolute local path (as a file:/// link, which works when the board page itself
  // is opened from disk). A relative path stays text, because the page cannot know where that project lives.
  const fileUrl = (target) => {
    const slashed = target.replace(/\\/g, "/");
    const absolute = /^[A-Za-z]:\//.test(slashed) ? `/${slashed}` : slashed;
    return `file://${encodeURI(absolute).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  };
  const linkTarget = (target) => (/^https?:\/\//i.test(target)
    ? `<a href="${esc(target)}">${esc(target)}</a>`
    : /^([A-Za-z]:[\\/]|\/)/.test(target) ? `<a href="${esc(fileUrl(target))}">${esc(target)}</a>` : `<code>${esc(target)}</code>`);
  // Sections that have nothing to show are left out, so the numbering is given once the list is known.
  const parts = [
    ["summary", "Summary", `${links ? `      <p>${links}</p>\n` : ""}      <p>${say(t.summary)}</p>
${isText(t.body) ? `      <p>${say(t.body)}</p>\n` : ""}      ${approval}`],
    ["decisions", "Decisions", t.decisions?.length ? `      <div class="stack">
${t.decisions.map(decisionCard).join("\n")}
      </div>` : "      <p>No decisions recorded for this ticket yet.</p>"],
    ["done-when", "Done when", `${t.done_when?.length ? `      <ul>
${t.done_when.map((item) => `        <li>${say(item)}</li>`).join("\n")}
      </ul>` : "      <p>Not set yet. The criteria are added when the idea is approved as work.</p>"}${isText(t.evidence) ? `\n      <div class="card"><h4>Evidence</h4><p>${say(t.evidence)}</p><p class="lbl">${showDate(t.finished_at)}</p></div>` : ""}`],
    t.out_of_scope?.length ? ["out-of-scope", "Out of scope", `      <ul>
${t.out_of_scope.map((item) => `        <li>${say(item)}</li>`).join("\n")}
      </ul>`] : null,
    t.unverified?.length ? ["unverified", "Not yet verified", `      <div class="stack">
${t.unverified.map((u, index) => `      <div class="card"><h4>U${index + 1} · ${say(u.claim)}</h4>
        ${isText(u.result)
    ? `<p><span class="pill ok">Checked</span> <span class="lbl">${showDate(u.checked_at)}</span></p>\n        <p><b>Found.</b> ${say(u.result)}</p>`
    : `<p><span class="pill warn">Still a guess</span></p>\n        <p><b>How to check.</b> ${say(u.check)}</p>`}
      </div>`).join("\n")}
      </div>`] : null,
    ["sources", "Sources", t.sources?.length ? `      <div class="table-scroll"><table>
        <thead><tr><th>ID</th><th>Claim</th><th>Source</th><th>Status</th></tr></thead>
        <tbody>
${t.sources.map((s, index) => `          <tr><td class="id">E${index + 1}</td><td>${say(s.claim)}</td><td>${esc(s.source)}</td><td>${s.status ? say(s.status) : ""}</td></tr>`).join("\n")}
        </tbody>
      </table></div>` : "      <p>No sources recorded yet.</p>"],
    t.links?.length ? ["links", "Links", `      <ul>
${t.links.map((l) => `        <li><b>${say(l.label)}:</b> ${linkTarget(l.target)}</li>`).join("\n")}
      </ul>`] : null,
    ["history", "History", `      <div class="table-scroll"><table>
        <thead><tr><th>Date</th><th>Change</th><th>Notes</th></tr></thead>
        <tbody>
${(t.history || []).map(historyRow).join("\n")}
        </tbody>
      </table></div>`],
  ];
  return parts.filter(Boolean).map(([id, heading, body], index) => section(id, index, heading, body)).join("\n\n");
}

/** One edit to the document template. Each must match, so a template change fails loudly instead of leaking old text. */
function swap(html, pattern, replacement) {
  const next = html.replace(pattern, replacement);
  if (next === html) throw new UsageError(`the doc-tools template changed shape: nothing matches ${pattern}`);
  return next;
}

// One page shows everything. It loads data.js, which holds the board and every ticket as ready-made HTML, and shows
// the board, or one ticket when the address ends in #<ticket key>. Nothing here needs a server.
const VIEW_SCRIPT = `<script id="view-script">
(function () {
  var slot = function (name) { return document.querySelector('[data-slot="' + name + '"]'); };
  var boardShown = false;
  var first = true;
  var lastTicket = null;
  function show() {
    var data = window.__board;
    if (!data) return;
    var key = decodeURIComponent(location.hash.slice(1));
    if (key === "board") key = "";
    var onTicket = key !== "";
    var t = onTicket ? data.tickets[key] : null;
    document.body.classList.toggle("view-ticket", onTicket);
    document.body.classList.toggle("view-board", !onTicket);
    document.getElementById("filters").hidden = onTicket;
    document.getElementById("board").hidden = onTicket;
    document.getElementById("ticket").hidden = !onTicket;
    slot("eyebrow").hidden = !t;
    slot("meta").hidden = !t;
    var h1 = document.querySelector("header.doc h1");
    if (onTicket) {
      if (t) {
        h1.innerHTML = t.title;
        slot("eyebrow").innerHTML = t.eyebrow;
        slot("meta").innerHTML = t.meta;
        slot("ticket").innerHTML = t.body;
        document.title = t.tab;
      } else {
        h1.textContent = "No such ticket";
        var p = document.createElement("p");
        p.textContent = "There is no ticket " + key + " on this board.";
        slot("ticket").replaceChildren(p);
        document.title = "No such ticket";
      }
    } else {
      h1.textContent = "Aetheris Board";
      document.title = "Aetheris Board";
      if (!boardShown) {
        slot("filters").innerHTML = data.filters;
        slot("board").innerHTML = data.board;
        boardShown = true;
        window.__initBoard();
      }
    }
    if (!first) window.scrollTo(0, 0);
    // A view change is not announced by itself: focus goes to the new view's starting point (not on first load or a reload).
    if (onTicket) {
      h1.setAttribute("tabindex", "-1");
      if (!first) h1.focus({ preventScroll: true });
      // Only a real ticket is remembered: the address can hold anything a person typed.
      lastTicket = t ? key : null;
    } else {
      h1.removeAttribute("tabindex");
      var back = lastTicket && document.querySelector('a.ticket[data-key="' + CSS.escape(lastTicket) + '"]');
      if (!first && back && !back.hidden) back.focus();
      lastTicket = null;
    }
    first = false;
    if (window.__afterRender) window.__afterRender();
  }
  window.__boardData = function (data) { window.__board = data; show(); };
  window.addEventListener("hashchange", show);
  var load = document.createElement("script");
  load.src = "data.js?" + Date.now();
  document.head.appendChild(load);
})();
</script>`;

// Aether Board (C:\Projects\personal\aether-board) serves this board at /board/ and knows each ticket's claude
// sessions at /api/sessions (projects-personal-7). Every few seconds the page asks for them and marks a ticket with a
// claude running: "active" on its card, "Claude active" in its info row. It also hands the command menu the sessions of
// the ticket on screen, named by their first prompt, so the menu can offer to resume each one. Opened from disk, or
// served anywhere else, the script does nothing.
const TERMINAL_SCRIPT = `<script id="terminal-script">
(function () {
  if (!/^https?:$/.test(location.protocol) || location.pathname.indexOf("/board/") !== 0) return;
  var summary = {};  // ticket key: { count, active }
  var details = {};  // ticket key: [{ id, label, active }]
  var currentKey = function () { var key = decodeURIComponent(location.hash.slice(1)); return key && key !== "board" ? key : ""; };
  window.__aetherTerminal = { sessions: function (key) { return details[key] || []; } };
  // What a ticket's claude sessions are doing: "waiting" (a claude asks the owner for permission; yellow, as everything
  // that waits for the owner is), "active" (one is running), or nothing (aether-board-17).
  function stateOf(key) {
    var s = summary[key] || {};
    var d = details[key] || [];
    if (s.waiting || d.some(function (x) { return x.state === "waiting"; })) return "waiting";
    if (s.active || d.some(function (x) { return x.active; })) return "active";
    return "";
  }
  // Keeps one mark in the holder saying the text, or none when the text is empty.
  function setMark(holder, state, text, make) {
    var shown = holder.querySelector("[data-terminal-mark]");
    if (!text) { if (shown) (shown.closest("[data-terminal-row]") || shown).remove(); return; }
    if (!shown) { shown = document.createElement("span"); shown.setAttribute("data-terminal-mark", ""); make(shown); }
    shown.className = "pill " + (state === "waiting" ? "warn" : "ok");
    if (shown.textContent !== text) shown.textContent = text;
  }
  function paint() {
    document.querySelectorAll("a.ticket[data-key]").forEach(function (card) {
      var pills = card.querySelector(".pills");
      if (!pills) return;
      var state = stateOf(card.getAttribute("data-key"));
      setMark(pills, state, state === "waiting" ? "claude waiting for you" : state, function (pill) { pills.appendChild(document.createTextNode(" ")); pills.appendChild(pill); });
    });
    var meta = document.querySelector('[data-slot="meta"]');
    if (meta && !meta.hidden) {
      var state = stateOf(currentKey());
      setMark(meta, state, state === "waiting" ? "Claude waiting for you" : state ? "Claude active" : "", function (pill) {
        var row = document.createElement("li"); row.setAttribute("data-terminal-row", ""); row.appendChild(pill); meta.appendChild(row); });
    }
    // A linked document is a file:/// link, which only opens from this laptop's disk. Aether Board serves the n-th
    // link of a ticket at /files/<key>/<n>, so from the phone the same link opens there (aether-board-8).
    var ticketKey = currentKey();
    if (ticketKey) document.querySelectorAll("#links li").forEach(function (item, index) {
      var link = item.querySelector('a[href^="file:"]');
      if (!link) return;
      link.setAttribute("href", "/files/" + encodeURIComponent(ticketKey) + "/" + (index + 1));
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");
    });
  }
  function getJson(url) {
    return fetch(url, { cache: "no-store" }).then(function (res) { return res.ok ? res.json() : null; }).catch(function () { return null; });
  }
  function poll() {
    var key = currentKey();
    Promise.all([getJson("/api/sessions"), key ? getJson("/api/sessions?ticket=" + encodeURIComponent(key)) : null]).then(function (out) {
      summary = (out[0] && out[0].tickets) || {};
      if (key && out[1]) details[key] = out[1].sessions || [];
      paint();
    });
  }
  poll();
  setInterval(poll, 4000);
  // The view script redraws a ticket page on every hash change; mark it again once that is done, and fetch its sessions.
  window.addEventListener("hashchange", function () { setTimeout(function () { paint(); poll(); }, 0); });
})();
</script>`;

// The open page notices that what it shows is out of date and reloads itself: every few seconds it loads the small
// stamp file and compares the stamp of the board, or of the ticket on screen, with the one in the data it loaded.
// It waits while a dialog or dropdown is open or a field has the focus, and it keeps the scroll position.
const WATCH_SCRIPT = `<script id="watch-script">
(function () {
  // "#board" and no hash both mean the board; anything else is a ticket key.
  var current = function () { return decodeURIComponent(location.hash.slice(1)) || "board"; };
  var scrollKey = function () { return "board-scroll:" + current(); };
  var restored = false;
  window.__afterRender = function () {
    if (restored) return;
    restored = true;
    try {
      var kept = JSON.parse(sessionStorage.getItem(scrollKey()) || "null");
      if (!kept) return;
      sessionStorage.removeItem(scrollKey());
      window.scrollTo(0, kept.y);
      var board = document.querySelector(".board");
      if (board) { board.scrollTop = kept.top; board.scrollLeft = kept.left; }
    } catch (e) { /* the page still reloads without a remembered position */ }
  };
  window.__boardStamp = function (stamps) {
    var data = window.__board;
    if (!data) return;
    var page = current();
    var latest = page === "board" ? stamps.board : (stamps.tickets || {})[page];
    var built = page === "board" ? data.stamps.board : (data.stamps.tickets || {})[page];
    if (!latest || latest === built) return;
    var busy = document.querySelector("dialog[open]") || document.querySelector("[data-picker-panel]:not([hidden])") || (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName));
    if (busy) return;
    var board = document.querySelector(".board");
    try { sessionStorage.setItem(scrollKey(), JSON.stringify({ y: window.scrollY, top: board ? board.scrollTop : 0, left: board ? board.scrollLeft : 0 })); } catch (e) { /* see above */ }
    location.reload();
  };
  setInterval(function () {
    var probe = document.createElement("script");
    probe.src = "stamp.js?" + Date.now();
    probe.onload = probe.onerror = function () { probe.remove(); };
    document.head.appendChild(probe);
  }, ${WATCH_INTERVAL_MS});
})();
</script>`;

// The command menu (gemini-config-19): a dialog opened with Ctrl+/ or the Commands button, on the board and on a ticket.
const PALETTE_DIALOG = `      <dialog class="palette" data-palette aria-label="Command menu">
        <input type="text" data-palette-input role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list" aria-label="Search titles or type a command" placeholder="Search titles or type a command" autocomplete="off" spellcheck="false">
        <p class="palette-heading" data-palette-heading hidden></p>
        <ul id="palette-list" role="listbox" aria-label="Commands and tickets" data-palette-list></ul>
        <p class="column-empty" data-palette-empty hidden>No command or ticket matches.</p>
        <p class="palette-help"><kbd>&uarr;</kbd> <kbd>&darr;</kbd> choose &middot; <kbd>Enter</kbd> run &middot; <kbd>Esc</kbd> close</p>
      </dialog>`;

// The floating Commands button (gemini-config-20, option A): the one way into the menu on the board and on a ticket.
const PALETTE_BUTTON = `      <button class="fab" type="button" data-palette-open aria-keyshortcuts="Control+/" aria-label="Command menu (Ctrl /)">/</button>`;

const PALETTE_SCRIPT = `<script id="palette-script">
(function () {
  var dialog = document.querySelector("[data-palette]");
  if (!dialog) return;
  var input = dialog.querySelector("[data-palette-input]");
  var list = dialog.querySelector("[data-palette-list]");
  var empty = dialog.querySelector("[data-palette-empty]");
  var heading = dialog.querySelector("[data-palette-heading]");
  var HINT = "Search titles or type a command";
  var options = [];
  var active = 0;
  var sub = null;
  var plain = function (html) { var box = document.createElement("div"); box.innerHTML = html; return box.textContent; };
  var onTicket = function () { var key = decodeURIComponent(location.hash.slice(1)); return key !== "" && key !== "board"; };
  // The board filters exist once the board has been drawn; on a ticket page the menu offers the way back and the theme.
  var filters = function () { return !onTicket() && window.__boardFilters ? window.__boardFilters : null; };
  var THEMES = [["light", "Light"], ["dark", "Dark"], ["system", "System"]];
  var themeNow = function () { var theme = document.documentElement.getAttribute("data-theme"); return theme === "light" ? "Light" : theme === "dark" ? "Dark" : "System"; };
  function choices(title, items, current, pick, fallback) {
    return { title: title, options: items.map(function (item) { return { label: item[1], current: item[0] === current, standard: item[0] === fallback, run: function () { pick(item[0]); } }; }) };
  }
  // "Where were we" and "Daily update" (personal-aether-board-15): text built from the board alone, to read and to paste,
  // without opening a claude session. The text is Indonesian because it is pasted to the people the owner works with.
  var NL = String.fromCharCode(10);
  function recapProjects() {
    var data = window.__board;
    var seen = {};
    var out = [];
    Object.keys(data ? data.tickets : {}).forEach(function (key) {
      var r = data.tickets[key].recap;
      if (r && !seen[r.project]) { seen[r.project] = true; out.push([r.project, r.label]); }
    });
    return out.sort(function (a, b) { return a[1] < b[1] ? -1 : 1; });
  }
  function recapOf(project) {
    var data = window.__board;
    return Object.keys(data.tickets).map(function (key) {
      var r = data.tickets[key].recap;
      return r && r.project === project ? Object.assign({ key: key }, r) : null;
    }).filter(Boolean);
  }
  var sameDay = function (iso) {
    if (!iso) return false;
    var a = new Date(iso);
    var b = new Date();
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  };
  var inColumn = function (rows, names) { return rows.filter(function (r) { return names.indexOf(r.column) !== -1; }); };
  var waitsFor = function (r) {
    if (r.questions.length) return "menunggu jawaban: " + r.questions.join(" / ");
    return r.status === "review" ? "menunggu dicek" : "ada keputusan agen yang belum dilihat";
  };
  function whereText(project, label) {
    var all = recapOf(project);
    var doing = inColumn(all, ["doing"]);
    var waiting = inColumn(all, ["waiting", "review"]);
    var ready = inColumn(all, ["ready"]);
    if (!doing.length && !waiting.length && !ready.length) return "Tidak ada yang berjalan di " + label + ".";
    var lines = [];
    if (doing.length) {
      lines.push("Sedang dikerjakan:");
      doing.forEach(function (r) {
        lines.push("- " + r.key + "  " + r.title);
        r.done_when.slice(0, 3).forEach(function (item) { lines.push("    selesai kalau: " + item); });
        if (r.done_when.length > 3) lines.push("    dan " + (r.done_when.length - 3) + " kriteria lain di tiketnya");
      });
    }
    if (waiting.length) {
      lines.push("Menunggu kamu:");
      waiting.forEach(function (r) { lines.push("- " + r.key + "  " + r.title + " (" + waitsFor(r) + ")"); });
    }
    if (ready.length) {
      lines.push("Siap dikerjakan:");
      ready.forEach(function (r) { lines.push("- " + r.key + "  " + r.title); });
    }
    var open = doing.concat(waiting, ready);
    var noted = open.filter(function (r) { return r.note; }).sort(function (a, b) { return a.note.at < b.note.at ? 1 : -1; })[0];
    if (noted) { lines.push("Catatan terakhir:"); lines.push("- " + noted.key + ": " + noted.note.text); }
    var resumable = open.filter(function (r) { return r.sessions > 0; });
    if (resumable.length) {
      lines.push("Sesi claude yang bisa dilanjutkan:");
      resumable.forEach(function (r) { lines.push("- " + r.key + ": " + r.sessions + " sesi, dari menu di halaman tiketnya"); });
    }
    return lines.join(NL);
  }
  function dailyText(project, label, range) {
    if (range && !(range.from === range.to && range.from === dayOf(new Date().toISOString()))) return rangeText(project, label, range);
    var all = recapOf(project);
    var done = all.filter(function (r) { return r.status === "done" && sameDay(r.done_at); });
    var doing = inColumn(all, ["doing"]);
    var waiting = inColumn(all, ["waiting", "review"]);
    if (!done.length && !doing.length && !waiting.length) return "Tidak ada yang berjalan di " + label + " hari ini.";
    var titles = function (rows, tail) { return rows.length ? rows.map(function (r) { return "- " + r.title + (tail ? ": " + tail(r) : ""); }) : ["- (tidak ada)"]; };
    var today = new Date().toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" });
    return ["Update " + today + " · " + label, "Selesai hari ini:"].concat(titles(done), ["Sedang dikerjakan:"], titles(doing), ["Menunggu:"], titles(waiting, waitsFor)).join(NL);
  }
  // A range instead of today (gemini-config-23). Done and worked on are read from when each ticket's status moved; what
  // waits is the state now and says so, because the board does not record who was waiting on a past day.
  var dayOf = function (iso) {
    if (!iso) return "";
    var d = new Date(iso);
    var two = function (n) { return n < 10 ? "0" + n : String(n); };
    return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
  };
  var sayDay = function (day) { var p = day.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2]).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" }); };
  function rangeText(project, label, range) {
    var all = recapOf(project);
    var now = dayOf(new Date().toISOString());
    var within = function (iso) { var day = dayOf(iso); return day !== "" && day >= range.from && day <= range.to; };
    var done = all.filter(function (r) { return r.status === "done" && within(r.done_at); });
    var reachesToday = range.from <= now && range.to >= now;
    var worked = all.filter(function (r) {
      if (done.indexOf(r) !== -1 || r.status === "cancelled") return false;
      var moved = (r.moves || []).some(function (m) { return (m.to === "doing" || m.to === "review") && within(m.at); });
      return moved || (reachesToday && r.column === "doing");
    });
    var waiting = inColumn(all, ["waiting", "review"]);
    var period = range.from === range.to ? sayDay(range.from) : sayDay(range.from) + " – " + sayDay(range.to);
    if (!done.length && !worked.length && !waiting.length) return "Tidak ada yang berjalan di " + label + " pada rentang ini (" + period + ").";
    var titles = function (rows, tail) { return rows.length ? rows.map(function (r) { return "- " + r.title + (tail ? ": " + tail(r) : ""); }) : ["- (tidak ada)"]; };
    return ["Update " + period + " · " + label, "Selesai:"].concat(titles(done), ["Dikerjakan:"], titles(worked), ["Menunggu (saat ini):"], titles(waiting, waitsFor)).join(NL);
  }
  function showRecap(title, text) {
    var d = document.querySelector("dialog[data-recap]");
    if (!d) {
      d = document.createElement("dialog");
      d.className = "recap";
      d.setAttribute("data-recap", "");
      d.setAttribute("aria-labelledby", "recap-title");
      var h = document.createElement("h3");
      h.id = "recap-title";
      h.setAttribute("data-recap-title", "");
      var box = document.createElement("textarea");
      box.readOnly = true;
      box.rows = 14;
      box.setAttribute("data-recap-text", "");
      box.setAttribute("aria-labelledby", "recap-title");
      var foot = document.createElement("div");
      foot.className = "recap-foot";
      var status = document.createElement("span");
      status.setAttribute("data-recap-status", "");
      status.setAttribute("role", "status");
      var copy = document.createElement("button");
      copy.type = "button";
      copy.className = "chip";
      copy.textContent = "Copy";
      copy.setAttribute("data-recap-copy", "");
      var close = document.createElement("button");
      close.type = "button";
      close.className = "chip";
      close.textContent = "Close";
      // Copying can be refused (a page opened from disk, an old browser): the text is then selected for a manual copy.
      copy.addEventListener("click", function () {
        var done = function (ok) { status.textContent = ok ? "Copied." : "Select the text and copy it."; if (!ok) { box.focus(); box.select(); } };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(box.value).then(function () { done(true); }, function () { done(false); });
        else done(false);
      });
      close.addEventListener("click", function () { d.close(); });
      foot.appendChild(status);
      foot.appendChild(copy);
      foot.appendChild(close);
      d.appendChild(h);
      d.appendChild(box);
      d.appendChild(foot);
      document.body.appendChild(d);
    }
    d.querySelector("[data-recap-title]").textContent = title;
    d.querySelector("[data-recap-text]").value = text;
    d.querySelector("[data-recap-status]").textContent = "";
    d.showModal();
  }
  function recapEntries(out) {
    var projects = recapProjects();
    if (!projects.length) return;
    var view = onTicket() && window.__board ? window.__board.tickets[decodeURIComponent(location.hash.slice(1))] : null;
    var here = view && view.recap ? view.recap.project : projects.length === 1 ? projects[0][0] : null;
    [["Where were we", "tadi sampai mana lanjut ringkasan proyek", whereText, false], ["Daily update", "update harian mingguan bulanan standup laporan kabar rentang tanggal", dailyText, true]].forEach(function (entry) {
      var go = function (project) {
        var label = (projects.filter(function (p) { return p[0] === project; })[0] || [project, project])[1];
        var show = function (range) { showRecap(entry[0] + " · " + label, entry[2](project, label, range)); };
        if (entry[3] && window.__boardFilters && window.__boardFilters.pickRange) window.__boardFilters.pickRange(show);
        else show(null);
      };
      if (here) out.push({ label: entry[0], words: entry[1], run: function () { go(here); } });
      else out.push({ label: entry[0], words: entry[1], open: function () { return choices(entry[0] + ": which project", projects, null, go); } });
    });
  }
  // The folders of the board, each as "Hide <name>" or "Show <name>" (gemini-config-22). Marked "stay": run() keeps the
  // menu on this list and draws it again, because hiding folders is rarely one choice.
  function folderChoices() {
    var f = filters();
    var hidden = f.read().hiddenFolders;
    var options = f.folders().map(function (name) {
      var isHidden = hidden.indexOf(name) !== -1;
      return { label: (isHidden ? "Show " : "Hide ") + name, stay: folderChoices, run: function () { f.setFolder(name, isHidden); } };
    });
    if (hidden.length) options.unshift({ label: "Show all folders", stay: folderChoices, run: f.showAllFolders });
    return { title: hidden.length ? "Folders: " + hidden.length + " hidden" : "Folders: all shown", options: options };
  }
  // Every setting shows its current value, so what is active can be read in the menu itself (owner, 2026-11-12).
  function settings() {
    var out = [];
    var f = filters();
    if (onTicket()) out.push({ label: "Back to the board", words: "kembali papan balik", run: function () { location.hash = "#board"; } });
    // Only when Aether Board serves the board (terminal-script sets __aetherTerminal). One "Resume" entry per claude
    // session of the ticket, latest first, named by its first prompt; then a new claude (projects-personal-5, -7). The
    // terminal page at /?ticket=<key>[&session=<id>] asks before it opens anything.
    if (onTicket() && window.__aetherTerminal) {
      var ticketKey = decodeURIComponent(location.hash.slice(1));
      var view = window.__board && window.__board.tickets[ticketKey];
      var known = window.__aetherTerminal.sessions(ticketKey);
      ((view && view.sessions) || []).slice().sort(function (a, b) { return a.last_at < b.last_at ? 1 : a.last_at > b.last_at ? -1 : 0; }).forEach(function (s) {
        var info = known.filter(function (k) { return k.id === s.id; })[0] || {};
        out.push({ label: "Resume: " + (info.label || "session " + s.id.slice(0, 8)) + (info.state === "waiting" ? " · waiting for you" : info.active ? " · active" : ""),
          words: "lanjut lanjutkan sesi claude resume terminal", run: function () {
            location.href = "/?ticket=" + encodeURIComponent(ticketKey) + "&session=" + encodeURIComponent(s.id); } });
      });
      out.push({ label: "New claude for this ticket", words: "terminal buka tab claude baru sesi",
        run: function () { location.href = "/?ticket=" + encodeURIComponent(ticketKey); } });
      // Tabs of this ticket whose claude has exited pile up; the terminal page names them and asks first (aether-board-6).
      if ((view && view.sessions || []).length) out.push({ label: "Close idle terminal tabs", words: "tutup tab terminal bersih rapikan",
        run: function () { location.href = "/?ticket=" + encodeURIComponent(ticketKey) + "&close=idle"; } });
      // Aether Board's own pages: the owner's sentence typed on /reply goes to board-tools as it is (aether-board-10),
      // and /diff shows what the ticket's branch changed (aether-board-9).
      out.push({ label: "Accept, send back or answer", words: "terima kembalikan jawab balas review selesai done",
        run: function () { location.href = "/reply?ticket=" + encodeURIComponent(ticketKey); } });
      if (view && view.branch) out.push({ label: "View changes", words: "diff perubahan lihat kode branch",
        run: function () { location.href = "/diff?ticket=" + encodeURIComponent(ticketKey); } });
    }
    // A pasted message becomes an idea on Aether Board's /idea page (aether-board-13).
    if (!onTicket() && window.__aetherTerminal) out.push({ label: "New idea", words: "ide baru catat intake pesan", run: function () { location.href = "/idea"; } });
    // The log of what was sent to the phone, and the switch for this browser (aether-board-7).
    if (window.__aetherTerminal) out.push({ label: "Notifications", words: "notifikasi pemberitahuan push", run: function () { location.href = "/notifications"; } });
    if (f) {
      var s = f.read();
      out.push({ label: "Project: " + s.projectLabel, words: "pilih proyek", open: function () { return choices("Project", f.projects(), s.project, f.setProject); } });
      if (f.folders().length) out.push({ label: s.hiddenFolders.length ? "Folders: " + s.hiddenFolders.length + " hidden" : "Folders: all shown", words: "folder sembunyikan kecualikan exclude fokus tampilkan", open: folderChoices });
      out.push({ label: "Date: " + s.dateLabel, words: "rentang tanggal waktu", run: f.openDates });
      if (s.from) out.push({ label: "Clear the date range", words: "hapus tanggal", run: f.clearDates });
      if (s.title.trim()) out.push({ label: 'Clear the title filter "' + s.title.trim() + '"', words: "hapus judul cari", run: function () { f.setTitle(""); } });
      out.push({ label: "Sort: " + s.sortLabel, words: "urutkan urutan", open: function () { return choices("Sort by", f.sorts(), s.sort, f.setSort, f.defaults.sort); } });
      out.push({ label: "Order: " + (s.dir === "asc" ? "ascending" : "descending"), words: "balik arah urutkan urutan terbalik", open: function () { return choices("Order", [["desc", "Descending"], ["asc", "Ascending"]], s.dir, f.setDir, f.defaults.dir); } });
    }
    recapEntries(out);
    out.push({ label: "Theme: " + themeNow(), words: "tema terang gelap sistem", open: function () {
      // System is the theme a page starts with when nothing is stored.
      return choices("Theme", THEMES, themeNow().toLowerCase(), function (value) { var button = document.querySelector('[data-theme-set="' + value + '"]'); if (button) button.click(); }, "system");
    } });
    return out;
  }
  function tickets() {
    var data = window.__board;
    if (!data) return [];
    return Object.keys(data.tickets).map(function (key) {
      var title = plain(data.tickets[key].title);
      return { label: key + " · " + title, key: key, title: title, run: function () { location.hash = "#" + encodeURIComponent(key); } };
    });
  }
  function choose(index) {
    active = Math.max(0, Math.min(index, options.length - 1));
    Array.prototype.forEach.call(list.children, function (item, n) { item.setAttribute("aria-selected", String(n === active)); });
    var current = list.children[active];
    input.setAttribute("aria-activedescendant", current ? current.id : "");
    if (current) current.scrollIntoView({ block: "nearest" });
  }
  // Every word typed must appear in the label or its Indonesian keywords. On the board the typed text is also offered as a
  // title filter, after the settings that match it; tickets join the list once something is typed.
  function render() {
    var text = input.value.trim();
    var words = text.toLowerCase().split(/\\s+/).filter(Boolean);
    var match = function (option) { var label = (option.label + " " + (option.words || "")).toLowerCase(); return words.every(function (word) { return label.indexOf(word) !== -1; }); };
    var f = filters();
    if (sub) options = sub.options.filter(match);
    else {
      options = settings().filter(match);
      if (f && text) options.push({ label: 'Show titles containing "' + text + '"', run: function () { f.setTitle(text); } });
      if (words.length) options = options.concat(tickets().filter(match).slice(0, 8));
    }
    heading.hidden = !sub;
    heading.textContent = sub ? sub.title : "";
    input.setAttribute("placeholder", sub ? "Filter this list" : HINT);
    input.setAttribute("aria-label", sub ? sub.title : HINT);
    list.replaceChildren();
    options.forEach(function (option, index) {
      var item = document.createElement("li");
      item.id = "palette-option-" + index;
      item.setAttribute("role", "option");
      var label = document.createElement("span");
      label.setAttribute("data-label", "");
      if (option.key) {
        var key = document.createElement("span");
        key.className = "palette-key";
        key.textContent = option.key;
        var title = document.createElement("span");
        title.lang = "id";
        title.textContent = option.title;
        label.append(key, " · ", title);
      } else label.textContent = option.label;
      item.appendChild(label);
      [["current", option.current], ["default", option.standard]].forEach(function (flag) {
        if (!flag[1]) return;
        var mark = document.createElement("span");
        mark.className = "palette-current";
        mark.setAttribute("data-" + flag[0], "");
        mark.textContent = flag[0];
        item.appendChild(mark);
      });
      // Keep the focus in the input while the pointer picks an option.
      item.addEventListener("mousedown", function (event) { event.preventDefault(); });
      item.addEventListener("click", function () { choose(index); run(); });
      list.appendChild(item);
    });
    empty.hidden = options.length > 0;
    choose(0);
  }
  // A setting with a list opens it inside the menu; anything else closes the menu first, which hands the focus back,
  // and then acts from there.
  function run() {
    var option = options[active];
    if (!option) return;
    if (option.open) { sub = option.open(); input.value = ""; render(); input.focus(); return; }
    if (option.stay) { var keep = active; option.run(); sub = option.stay(); input.value = ""; render(); choose(keep); input.focus(); return; }
    dialog.close();
    option.run();
  }
  function back() { sub = null; input.value = ""; render(); }
  function open() {
    if (dialog.open || document.querySelector("dialog[open]")) return;
    sub = null;
    input.value = "";
    render();
    dialog.showModal();
    input.focus();
  }
  input.addEventListener("input", render);
  input.addEventListener("keydown", function (event) {
    if (event.key === "ArrowDown") { event.preventDefault(); choose(active + 1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); choose(active - 1); }
    else if (event.key === "Enter") { event.preventDefault(); run(); }
    // Inside a list, Escape (or Backspace on an empty input) steps back to the settings instead of closing the menu.
    else if (sub && (event.key === "Escape" || (event.key === "Backspace" && input.value === ""))) { event.preventDefault(); back(); }
  });
  dialog.addEventListener("close", function () { sub = null; });
  dialog.addEventListener("click", function (event) {
    var box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
  document.addEventListener("click", function (event) { if (event.target.closest && event.target.closest("[data-palette-open]")) open(); });
  // The board's date dialog goes back to this menu when it is cancelled.
  window.__openMenu = open;
  // Ctrl+/ (Cmd+/ on a Mac). Chrome keeps Ctrl+K for its address bar even when the page has focus (tried 2026-11-12).
  // No shortcut is a single printable key, so typing never triggers one (WCAG 2.2 2.1.4).
  document.addEventListener("keydown", function (event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.code === "Slash" || event.key === "/")) {
      event.preventDefault();
      if (dialog.open) dialog.close(); else open();
      return;
    }
    // Escape on a ticket goes back to the board, unless it is closing something first (a menu, a list or a dialog).
    if (event.key === "Escape" && !event.defaultPrevented && onTicket() && !document.querySelector("dialog[open]") && !document.querySelector("[data-picker-panel]:not([hidden])")) {
      location.hash = "#board";
    }
  });
})();
</script>`;

/** The one page. Its sections and header slots are empty; the view script fills them from data.js. */
function makeShell(template, build) {
  const sections = [
    section("filters", 0, "Filters", '      <div data-slot="filters"></div>', true),
    section("board", 1, "Board", '      <div data-slot="board"></div>', true),
    section("ticket", 2, "Ticket", '      <div data-slot="ticket"></div>', true).replace('<section id="ticket" class="bare">', '<section id="ticket" class="bare" hidden>'),
  ].join("\n\n");
  const start = template.indexOf('<section id="ringkasan">');
  const end = template.indexOf('<footer class="doc">');
  if (start === -1 || end === -1) throw new UsageError("the doc-tools template changed shape: cannot find the first section or the footer");
  let html = `${template.slice(0, start)}${sections.trimStart()}\n\n    ${template.slice(end)}`;
  // The theme switch moves into the header card; the toolbar row it came from is dropped.
  const themeSwitch = /<div class="theme-switch"[^]*?<\/div>/.exec(html);
  if (!themeSwitch) throw new UsageError("the doc-tools template changed shape: cannot find the theme switch");
  html = swap(html, /\s*<div class="toolbar">[^]*?<div class="theme-switch"[^]*?<\/div>\s*<\/div>/, "");
  // The header keeps the title, and on a ticket its key, project, status and dates: an app page, not a document cover.
  html = swap(html, /\s*<p class="lede">[^]*?<\/p>/, "");
  html = swap(html, /\s*<ul class="meta">[^]*?<\/ul>/, '\n        <ul class="meta" data-slot="meta" hidden></ul>');
  html = swap(html, /\s*<p class="eyebrow">[^]*?<\/p>/, '\n        <p class="eyebrow" data-slot="eyebrow" hidden></p>');
  html = swap(html, "</header>", `  ${themeSwitch[0]}\n    </header>`);
  // The template's own labels are Indonesian; the board speaks English.
  html = swap(html, /<html lang="[a-z-]+"/, '<html lang="en"');
  for (const [from, to] of [['aria-label="Daftar isi"', 'aria-label="Contents"'], ["<p>Isi</p>", "<p>Contents</p>"], ["<summary>Daftar isi</summary>", "<summary>Contents</summary>"],
    ['aria-label="Tema halaman"', 'aria-label="Page theme"'], [">Terang<", ">Light<"], [">Gelap<", ">Dark<"], [">Sistem<", ">System<"]]) html = swap(html, from, to);
  for (const [key, value] of Object.entries({ JUDUL_TAB: "Aetheris Board", JUDUL: "Aetheris Board" })) html = swap(html, `{{${key}}}`, value);
  // No footer line: on the board nothing sits below the columns, and a ticket ends with its history.
  html = swap(html, /\s*<footer class="doc">[^]*?<\/footer>/, "");
  html = swap(html, "</head>", `${PAGE_STYLE}\n</head>`);
  html = swap(html, "</main>", `${PALETTE_DIALOG}\n${PALETTE_BUTTON}\n  </main>`);
  html = swap(html, "<body>", '<body class="view-board">');
  return swap(html, "</body>", `${PAGE_SCRIPT}\n${WATCH_SCRIPT}\n${VIEW_SCRIPT}\n${TERMINAL_SCRIPT}\n${PALETTE_SCRIPT}\n<!-- ${REPORT_MARK} build=${build} -->\n</body>`);
}

// Files this tool writes into the pages folder. data.js and stamp.js start with this line, index.html ends with REPORT_MARK.
const DATA_MARK = "// board-tools data";
const DOC_ASSETS = path.join(HERE, "..", "..", "meta-prd", "assets");

/** What a ticket shows when it is open: the header slots and the sections below them. */
function ticketView(t, followers) {
  return {
    tab: `${t.key} ${esc(t.title)}`,
    title: say(t.title),
    eyebrow: `Ticket ${t.key} · ${esc(t.group)} / ${esc(t.name)} · ${STATUS_LABEL[t.status]}`,
    meta: [t.type ? `<li><b>Type</b> ${esc(t.type)}</li>` : "", t.branch ? `<li><b>Branch</b> <code>${esc(t.branch)}</code></li>` : "",
      ...mergedInto(t).map((branch) => `<li><b>Merged into</b> <code>${esc(branch)}</code></li>`),
      `<li><b>Created</b> ${showDate(t.created_at)}</li>`, `<li><b>Updated</b> ${showDate(t.updated_at)}</li>`,
      (t.sessions || []).length ? `<li><b>Claude</b> ${t.sessions.length} session${t.sessions.length > 1 ? "s" : ""}</li>` : ""].filter(Boolean).join(""),
    // For the command menu: one "Resume" entry per session when Aether Board serves the board (projects-personal-7).
    sessions: (t.sessions || []).map((s) => ({ id: s.id, first_at: s.first_at, last_at: s.last_at })),
    branch: t.branch || "",
    // For "Where were we" and "Daily update" in the command menu (personal-aether-board-15): plain text, never HTML.
    recap: { project: t.project, label: `${t.group} / ${t.name}`, title: t.title, status: t.status, column: columnOf(t), done_when: t.done_when || [],
      questions: (t.decisions || []).filter(isPending).map((d) => d.question), sessions: (t.sessions || []).length,
      note: (t.history || []).filter((h) => h.note).map((h) => ({ at: h.at, text: h.note })).pop() || null,
      moves: (t.history || []).filter((h) => h.to).map((h) => ({ at: h.at, to: h.to })),
      done_at: ((t.history || []).filter((h) => h.to === "done").pop() || {}).at || "" },
    body: ticketSections(t, followers),
  };
}

/**
 * Writes the pages folder: index.html (one page, rebuilt only when the tool or the doc style changes), data.js (the
 * board and every ticket, rewritten each time), and stamp.js (what open pages watch, written last).
 * Throws without writing anything if a file there is not ours to replace or the page fails the checker.
 */
function buildSite(db, dir, everything) {
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) throw new UsageError(`the pages go into a folder, and this is a file: ${dir}`);
  const ours = (name, mark) => { const file = path.join(dir, name); return !fs.existsSync(file) || fs.readFileSync(file, "utf8").includes(mark); };
  for (const [name, mark] of [["index.html", REPORT_MARK], ["data.js", DATA_MARK], ["stamp.js", "window.__boardStamp"]]) {
    if (!ours(name, mark)) throw new UsageError(`refusing to overwrite a file this tool did not write: ${path.join(dir, name)}`);
  }

  const tickets = db.prepare(`${SELECT} ORDER BY t.id DESC`).all().map((row) => ({ ...rowToTicket(row), sessions: sessionsOf(db, row.id) }));
  const projects = db.prepare("SELECT key, grp, name FROM projects ORDER BY grp, name").all();
  // The page only changes when this tool or the shared doc style does, so it is rebuilt (and checked) only then.
  const build = createHash("sha1").update(fs.readFileSync(fileURLToPath(import.meta.url))).update(fs.readFileSync(DOC_TOOLS))
    .update(fs.readFileSync(path.join(DOC_ASSETS, "doc-template.html"))).update(fs.readFileSync(path.join(DOC_ASSETS, "component-gallery.html"))).digest("hex").slice(0, 12);
  const index = path.join(dir, "index.html");
  const shellCurrent = !everything && fs.existsSync(index) && fs.readFileSync(index, "utf8").includes(`<!-- ${REPORT_MARK} build=${build} -->`);

  fs.mkdirSync(dir, { recursive: true });
  if (!shellCurrent) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "board-report-"));
    try {
      const seed = path.join(scratch, "seed.html");
      const made = spawnSync(process.execPath, [DOC_TOOLS, "new", seed], { encoding: "utf8" });
      if (made.status !== 0) throw new UsageError(`doc-tools new failed: ${(made.stdout || "") + (made.stderr || "")}`);
      const draft = path.join(scratch, "index.html");
      fs.writeFileSync(draft, makeShell(fs.readFileSync(seed, "utf8"), build));
      const checked = spawnSync(process.execPath, [DOC_TOOLS, "check", draft], { encoding: "utf8" });
      if (checked.status !== 0) throw new Refused(`index.html does not pass doc-tools check; nothing written\n${(checked.stdout || "") + (checked.stderr || "")}`);
      fs.copyFileSync(draft, index);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  // A ticket's stamp moves when the ticket changes or gains a follow-up; the board's moves when anything does.
  const followersOf = (t) => tickets.filter((other) => other.project === t.project && other.follows === t.number).map((other) => other.key).sort();
  const stampOf = (t) => createHash("sha1").update(`${build} ${t.updated_at} ${followersOf(t).join(",")}`).digest("hex").slice(0, 16);
  const stamps = { board: createHash("sha1").update(build).update(tickets.map((t) => `${t.key}:${stampOf(t)}`).join("|")).update(projects.map((p) => p.key).join("|")).digest("hex").slice(0, 16),
    tickets: Object.fromEntries(tickets.map((t) => [t.key, stampOf(t)])) };
  const board = boardFragments(tickets, projects);
  const data = { stamps, filters: board.filters, board: board.board, tickets: Object.fromEntries(tickets.map((t) => [t.key, ticketView(t, followersOf(t))])) };
  const temp = path.join(dir, `data.js.${process.pid}.tmp`);
  fs.writeFileSync(temp, `${DATA_MARK}\nwindow.__boardData && window.__boardData(${JSON.stringify(data)});\n`);
  fs.renameSync(temp, path.join(dir, "data.js"));
  // Pages from the time every ticket had its own file are ours to clear away.
  for (const name of fs.readdirSync(dir)) {
    if (/^ticket-\d+\.html$/.test(name) && fs.readFileSync(path.join(dir, name), "utf8").includes(REPORT_MARK)) fs.rmSync(path.join(dir, name));
  }
  // Written last, so a page that sees the new stamp always finds the new data already in place.
  fs.writeFileSync(path.join(dir, "stamp.js"), `window.__boardStamp && window.__boardStamp(${JSON.stringify(stamps)});\n`);
  return { dir, shell: shellCurrent ? "unchanged" : "written", projects: projects.length, tickets: tickets.length, waiting: tickets.filter((t) => ["waiting", "review"].includes(columnOf(t))).length };
}

async function cmdReport(args) {
  const out = option(args, "--out");
  const everything = flag(args, "--all");
  const done = buildSite(await openDb(), out ? path.resolve(out) : SITE_DIR, everything);
  console.log(`board written: ${path.join(done.dir, "index.html")} (page ${done.shell}, data rewritten)`);
  console.log(`${done.projects} project(s), ${done.tickets} ticket(s), ${done.waiting} need the owner (a question to answer, an agent decision to see, or work to check)`);
  return 0;
}

// Commands that change what the pages show. After each of them the pages beside the board file are brought
// up to date, so nobody has to remember to run "report".
const WRITES = ["project", "add", "approve", "decide", "source", "unverified", "verify", "link", "review", "set", "note", "session", "merged"];

async function refreshPages() {
  try {
    buildSite(await openDb(), SITE_DIR, false);
  } catch (error) {
    // The data is already saved. A page that could not be written must not make the command look failed.
    console.error(`warning: the change is saved, but the pages were not updated (${error.message.split("\n")[0]}); run "report" to see why`);
  }
}

const COMMANDS = { project: cmdProject, add: cmdAdd, approve: cmdApprove, decide: cmdDecide, source: cmdSource, unverified: cmdUnverified, verify: cmdVerify, link: cmdLink, review: cmdReview, set: cmdSet, note: cmdNote, session: cmdSession, merged: cmdMerged, hook: cmdHook, list: cmdList, show: cmdShow, search: cmdSearch, export: cmdExport, report: cmdReport };
const [command, ...rest] = process.argv.slice(2);
try {
  if (!COMMANDS[command]) throw new UsageError(`usage: board-tools.mjs <${Object.keys(COMMANDS).join("|")}> ...`);
  const action = rest[0];
  process.exitCode = await COMMANDS[command](rest);
  if (process.exitCode === 0 && WRITES.includes(command) && !(command === "project" && action === "list")) await refreshPages();
} catch (error) {
  if (error instanceof Refused) { console.error(`refused:\n${error.message.split("\n").map((l) => `  - ${l}`).join("\n")}`); process.exitCode = 1; }
  else if (error instanceof UsageError) { console.error(`error: ${error.message}`); process.exitCode = 2; }
  else throw error;
}
