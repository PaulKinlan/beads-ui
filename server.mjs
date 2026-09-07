// beads-ui server v2 — live beads DB as source of truth (epic chrome-agent-platform-rd94.1)
// READS:  GET /api/issues?db=cap|journal  → fresh `bd export --all` (20s cache),
//         enriched server-side with children[] + typed dependency edges per issue.
// WRITES: POST /api/write/{comment,update,close,reopen} — bd shell-outs through a
//         single-flight serialized queue (embedded Dolt dislikes concurrent writers),
//         validated against the current export, audited to writes-audit.jsonl.
// Read-only by default; the cap/journal DBs are only mutated via /api/write/*.
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFile, appendFile, mkdir, writeFile } from "node:fs/promises";
const run = promisify(execFile);

const DBS = {
  cap: "/home/paulkinlan/chrome-agent-platform",
  journal: "/home/paulkinlan/journal",
};
const TTL = 20_000;
const cache = new Map(); // db -> {at, data}

// Defense-in-depth (security review, 2026-09-07): every client-supplied issue id
// must match the bead-id shape BEFORE any export lookup or bd invocation.
const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const validId = (id) => typeof id === "string" && ID_RE.test(id);

// ---- commit linkage (rd94.6) ----
// Fleet conventions: merger close_reason "MERGED @ <sha> — …" (authoritative);
// lanes post candidate 40/7-13-hex SHAs in comments. Every candidate SHA is
// verified against the cap git repo (git cat-file) before being called "landed".
const REPO_WEB = "https://github.com/PaulKinlan/chrome-agent-platform";
const SHA_RE = /\b[0-9a-f]{7,40}\b/g;
const MERGED_RE = /^\s*(?:MERGED|LANDED)\b[^\n]*?@\s*([0-9a-f]{7,40})/i;
// "landed" is time-sensitive (merges happen while the server runs), so verified
// classifications expire: 5-minute TTL. Cache value: "main" | "branch" | false.
const SHA_TTL = 5 * 60_000;
const shaCache = new Map(); // sha -> {v: "main"|"branch"|false, at: epoch}
const shaFresh = (s) => { const e = shaCache.get(s); return e && Date.now() - e.at < SHA_TTL ? e.v : undefined; };

// exists in repo AND reachable from origin/main = landed; exists = branch-only;
// false = not a real object (typo/hallucinated/ambiguous short sha).
function existsOnMain(sha) {
  return new Promise((resolve) => {
    execFile("git", ["-C", DBS.cap, "merge-base", "--is-ancestor", sha, "origin/main"], (err) => resolve(err ? "branch" : "main"));
  });
}

const aliasCache = new Map(); // short sha -> full sha | "" (unresolvable)

// Resolve abbreviated SHAs to full commit SHAs. Per-SHA rev-parse (quiet):
// batch rev-parse ABORTS at the first unresolvable arg, silently skipping the
// rest — that bug misclassified real landings. Shorts are few; parallel is fine.
async function resolveShas(shas) {
  const uniq = [...new Set(shas.filter((s) => !aliasCache.has(s)))];
  const now = Date.now();
  for (const s of uniq) if (/^[0-9a-f]{40}$/.test(s)) aliasCache.set(s, s);
  const shorts = uniq.filter((s) => /^[0-9a-f]{7,39}$/.test(s));
  await Promise.all(shorts.map((s) => new Promise((res) => {
    execFile("git", ["-C", DBS.cap, "rev-parse", "--verify", "--quiet", `${s}^{commit}`], (err, stdout) => {
      const full = (stdout || "").trim();
      const ok = !err && /^[0-9a-f]{40}$/.test(full);
      aliasCache.set(s, ok ? full : "");
      if (!ok) shaCache.set(s, { v: false, at: now });
      res();
    });
  })));
}

