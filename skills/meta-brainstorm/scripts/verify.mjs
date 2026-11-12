// Fetches each source page raw and checks that the concept term literally appears in it.
// Usage: node verify.mjs <sources.tsv> <outDir>
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const [, , listPath, outDir] = process.argv;
mkdirSync(outDir, { recursive: true });
const rows = readFileSync(listPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => l.split("\t"));
const cache = new Map();
const results = [];

function toText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
}

for (const [id, url, term] of rows) {
  let body = cache.get(url);
  let status = "cached";
  if (body === undefined) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (concept-check)" }, redirect: "follow" });
      status = String(res.status);
      body = res.ok ? await res.text() : "";
    } catch (err) {
      status = "error: " + (err instanceof Error ? err.message : String(err));
      body = "";
    }
    cache.set(url, body);
    await new Promise((r) => setTimeout(r, 700));
  }
  const text = toText(body);
  const lower = text.toLowerCase();
  const at = lower.indexOf(term.toLowerCase());
  let hits = 0;
  for (let i = lower.indexOf(term.toLowerCase()); i >= 0; i = lower.indexOf(term.toLowerCase(), i + 1)) hits++;
  const snippet = at >= 0 ? text.slice(Math.max(0, at - 80), at + term.length + 100).trim() : "";
  results.push({ id, url, term, status, bytes: body.length, hits, snippet });
  console.log(`${hits > 0 ? "OK  " : "MISS"} ${id.padEnd(16)} ${status.padEnd(6)} hits=${String(hits).padEnd(4)} ${url}`);
}
writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
console.log(`\n${results.filter((r) => r.hits > 0).length} of ${results.length} matched`);