async function verifyShas(shas) {
  const uniq = [...new Set(shas)];
  const todo = uniq.filter((s) => shaFresh(s) === undefined);
  if (!todo.length) return uniq;
  const existing = await new Promise((resolve) => {
    const p = spawn("git", ["-C", DBS.cap, "cat-file", "--batch-check"], { stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    p.stdout.on("data", (d) => { buf += d; });
    p.on("close", () => resolve(buf.split("\n").map((l) => l.split(/\s+/)).filter(([sha, kind]) => sha && /^[0-9a-f]{7,40}$/.test(sha) && kind === "commit").map(([sha]) => sha)));
    p.on("error", () => resolve([]));
    p.stdin.end(todo.join("\n"));
  });
  const existingSet = new Set(existing);
  const now = Date.now();
  for (const s of todo) if (!existingSet.has(s)) shaCache.set(s, { v: false, at: now });
  for (const s of existing) shaCache.set(s, { v: await existsOnMain(s), at: now });
  return uniq;
}

function candidateShas(issue) {
  // close_reason + most recent comments carry landing info; cap volume per issue.
  const texts = [issue.close_reason || ""];
  for (const c of (issue.comments || []).slice(-3)) texts.push(c.text || "");
  const out = [];
  for (const t of texts) for (const m of t.matchAll(SHA_RE)) out.push(m[0]);
  return [...new Set(out)].slice(0, 12);
}

function json(out) {
  try { return JSON.parse(out); } catch { return null; }
}

async function rawIssues(db) {
  const dir = DBS[db];
  if (!dir) return [];
  const { stdout } = await run("bd", ["-C", dir, "export", "--all"], { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  return stdout.split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean)
    .filter((r) => r._type === "issue" && r.id);
}

// Enrich: parent->children (from parent-child dep edges), typed dep edges, landed linkage.
async function enrich(rows) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const childrenOf = new Map(); // parentId -> [childId]
  for (const r of rows) {
    for (const d of r.dependencies || []) {
      if (d.type === "parent-child") {
        // child r.id depends_on parent d.depends_on_id
        if (!childrenOf.has(d.depends_on_id)) childrenOf.set(d.depends_on_id, []);
        childrenOf.get(d.depends_on_id).push(r.id);
      }
    }
  }
  for (const r of rows) {
    const deps = { blocks: [], blockedBy: [], related: [], discoveredFrom: [], duplicates: [], parentChild: [] };    for (const d of r.dependencies || []) {
      const to = d.depends_on_id;
      if (d.type === "blocks") deps.blocks.push(to);            // r blocks to
      else if (d.type === "parent-child") deps.parentChild.push(to);
      else if (d.type === "related") deps.related.push(to);
      else if (d.type === "discovered-from") deps.discoveredFrom.push(to);
      else if (d.type === "duplicates") deps.duplicates.push(to);
    }
    // blockedBy: other issues whose "blocks" edge points at r
    for (const o of rows) {
      if (o.id === r.id) continue;
      for (const d of o.dependencies || []) {
        if (d.type === "blocks" && d.depends_on_id === r.id) deps.blockedBy.push(o.id);
      }
    }
    const kids = childrenOf.get(r.id) || [];
    r._deps = deps;
    r._children = kids.sort();
    r._isChild = deps.parentChild.length > 0 && kids.length === 0 ? true : deps.parentChild.length > 0;
    r._parents = deps.parentChild;
    r._mergedSha = MERGED_RE.exec(r.close_reason || "")?.[1] || null;
    r._candidates = r.status === "closed" ? candidateShas(r) : [];
    // closed blocking: is r blocked by a still-open issue?
    r._openBlockedBy = deps.blockedBy.filter((id) => byId.get(id)?.status !== "closed");
  }
  // commit linkage: verify candidate SHAs of closed issues against the git repo.
  // "landed" = reachable from origin/main; "branchOnly" = real commit, never landed.
  const closedRows = rows.filter((r) => r.status === "closed");
  const allCandidates = closedRows.flatMap((r) => [r._mergedSha, ...r._candidates].filter(Boolean));
  await resolveShas(allCandidates);
  const resolved = allCandidates.map((s) => aliasCache.get(s) || s);
  await verifyShas(resolved);
  const cls = (s) => { const f = aliasCache.get(s); return shaFresh(f || s) || false; };
  const toObj = (s) => { const f = aliasCache.get(s) || s; return { sha: f, short: s, url: `${REPO_WEB}/commit/${f}`, where: cls(s) }; };
  for (const r of closedRows) {
    const refs = [...new Set([r._mergedSha, ...r._candidates].filter(Boolean))];
    const key = (s) => aliasCache.get(s) || s;
    const uniqBy = (arr) => [...new Map(arr.map((o) => [key(o.sha), o])).values()];
    const onMain = uniqBy(refs.filter((s) => cls(s) === "main").map(toObj));
    const branchOnly = uniqBy(refs.filter((s) => cls(s) === "branch").map(toObj));
    const unverified = [...new Set(refs.filter((s) => cls(s) === false))];
    const mergedFull = r._mergedSha ? (aliasCache.get(r._mergedSha) || r._mergedSha) : null;
    const mergedShaOnMain = r._mergedSha && cls(r._mergedSha) === "main" ? { sha: mergedFull, url: `${REPO_WEB}/commit/${mergedFull}` } : null;
    r._landed = { merged: mergedShaOnMain, commits: onMain, branchOnly, unverified, linked: onMain.length > 0 };
  }
  for (const r of rows) if (r.status !== "closed") r._landed = null;
  return rows;
}

async function issues(db) {
  const hit = cache.get(db);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  const data = enrich(await rawIssues(db));
  cache.set(db, { at: Date.now(), data });
  return data;
}

// ---- single-flight write queue ----
let writeChain = Promise.resolve();
function queued(fn) {
  const next = writeChain.then(fn, fn);
  writeChain = next.catch(() => {});
  return next;
}

async function audit(entry) {
  try { await appendFile(new URL("./writes-audit.jsonl", import.meta.url), JSON.stringify(entry) + "\n"); } catch {}
}

function bdRun(db, args) {
  return new Promise((resolve) => {
    execFile("bd", ["-C", DBS[db], ...args], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, err: err?.message ?? null, stdout, stderr });
    });
  });
}

function bdWriteQ(db, args, actor, what) {
  return queued(async () => {
    const r = await bdRun(db, args);
    await audit({ at: new Date().toISOString(), db, args, actor, what, ok: r.ok, err: r.err });
    return r;
  });
}

const WRITE_WHITELIST = {
  async comment(db, b) {
    if (!validId(b.id) || !b.text) throw new Error("id and text required");
    return bdWriteQ(db, ["comment", b.id, String(b.text).slice(0, 20000)], b.actor, "comment");
  },
  async close(db, b) {
    if (!validId(b.id)) throw new Error("id required");
    const args = ["close", b.id];
    if (b.reason) args.push("--reason", String(b.reason).slice(0, 2000));
    return bdWriteQ(db, args, b.actor, "close");
  },
  async reopen(db, b) {
    if (!validId(b.id)) throw new Error("id required");
    return bdWriteQ(db, ["reopen", b.id], b.actor, "reopen");
  },
  async update(db, b) {
    if (!validId(b.id)) throw new Error("id required");
    const args = ["update", b.id];
    if (b.status === "in_progress") args.push("--status", "in_progress");
    if (b.status === "open") args.push("--status", "open");
    if (b.priority !== undefined && /^[0-4]$/.test(String(b.priority))) args.push("-p", String(b.priority));
    if (b.assignee) args.push("--assignee", String(b.assignee).slice(0, 200));
    if (b.claim) args.push("--claim");
    if (args.length <= 2) throw new Error("nothing to update");
    return bdWriteQ(db, args, b.actor, "update");
  },
  // Agent queue: assign N issues to an agent in one dispatch (rd94.5).
  // Per issue: bd update --assignee <agent> --add-label queued, plus a routing comment.
  async queue(db, b) {
    const ids = Array.isArray(b.ids) ? b.ids.filter(validId).slice(0, 50) : [];
    const agent = String(b.agent || "").trim().slice(0, 80);
    if (!ids.length) throw new Error("ids required");
    if (!agent) throw new Error("agent required");
    const rows = await issues(db);
    const known = new Set(rows.map((r) => r.id));
    const results = [];
    for (const id of ids) {
      if (!known.has(id)) { results.push({ id, ok: false, err: "unknown issue" }); continue; }
      const upd = await bdWriteQ(db, ["update", id, "--assignee", agent, "--add-label", "queued"], b.actor, `queue(assign ${agent})`);
      let cmt = { ok: true };
      if (upd.ok && b.note !== false) {
        cmt = await bdWriteQ(db, ["comment", id, `Queued for ${agent} by ${b.actor || "ui"} at ${new Date().toISOString()}`], b.actor, "queue(comment)");
      }
      results.push({ id, ok: upd.ok && cmt.ok, err: upd.err || cmt.err || null });
    }
    return { ok: results.every((r) => r.ok), results };
  },
};

// Debounced auto-commit of the audit log (append-only evidence in git, per coord).
let commitTimer = null;
function auditCommit() {
  if (commitTimer) return;
  commitTimer = setTimeout(() => {
    commitTimer = null;
    const dir = new URL(".", import.meta.url).pathname;
    execFile("git", ["-C", dir, "add", "writes-audit.jsonl"], (err) => {
      if (err) return console.error("audit commit add:", err.message);
      execFile("git", ["-C", dir, "commit", "-q", "-m", `audit log @ ${new Date().toISOString()}`], () => {});
    });
  }, 30_000);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    // Screenshot/image upload (rd94.7): raw bytes, metadata via query string.
    // Stored under uploads/, linked as a comment with an internal /uploads/ path.
    if (req.method === "POST" && url.pathname === "/api/upload") {
      const id = url.searchParams.get("id") || "";
      const db = DBS[url.searchParams.get("db")] ? url.searchParams.get("db") : "cap";
      const name = (url.searchParams.get("name") || "screenshot.png").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
      if (!validId(id)) { res.writeHead(400); res.end(JSON.stringify({ ok: false, err: "bad id" })); return; }
      if (!/\.(png|jpe?g|gif|webp)$/i.test(name)) { res.writeHead(400); res.end(JSON.stringify({ ok: false, err: "png/jpg/gif/webp only" })); return; }
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; if (size > 10 * 1024 * 1024) { res.writeHead(413); res.end(JSON.stringify({ ok: false, err: "max 10MB" })); return; } chunks.push(c); }
      const rows = await issues(db);
      if (!rows.some((r) => r.id === id)) { res.writeHead(400); res.end(JSON.stringify({ ok: false, err: `unknown issue ${id}` })); return; }
      await mkdir(new URL("./uploads/", import.meta.url), { recursive: true });
      const file = `${Date.now()}-${name}`;
      await writeFile(new URL(`./uploads/${file}`, import.meta.url), Buffer.concat(chunks));
      const actor = url.searchParams.get("actor") || "ui";
      const caption = (url.searchParams.get("caption") || "").slice(0, 2000);
      const text = `${caption ? caption + "\n\n" : ""}![${name}](/uploads/${file})`;
      const r = await WRITE_WHITELIST.comment(db, { id, text, actor });
      cache.delete(db);
      auditCommit();
      res.writeHead(r.ok ? 200 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: r.ok, err: r.err, file }));
      return;
    }
    if (url.pathname.startsWith("/uploads/") && /^\/uploads\/[0-9]+-[a-zA-Z0-9._-]+$/.test(url.pathname)) {
      // fixed content-type by extension; path shape prevents traversal
      const ext = url.pathname.split(".").pop().toLowerCase();
      const type = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[ext];
      if (!type) { res.writeHead(404); res.end(); return; }
      try {
        const data = await readFile(new URL("." + url.pathname, import.meta.url));
        res.writeHead(200, { "content-type": type, "cache-control": "max-age=31536000, immutable" });
        res.end(data);
      } catch { res.writeHead(404); res.end(); }
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/write/")) {
      const op = url.pathname.slice("/api/write/".length);
      const fn = WRITE_WHITELIST[op];
      if (!fn) { res.writeHead(404); res.end(JSON.stringify({ ok: false, err: "unknown write op" })); return; }
      let body = "";
      for await (const c of req) body += c;
      const b = json(body) || {};
      const db = DBS[b.db] ? b.db : "cap";
      // validate issue exists in current export (queue validates its own id list)
      if (["comment", "close", "reopen", "update"].includes(op)) {
        const rows = await issues(db);
        if (!rows.some((r) => r.id === b.id)) { res.writeHead(400); res.end(JSON.stringify({ ok: false, err: `unknown issue ${b.id}` })); return; }
      }
      const r = await fn(db, b);
      cache.delete(db); // next read is fresh
      auditCommit();
      res.writeHead(r.ok ? 200 : 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: r.ok, err: r.err, results: r.results, output: (r.stdout || r.stderr || "").slice(0, 2000) }));
      return;
    }
    if (url.pathname === "/api/issues") {
      const rows = await issues(url.searchParams.get("db") || "cap");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(rows));
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(await readFile(new URL("./index.html", import.meta.url)));
      return;
    }
    res.writeHead(404); res.end();
  } catch (e) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(e?.message ?? e));
  }
});
server.listen(Number(process.env.PORT) || 7777, process.env.HOST || "100.67.21.109", () => console.log(`beads-ui v2 on http://${process.env.HOST || "100.67.21.109"}:${process.env.PORT || 7777}`));
