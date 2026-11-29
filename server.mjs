// beads-ui server — visual dashboard and Kanban board for Beads (bd) issue tracking
// READS:  GET /api/dbs           → list discovered/configured beads boards
//         GET /api/issues?db=... → fresh `bd export --all` (20s cache),
//                                  enriched server-side with children[] + typed dependency edges.
//         GET /api/events?db=... → Server-Sent Events stream from `bd events tail --follow`
//                                  or optional `bd serve` HTTP API (`/v0/beads/events:watch`).
// WRITES: POST /api/write/{comment,update,claim,close,reopen,queue,journal} — bd shell-outs
//                                  through a single-flight serialized queue, validated and audited.
// UPLOADS: POST /api/upload      → stores screenshots under uploads/, served with fixed type.

import http from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFile, appendFile, mkdir, writeFile } from "node:fs/promises";
import { readdirSync, existsSync, statSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const runExecFile = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const DEFAULT_TTL_MS = 20_000;
const SHA_TTL_MS = 5 * 60_000;

export const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
export const SHA_RE = /\b[0-9a-f]{7,40}\b/g;
export const MERGED_RE = /^\s*(?:MERGED|LANDED)\b[^\n]*?@\s*([0-9a-f]{7,40})/i;

export function validId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

/** Validate an optional `bd serve` base URL (http/https, no embedded credentials). */
export function validateServeUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

// ── CONFIGURATION LOADING ───────────────────────────────────────────────────
export function loadConfig({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  homedir = os.homedir(),
  baseDir = __dirname,
} = {}) {
  let configPath = env.BEADS_CONFIG || null;
  const cliDirs = [];
  let cliHost = null;
  let cliPort = null;
  let cliServeUrl = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--config" || arg === "-c") && argv[i + 1]) {
      configPath = argv[++i];
    } else if ((arg === "--host" || arg === "-h") && argv[i + 1]) {
      cliHost = argv[++i];
    } else if ((arg === "--port" || arg === "-p") && argv[i + 1]) {
      cliPort = Number(argv[++i]);
    } else if (arg === "--serve-url" && argv[i + 1]) {
      cliServeUrl = argv[++i];
    } else if (arg === "--dir" && argv[i + 1]) {
      cliDirs.push(argv[++i]);
    } else if (!arg.startsWith("-")) {
      cliDirs.push(arg);
    }
  }

  const configCandidates = configPath
    ? [configPath]
    : [
        path.join(cwd, "beads-ui.json"),
        path.join(baseDir, "beads-ui.json"),
        path.join(homedir, ".config", "beads-ui", "config.json"),
      ];

  let fileConfig = {};
  for (const cPath of configCandidates) {
    if (existsSync(cPath)) {
      try {
        const raw = readFileSync(cPath, "utf8");
        fileConfig = JSON.parse(raw);
        break;
      } catch (e) {
        console.warn(`Warning: failed to parse config from ${cPath}: ${e.message}`);
      }
    }
  }

  const expand = (p) => {
    if (!p || typeof p !== "string") return "";
    if (p === "~") return homedir;
    if (p.startsWith("~/")) return path.join(homedir, p.slice(2));
    return path.resolve(cwd, p);
  };

  const envDirs = env.BEADS_DIRS
    ? env.BEADS_DIRS.split(/[,:]/).map((s) => s.trim()).filter(Boolean)
    : [];

  const envScanDirs = env.BEADS_SCAN_DIRS
    ? env.BEADS_SCAN_DIRS.split(/[,:]/).map((s) => s.trim()).filter(Boolean)
    : null;

  const explicitDirs = [...cliDirs, ...envDirs, ...(fileConfig.dirs || [])].map(expand);

  const explicitDbs = {};
  if (fileConfig.databases && typeof fileConfig.databases === "object") {
    for (const [k, v] of Object.entries(fileConfig.databases)) {
      explicitDbs[k] = expand(v);
    }
  }

  const rawServeUrl = cliServeUrl || env.BEADS_SERVE_URL || fileConfig.serveUrl || null;
  const serveUrl = validateServeUrl(rawServeUrl);
  const serveUrls = {};
  if (fileConfig.serveUrls && typeof fileConfig.serveUrls === "object") {
    for (const [k, v] of Object.entries(fileConfig.serveUrls)) {
      const valid = validateServeUrl(v);
      if (valid) serveUrls[k] = valid;
    }
  }

  const host = cliHost || env.HOST || fileConfig.host || "127.0.0.1";
  const parsedPort = cliPort ?? (env.PORT !== undefined ? Number(env.PORT) : fileConfig.port);
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535
    ? parsedPort
    : 7777;
  const scanDepth = Number(env.BEADS_SCAN_DEPTH) || fileConfig.scanDepth || 3;

  const defaultScanDirs = explicitDirs.length || Object.keys(explicitDbs).length
    ? []
    : [cwd, homedir];
  const rawScanDirs = envScanDirs || fileConfig.scanDirs || defaultScanDirs;
  const scanDirs = rawScanDirs.map(expand).filter(Boolean);

  const denyDirs = new Set([
    "worktrees",
    ".cache",
    ".local",
    "node_modules",
    ".npm",
    "tmp",
    "uploads",
    ...(fileConfig.denyDirs || []),
  ]);

  const aliases = { ...(fileConfig.aliases || {}) };

  return {
    host,
    port,
    scanDepth,
    scanDirs,
    denyDirs,
    explicitDirs,
    explicitDbs,
    aliases,
    serveUrl,
    serveUrls,
    auditGitCommit: Boolean(fileConfig.auditGitCommit),
    rebaselineMs: Number(env.BEADS_REBASELINE_MS) || 120_000,
  };
}

// ── DATABASE DISCOVERY & PURE HELPERS ───────────────────────────────────────

/**
 * The database a directory holds, or null with the reason it is not one.
 *
 * "Has a .beads directory" is not "is a database": bd needs a config and a Dolt database, and a
 * directory missing either is excluded BY NAME here rather than rendered as an empty board later.
 */
export function dbNameIn(dir) {
  const beads = path.join(dir, ".beads");
  if (!existsSync(path.join(beads, "config.yaml"))) {
    return { dbName: null, why: "no beads configuration (config.yaml)" };
  }
  let entries;
  try {
    entries = readdirSync(path.join(beads, "embeddeddolt"), { withFileTypes: true });
  } catch {
    return { dbName: null, why: "no embeddeddolt directory" };
  }
  const db = entries.find(
    (e) => e.isDirectory() && existsSync(path.join(beads, "embeddeddolt", e.name, ".dolt")),
  );
  if (!db) return { dbName: null, why: "no Dolt database under .beads/embeddeddolt" };
  return { dbName: db.name };
}

export function isJournalEnabled(dir) {
  if (!dir) return false;
  const cfgPath = path.join(dir, ".beads", "config.yaml");
  try {
    if (!existsSync(cfgPath)) return false;
    const raw = readFileSync(cfgPath, "utf8");
    return /^\s*events-journal\s*:\s*(?:true|"true"|'true'|1|yes)\s*(?:#.*)?$/mi.test(raw);
  } catch {
    return false;
  }
}

const safeDirs = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
};

export function discoverDatabases(config) {
  const found = [];
  const excluded = [];

  // 1. Explicit databases from config
  for (const [key, dir] of Object.entries(config.explicitDbs || {})) {
    if (existsSync(path.join(dir, ".beads"))) {
      const { dbName, why } = dbNameIn(dir);
      if (dbName) found.push({ dir, dbName, key });
      else excluded.push({ dir, reason: why });
    } else {
      excluded.push({ dir, reason: "configured directory does not contain a .beads tracker" });
    }
  }

  // 2. Explicit directories from CLI/env
  for (const dir of config.explicitDirs || []) {
    if (existsSync(path.join(dir, ".beads"))) {
      const { dbName, why } = dbNameIn(dir);
      if (dbName) found.push({ dir, dbName, key: path.basename(dir) });
      else excluded.push({ dir, reason: why });
    } else {
      excluded.push({ dir, reason: "specified directory does not contain a .beads tracker" });
    }
  }

  // 3. Auto-discovery across scanDirs
  const denyDirs = config.denyDirs || new Set();
  const scanDepth = config.scanDepth ?? 3;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.startsWith(".") && entry.name !== ".beads") continue;
      if (depth > 0 && denyDirs.has(entry.name)) {
        if (entry.name === "worktrees") {
          for (const wt of safeDirs(full)) {
            if (existsSync(path.join(wt, ".beads"))) {
              excluded.push({ dir: wt, reason: "a per-worktree copy of a project's tracker" });
            }
          }
        }
        continue;
      }
      if (existsSync(path.join(full, ".beads"))) {
        const { dbName, why } = dbNameIn(full);
        const isCanonical =
          existsSync(path.join(full, ".git")) && statSync(path.join(full, ".git")).isDirectory();
        if (!isCanonical) {
          excluded.push({
            dir: full,
            reason: "not a canonical checkout (.git is a file: a linked worktree, or no repo at all)",
          });
        } else if (!dbName) {
          excluded.push({ dir: full, reason: why });
        } else {
          found.push({ dir: full, dbName, key: path.basename(full) });
        }
      }
      if (depth < scanDepth) walk(full, depth + 1);
    }
  };

  for (const sDir of config.scanDirs || []) {
    if (existsSync(sDir)) walk(sDir, 0);
  }

  // Deduplicate: the first canonical checkout of a database name wins
  const seen = new Map();
  const dbs = [];
  for (const hit of found.sort((a, b) => a.dir.length - b.dir.length || a.dir.localeCompare(b.dir))) {
    const already = seen.get(hit.dbName);
    if (already) {
      excluded.push({ dir: hit.dir, reason: `the same tracker as ${already} (database '${hit.dbName}')` });
      continue;
    }
    seen.set(hit.dbName, hit.dir);
    dbs.push(hit);
  }

  const map = Object.create(null);
  const meta = Object.create(null);
  for (const { dir, dbName, key: customKey } of dbs) {
    const key = customKey || path.basename(dir);
    map[key] = dir;
    meta[key] = { label: path.basename(dir), dir, dbName };
  }

  return { dbs, map, meta, excluded };
}

export function candidateShas(issue) {
  const texts = [issue.close_reason || ""];
  for (const c of (issue.comments || []).slice(-3)) texts.push(c.text || "");
  const out = [];
  for (const t of texts) {
    for (const m of t.matchAll(SHA_RE)) out.push(m[0]);
  }
  return [...new Set(out)].slice(0, 12);
}

/** Parse a single SSE frame (separated by blank lines) into { event, id, data }. */
export function parseSseFrame(rawFrame) {
  let event = "message";
  let id = null;
  const dataLines = [];
  for (const rawLine of rawFrame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(":")) continue;
    const idx = rawLine.indexOf(":");
    const field = idx === -1 ? rawLine : rawLine.slice(0, idx);
    let value = idx === -1 ? "" : rawLine.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "id") id = value;
    else if (field === "data") dataLines.push(value);
  }
  if (!dataLines.length) return null;
  return { event, id, data: dataLines.join("\n") };
}

/**
 * Apply a single `bd events` journal record to an in-memory board map.
 * Each `issue` payload from Beads 1.3.0 carries the full state after the change, with
 * `is_blocked` omitted when false. Comments and dependencies are preserved from previous state
 * unless explicitly included in the event payload.
 */
export function applyJournalRecord(board, rec) {
  if (!rec || typeof rec.seq !== "number") return false;
  if (rec.seq <= board.seq) return false;
  board.seq = rec.seq;

  const op = rec.op;
  const issueId = rec.issue_id;
  if (!issueId) return true;

  if (op === "create") {
    const raw = rec.issue || { id: issueId };
    board.rawById.set(issueId, {
      ...raw,
      id: raw.id || issueId,
      comments: Array.isArray(raw.comments) ? [...raw.comments] : [],
      dependencies: Array.isArray(raw.dependencies) ? [...raw.dependencies] : [],
      is_blocked: Boolean(raw.is_blocked),
    });
  } else if (op === "update" || op === "close") {
    const prev = board.rawById.get(issueId) || {};
    const raw = rec.issue || {};
    const base = rec.issue ? { id: issueId, ...raw } : { ...prev, id: issueId };
    const updated = {
      ...base,
      comments: Array.isArray(raw.comments) ? [...raw.comments] : (prev.comments || []),
      dependencies: Array.isArray(raw.dependencies) ? [...raw.dependencies] : (prev.dependencies || []),
      is_blocked: Boolean(raw.is_blocked),
    };
    if (updated.status !== "closed") {
      delete updated.closed_at;
      delete updated.close_reason;
    }
    board.rawById.set(issueId, updated);
  } else if (op === "comment") {
    let issue = board.rawById.get(issueId);
    if (!issue) {
      issue = {
        ...(rec.issue || { id: issueId }),
        id: rec.issue?.id || issueId,
        comments: [],
        dependencies: [],
        is_blocked: Boolean(rec.issue?.is_blocked),
      };
      board.rawById.set(issueId, issue);
    } else if (rec.issue) {
      const prevComments = issue.comments || [];
      const prevDeps = issue.dependencies || [];
      issue = {
        ...rec.issue,
        id: rec.issue.id || issueId,
        comments: Array.isArray(rec.issue.comments) ? [...rec.issue.comments] : prevComments,
        dependencies: Array.isArray(rec.issue.dependencies) ? [...rec.issue.dependencies] : prevDeps,
        is_blocked: Boolean(rec.issue.is_blocked),
      };
      board.rawById.set(issueId, issue);
    }
    if (rec.comment && rec.comment.id) {
      const comments = issue.comments || [];
      const idx = comments.findIndex((c) => c.id === rec.comment.id);
      if (idx >= 0) comments[idx] = rec.comment;
      else comments.push(rec.comment);
      issue.comments = comments;
    }
  } else if (op === "dep_add") {
    let issue = board.rawById.get(issueId);
    if (!issue) {
      issue = {
        ...(rec.issue || { id: issueId }),
        id: rec.issue?.id || issueId,
        comments: [],
        dependencies: [],
        is_blocked: Boolean(rec.issue?.is_blocked),
      };
      board.rawById.set(issueId, issue);
    } else if (rec.issue) {
      const prevComments = issue.comments || [];
      const prevDeps = issue.dependencies || [];
      issue = {
        ...rec.issue,
        id: rec.issue.id || issueId,
        comments: Array.isArray(rec.issue.comments) ? [...rec.issue.comments] : prevComments,
        dependencies: Array.isArray(rec.issue.dependencies) ? [...rec.issue.dependencies] : prevDeps,
        is_blocked: Boolean(rec.issue.is_blocked),
      };
      board.rawById.set(issueId, issue);
    }
    if (rec.dep && rec.dep.target && rec.dep.kind) {
      const deps = issue.dependencies || [];
      const exists = deps.some((d) => d.depends_on_id === rec.dep.target && d.type === rec.dep.kind);
      if (!exists) {
        deps.push({
          issue_id: issueId,
          depends_on_id: rec.dep.target,
          type: rec.dep.kind,
          created_at: rec.ts || new Date().toISOString(),
          created_by: rec.actor || "",
          metadata: rec.dep.metadata || "{}",
        });
        issue.dependencies = deps;
      }
    }
  } else if (op === "dep_remove") {
    let issue = board.rawById.get(issueId);
    if (!issue) {
      issue = {
        ...(rec.issue || { id: issueId }),
        id: rec.issue?.id || issueId,
        comments: [],
        dependencies: [],
        is_blocked: Boolean(rec.issue?.is_blocked),
      };
      board.rawById.set(issueId, issue);
    } else if (rec.issue) {
      const prevComments = issue.comments || [];
      const prevDeps = issue.dependencies || [];
      issue = {
        ...rec.issue,
        id: rec.issue.id || issueId,
        comments: Array.isArray(rec.issue.comments) ? [...rec.issue.comments] : prevComments,
        dependencies: Array.isArray(rec.issue.dependencies) ? [...rec.issue.dependencies] : prevDeps,
        is_blocked: Boolean(rec.issue.is_blocked),
      };
      board.rawById.set(issueId, issue);
    }
    if (rec.dep && rec.dep.target && rec.dep.kind && issue.dependencies) {
      issue.dependencies = issue.dependencies.filter(
        (d) => !(d.depends_on_id === rec.dep.target && d.type === rec.dep.kind),
      );
    }
  } else if (op === "delete") {
    board.rawById.delete(issueId);
    for (const other of board.rawById.values()) {
      if (other.dependencies) {
        other.dependencies = other.dependencies.filter((d) => d.depends_on_id !== issueId);
      }
    }
  }
  return true;
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readTextBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

// ── APPLICATION FACTORY ─────────────────────────────────────────────────────
export function createBeadsApp(config, deps = {}) {
  const baseDir = deps.baseDir ?? __dirname;
  const uploadsDir = deps.uploadsDir ?? path.join(baseDir, "uploads");
  const auditFile = deps.auditFile ?? path.join(baseDir, "writes-audit.jsonl");
  const indexFile = deps.indexFile ?? path.join(baseDir, "index.html");
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const checkJournalEnabled = deps.isJournalEnabled ?? isJournalEnabled;

  const execBd = deps.execBd ?? ((args, opts = {}) =>
    runExecFile("bd", args, {
      timeout: opts.timeout ?? 30_000,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    }));

  const spawnBd = deps.spawnBd ?? ((args) =>
    spawn("bd", args, { stdio: ["ignore", "pipe", "pipe"] }));

  const discovered = discoverDatabases(config);
  const DBS = discovered.map;
  const DB_META = discovered.meta;
  const DB_EXCLUDED = discovered.excluded;

  const cache = new Map(); // db -> {at, data}
  const boards = new Map(); // db -> boardState

  function serveUrlFor(db) {
    if (!db) return null;
    return config.serveUrls?.[db] || config.serveUrl || null;
  }

  /** Resolve a query parameter to a key: aliases first, then discovered set, then default. */
  function dbKey(param) {
    const asked = String(param ?? "");
    const alias = config.aliases?.[asked];
    if (alias && DBS[alias]) return alias;
    if (DBS[asked]) return asked;
    return Object.keys(DBS)[0] ?? null;
  }

  // ── COMMIT LINKAGE (per-repo, race-free) ──────────────────────────────────
  const repoWebCache = new Map(); // dir -> url | null
  function repoWeb(dir) {
    if (!dir) return null;
    if (repoWebCache.has(dir)) return repoWebCache.get(dir);
    let url = null;
    try {
      const out = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], {
        encoding: "utf8",
      }).trim();
      const m = out.match(/github\.com[:/](.+?)(?:\.git)?$/);
      if (m) url = `https://github.com/${m[1]}`;
    } catch {
      url = null;
    }
    repoWebCache.set(dir, url);
    return url;
  }

  const shaCache = new Map(); // `${dir}\0${sha}` -> {v: "main"|"branch"|false, at: epoch}
  const aliasCache = new Map(); // `${dir}\0${shortSha}` -> full sha | ""
  const shaKey = (dir, sha) => `${dir}\0${sha}`;
  const shaFresh = (dir, s) => {
    const e = shaCache.get(shaKey(dir, s));
    return e && Date.now() - e.at < SHA_TTL_MS ? e.v : undefined;
  };

  function existsOnMain(sha, dir) {
    if (!dir) return Promise.resolve(false);
    return new Promise((resolve) => {
      execFile("git", ["-C", dir, "merge-base", "--is-ancestor", sha, "origin/main"], (err) =>
        resolve(err ? "branch" : "main"),
      );
    });
  }

  async function resolveShas(shas, dir) {
    if (!dir || deps.skipGitLinkage) return;
    const uniq = [...new Set(shas.filter((s) => !aliasCache.has(shaKey(dir, s))))];
    const now = Date.now();
    for (const s of uniq) {
      if (/^[0-9a-f]{40}$/.test(s)) aliasCache.set(shaKey(dir, s), s);
    }
    const shorts = uniq.filter((s) => /^[0-9a-f]{7,39}$/.test(s));
    await Promise.all(
      shorts.map(
        (s) =>
          new Promise((res) => {
            execFile(
              "git",
              ["-C", dir, "rev-parse", "--verify", "--quiet", `${s}^{commit}`],
              (err, stdout) => {
                const full = (stdout || "").trim();
                const ok = !err && /^[0-9a-f]{40}$/.test(full);
                aliasCache.set(shaKey(dir, s), ok ? full : "");
                if (!ok) shaCache.set(shaKey(dir, s), { v: false, at: now });
                res();
              },
            );
          }),
      ),
    );
  }

  async function verifyShas(shas, dir) {
    if (!dir || deps.skipGitLinkage) return shas;
    const uniq = [...new Set(shas)];
    const todo = uniq.filter((s) => shaFresh(dir, s) === undefined);
    if (!todo.length) return uniq;
    const existing = await new Promise((resolve) => {
      const p = spawn("git", ["-C", dir, "cat-file", "--batch-check"], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      let buf = "";
      p.stdout.on("data", (d) => {
        buf += d;
      });
      p.on("close", () =>
        resolve(
          buf
            .split("\n")
            .map((l) => l.split(/\s+/))
            .filter(([sha, kind]) => sha && /^[0-9a-f]{7,40}$/.test(sha) && kind === "commit")
            .map(([sha]) => sha),
        ),
      );
      p.on("error", () => resolve([]));
      p.stdin.end(todo.join("\n"));
    });
    const existingSet = new Set(existing);
    const now = Date.now();
    for (const s of todo) {
      if (!existingSet.has(s)) shaCache.set(shaKey(dir, s), { v: false, at: now });
    }
    for (const s of existing) {
      shaCache.set(shaKey(dir, s), { v: await existsOnMain(s, dir), at: now });
    }
    return uniq;
  }

  async function rawIssues(db) {
    const dir = DBS[db];
    if (!dir) throw new Error(`no directory for board '${db}'`);
    const { stdout, stderr } = await execBd(["-C", dir, "export", "--all"], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    if (stdout.trim() === "") {
      // bd's own words are the reason, and they arrive on stderr. A permissions warning is NOT a
      // failure (a real board can be world-readable); a missing configuration or database IS.
      const diagnostic = String(stderr ?? "")
        .split("\n")
        .filter((l) =>
          /no beads configuration|using default database name|no such|not found|cannot|error/i.test(l),
        )
        .join(" ");
      if (diagnostic) throw new Error(diagnostic.trim());
    }
    return stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => parseJsonSafe(l))
      .filter(Boolean)
      .filter((r) => r._type === "issue" && r.id);
  }

  async function enrich(rows, dir) {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const childrenOf = new Map();
    for (const r of rows) {
      for (const d of r.dependencies || []) {
        if (d.type === "parent-child") {
          if (!childrenOf.has(d.depends_on_id)) childrenOf.set(d.depends_on_id, []);
          childrenOf.get(d.depends_on_id).push(r.id);
        }
      }
    }
    for (const r of rows) {
      const depsObj = {
        blocks: [],
        blockedBy: [],
        related: [],
        discoveredFrom: [],
        duplicates: [],
        parentChild: [],
      };
      for (const d of r.dependencies || []) {
        const to = d.depends_on_id;
        if (d.type === "blocks") depsObj.blocks.push(to);
        else if (d.type === "parent-child") depsObj.parentChild.push(to);
        else if (d.type === "related") depsObj.related.push(to);
        else if (d.type === "discovered-from") depsObj.discoveredFrom.push(to);
        else if (d.type === "duplicates") depsObj.duplicates.push(to);
      }
      for (const o of rows) {
        if (o.id === r.id) continue;
        for (const d of o.dependencies || []) {
          if (d.type === "blocks" && d.depends_on_id === r.id) depsObj.blockedBy.push(o.id);
        }
      }
      const kids = childrenOf.get(r.id) || [];
      r._deps = depsObj;
      r._children = kids.sort();
      r._isChild = depsObj.parentChild.length > 0;
      r._parents = depsObj.parentChild;
      r._mergedSha = MERGED_RE.exec(r.close_reason || "")?.[1] || null;
      r._candidates = r.status === "closed" ? candidateShas(r) : [];
      r._openBlockedBy = depsObj.blockedBy.filter((id) => byId.get(id)?.status !== "closed");
    }

    const closedRows = rows.filter((r) => r.status === "closed");
    const allCandidates = closedRows.flatMap((r) => [r._mergedSha, ...r._candidates].filter(Boolean));
    await resolveShas(allCandidates, dir);
    const resolved = allCandidates.map((s) => aliasCache.get(shaKey(dir, s)) || s);
    await verifyShas(resolved, dir);
    const cls = (s) => {
      const f = aliasCache.get(shaKey(dir, s));
      return shaFresh(dir, f || s) || false;
    };
    const repo = deps.skipGitLinkage ? null : repoWeb(dir);
    const toObj = (s) => {
      const f = aliasCache.get(shaKey(dir, s)) || s;
      return {
        sha: f,
        short: s,
        url: repo ? `${repo}/commit/${f}` : null,
        where: cls(s),
      };
    };
    for (const r of closedRows) {
      const refs = [...new Set([r._mergedSha, ...r._candidates].filter(Boolean))];
      const key = (s) => aliasCache.get(shaKey(dir, s)) || s;
      const uniqBy = (arr) => [...new Map(arr.map((o) => [key(o.sha), o])).values()];
      const onMain = uniqBy(refs.filter((s) => cls(s) === "main").map(toObj));
      const branchOnly = uniqBy(refs.filter((s) => cls(s) === "branch").map(toObj));
      const unverified = [...new Set(refs.filter((s) => cls(s) === false))];
      const mergedFull = r._mergedSha
        ? (aliasCache.get(shaKey(dir, r._mergedSha)) || r._mergedSha)
        : null;
      const mergedShaOnMain =
        r._mergedSha && cls(r._mergedSha) === "main"
          ? { sha: mergedFull, url: repo ? `${repo}/commit/${mergedFull}` : null }
          : null;
      r._landed = {
        merged: mergedShaOnMain,
        commits: onMain,
        branchOnly,
        unverified,
        linked: onMain.length > 0,
      };
    }
    for (const r of rows) {
      if (r.status !== "closed") r._landed = null;
    }
    return rows;
  }

  // ── PER-BOARD STATE & LIVE EVENT STREAMING ────────────────────────────────
  function getBoard(db) {
    let b = boards.get(db);
    if (!b) {
      b = {
        db,
        rawById: new Map(),
        enriched: null,
        at: 0,
        seq: 0,
        tailProc: null,
        serveAbort: null,
        reconnectTimer: null,
        rebaselineTimer: null,
        idleTimer: null,
        clients: new Set(),
        rebaselining: null,
        pendingEvents: [],
        debounceTimer: null,
      };
      boards.set(db, b);
    }
    return b;
  }

  function broadcastSSE(board, event, data) {
    if (!board.clients || !board.clients.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of board.clients) {
      try {
        client.write(payload);
      } catch {}
    }
  }

  async function readJournalHeadSeq(db, sinceSeq = 0) {
    const dir = DBS[db];
    if (!dir) return 0;

    const sUrl = serveUrlFor(db);
    if (sUrl && fetchFn) {
      try {
        const res = await fetchFn(`${sUrl}/v0/beads/events?since=${sinceSeq}&limit=500`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 410 && sinceSeq > 0) {
          return readJournalHeadSeq(db, 0);
        }
        if (res.ok) {
          const data = await res.json();
          if (typeof data?.head === "number") return data.head;
          if (Array.isArray(data?.records) && data.records.length) {
            const last = data.records[data.records.length - 1];
            if (typeof last?.seq === "number") return last.seq;
          }
          return sinceSeq;
        }
      } catch {
        // Fall through to CLI when `bd serve` is not reachable
      }
    }

    if (!checkJournalEnabled(dir)) return 0;
    try {
      const { stdout } = await execBd(["-C", dir, "events", "tail", "--since", String(sinceSeq)], {
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const lines = (stdout || "").split("\n").filter(Boolean);
      let head = sinceSeq;
      for (let i = lines.length - 1; i >= 0; i--) {
        const rec = parseJsonSafe(lines[i]);
        if (rec && typeof rec.seq === "number") {
          head = rec.seq;
          break;
        }
      }
      return head;
    } catch (err) {
      if (String(err?.stderr || "").includes("events_journal_truncated") && sinceSeq > 0) {
        return readJournalHeadSeq(db, 0);
      }
      return sinceSeq;
    }
  }

  function cloneRawIssues(board) {
    return [...board.rawById.values()].map((r) => ({
      ...r,
      comments: [...(r.comments || [])],
      dependencies: [...(r.dependencies || [])],
    }));
  }

  async function flushBoardEnrich(board, lastOp, lastIssueId) {
    const dir = DBS[board.db];
    board.enriched = await enrich(cloneRawIssues(board), dir);
    board.at = Date.now();
    cache.set(board.db, { at: board.at, data: board.enriched });
    broadcastSSE(board, "update", {
      seq: board.seq,
      op: lastOp,
      issue_id: lastIssueId,
      at: board.at,
      issues: board.enriched,
    });
  }

  async function syncJournalTail(db) {
    const dir = DBS[db];
    const board = getBoard(db);
    if (!dir || !board.enriched) return false;

    const sUrl = serveUrlFor(db);
    if (sUrl && fetchFn) {
      try {
        const res = await fetchFn(`${sUrl}/v0/beads/events?since=${board.seq}&limit=500`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 410) {
          board.seq = 0;
          try {
            await rebaselineBoard(db);
          } catch {}
          return false;
        }
        if (res.status === 409) return false;
        if (res.ok) {
          const payload = await res.json();
          const records = Array.isArray(payload?.records) ? payload.records : [];
          let applied = 0;
          let lastOp = "update";
          let lastIssueId = null;
          for (const rec of records) {
            if (applyJournalRecord(board, rec)) {
              applied++;
              lastOp = rec.op || lastOp;
              lastIssueId = rec.issue_id || lastIssueId;
            }
          }
          if (applied > 0) {
            clearTimeout(board.debounceTimer);
            board.debounceTimer = null;
            await flushBoardEnrich(board, lastOp, lastIssueId);
          }
          return applied > 0;
        }
      } catch {
        // Fall through to CLI tail
      }
    }

    if (!checkJournalEnabled(dir)) return false;
    try {
      const { stdout } = await execBd(["-C", dir, "events", "tail", "--since", String(board.seq)], {
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const lines = (stdout || "").split("\n").filter(Boolean);
      let applied = 0;
      let lastOp = "update";
      let lastIssueId = null;
      for (const line of lines) {
        const rec = parseJsonSafe(line);
        if (applyJournalRecord(board, rec)) {
          applied++;
          lastOp = rec.op || lastOp;
          lastIssueId = rec.issue_id || lastIssueId;
        }
      }
      if (applied > 0) {
        clearTimeout(board.debounceTimer);
        board.debounceTimer = null;
        await flushBoardEnrich(board, lastOp, lastIssueId);
      }
      return applied > 0;
    } catch (err) {
      if (String(err?.stderr || "").includes("events_journal_truncated")) {
        board.seq = 0;
        try {
          await rebaselineBoard(db);
        } catch {}
      }
      return false;
    }
  }

  function scheduleEnrich(board, lastOp, lastIssueId) {
    clearTimeout(board.debounceTimer);
    board.debounceTimer = setTimeout(async () => {
      board.debounceTimer = null;
      try {
        await flushBoardEnrich(board, lastOp, lastIssueId);
      } catch (e) {
        console.error(`Error enriching board ${board.db}:`, e);
      }
    }, 40);
  }

  async function rebaselineBoard(db) {
    const board = getBoard(db);
    if (board.rebaselining) return board.rebaselining;

    board.rebaselining = (async () => {
      const dir = DBS[db];
      if (!dir) throw new Error(`no directory for board '${db}'`);
      const enabled = checkJournalEnabled(dir);
      let headSeq = 0;
      if (enabled || serveUrlFor(db)) {
        try {
          headSeq = await readJournalHeadSeq(db, board.seq);
        } catch {}
      }
      const rows = await rawIssues(db);
      board.rawById = new Map(
        rows.map((r) => [
          r.id,
          {
            ...r,
            comments: r.comments || [],
            dependencies: r.dependencies || [],
          },
        ]),
      );
      if (headSeq > board.seq) board.seq = headSeq;
      if (board.pendingEvents.length) {
        const pending = board.pendingEvents.filter((e) => e.seq > board.seq);
        board.pendingEvents = [];
        for (const rec of pending) {
          applyJournalRecord(board, rec);
        }
      }
      board.enriched = await enrich(cloneRawIssues(board), dir);
      board.at = Date.now();
      cache.set(db, { at: board.at, data: board.enriched });
      broadcastSSE(board, "snapshot", {
        seq: board.seq,
        journalEnabled: enabled,
        at: board.at,
        issues: board.enriched,
      });
      return board.enriched;
    })();

    try {
      return await board.rebaselining;
    } finally {
      board.rebaselining = null;
    }
  }

  function ingestJournalRecord(board, rec) {
    if (!rec || typeof rec.seq !== "number") return;
    if (board.rebaselining) {
      board.pendingEvents.push(rec);
    } else if (applyJournalRecord(board, rec)) {
      scheduleEnrich(board, rec.op, rec.issue_id);
    }
  }

  function startServeWatcher(db, sUrl) {
    const board = getBoard(db);
    if (board.serveAbort || board.clients.size === 0) return;

    const ac = new AbortController();
    board.serveAbort = ac;

    (async () => {
      try {
        const headers = { accept: "text/event-stream" };
        if (board.seq > 0) headers["Last-Event-ID"] = String(board.seq);
        const res = await fetchFn(`${sUrl}/v0/beads/events:watch?since=${board.seq}`, {
          headers,
          signal: ac.signal,
        });
        if (res.status === 409) {
          // Journal disabled on `bd serve` — notify clients and don't busy-loop.
          broadcastSSE(board, "status", { journalEnabled: false, seq: board.seq, at: board.at });
          return;
        }
        if (res.status === 410) {
          board.seq = 0;
          await rebaselineBoard(db);
          if (!ac.signal.aborted && board.clients.size > 0) {
            board.reconnectTimer = setTimeout(() => {
              board.reconnectTimer = null;
              startTailer(db);
            }, 250);
          }
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`bd serve watch returned ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop();
          for (const rawFrame of frames) {
            const frame = parseSseFrame(rawFrame);
            if (!frame) continue;
            const rec = parseJsonSafe(frame.data);
            if (rec) ingestJournalRecord(board, rec);
          }
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        // Fall back or reconnect cleanly if clients are still attached.
        if (board.clients.size > 0 && checkJournalEnabled(DBS[db])) {
          board.reconnectTimer = setTimeout(() => {
            board.reconnectTimer = null;
            startTailer(db);
          }, 1000);
        }
      } finally {
        if (board.serveAbort === ac) board.serveAbort = null;
      }
    })();
  }

  function startTailer(db) {
    const board = getBoard(db);
    const dir = DBS[db];
    if (!dir || board.clients.size === 0) return;

    const sUrl = serveUrlFor(db);
    const journalOn = checkJournalEnabled(dir);
    if (!journalOn && !sUrl) return;
    if (board.tailProc || board.serveAbort) return;

    if (board.idleTimer) {
      clearTimeout(board.idleTimer);
      board.idleTimer = null;
    }

    if (!board.rebaselineTimer) {
      board.rebaselineTimer = setInterval(async () => {
        if (board.clients.size === 0 || (!checkJournalEnabled(DBS[db]) && !serveUrlFor(db))) {
          clearInterval(board.rebaselineTimer);
          board.rebaselineTimer = null;
          return;
        }
        try {
          await rebaselineBoard(db);
        } catch (e) {
          console.error(`Periodic rebaseline error for ${db}:`, e);
        }
      }, config.rebaselineMs ?? 120_000);
      board.rebaselineTimer.unref?.();
    }

    if (sUrl && fetchFn) {
      startServeWatcher(db, sUrl);
      return;
    }

    const proc = spawnBd(["-C", dir, "events", "tail", "--since", String(board.seq), "--follow"]);
    board.tailProc = proc;

    let stdoutBuf = "";
    let stderrBuf = "";

    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop();
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const rec = parseJsonSafe(trimmed);
        if (rec) ingestJournalRecord(board, rec);
      }
    });

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });

    proc.on("close", (code) => {
      if (board.tailProc === proc) board.tailProc = null;
      if (stderrBuf.includes("events_journal_truncated")) {
        board.seq = 0;
        rebaselineBoard(db).then(() => {
          if (board.clients.size > 0 && checkJournalEnabled(dir)) {
            board.reconnectTimer = setTimeout(() => {
              board.reconnectTimer = null;
              startTailer(db);
            }, 1000);
          }
        }).catch(() => {});
        return;
      }
      if (code !== 0 && board.clients.size > 0 && checkJournalEnabled(dir)) {
        board.reconnectTimer = setTimeout(() => {
          board.reconnectTimer = null;
          startTailer(db);
        }, 1000);
      }
    });
  }

  function stopTailer(db) {
    const board = boards.get(db);
    if (!board) return;
    if (board.tailProc) {
      try {
        board.tailProc.kill();
      } catch {}
      board.tailProc = null;
    }
    if (board.serveAbort) {
      try {
        board.serveAbort.abort();
      } catch {}
      board.serveAbort = null;
    }
    if (board.reconnectTimer) {
      clearTimeout(board.reconnectTimer);
      board.reconnectTimer = null;
    }
    if (board.rebaselineTimer) {
      clearInterval(board.rebaselineTimer);
      board.rebaselineTimer = null;
    }
    clearTimeout(board.debounceTimer);
    board.debounceTimer = null;
    if (board.idleTimer) {
      clearTimeout(board.idleTimer);
      board.idleTimer = null;
    }
  }

  async function issues(db, { force = false } = {}) {
    const board = getBoard(db);
    const dir = DBS[db];
    const journalOn = checkJournalEnabled(dir) || Boolean(serveUrlFor(db));
    if (!force && board.enriched && board.at > 0) {
      if (journalOn) {
        if (!board.tailProc && !board.serveAbort) await syncJournalTail(db);
        return board.enriched;
      }
      if (Date.now() - board.at < ttlMs) {
        return board.enriched;
      }
    }
    return rebaselineBoard(db);
  }

  // ── SERIALIZED WRITE QUEUE ────────────────────────────────────────────────
  let writeChain = Promise.resolve();
  function queued(fn) {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  }

  async function audit(entry) {
    if (deps.disableAudit) return;
    try {
      await appendFile(auditFile, JSON.stringify(entry) + "\n");
    } catch {}
  }

  async function bdRun(db, args) {
    const dir = DBS[db];
    if (!dir) return { ok: false, err: `unknown board: ${db}` };
    try {
      const { stdout, stderr } = await execBd(["-C", dir, ...args], {
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { ok: true, err: null, stdout: stdout ?? "", stderr: stderr ?? "" };
    } catch (err) {
      return {
        ok: false,
        err: err?.message ?? String(err),
        stdout: err?.stdout ?? "",
        stderr: err?.stderr ?? "",
      };
    }
  }

  function bdWriteQ(db, args, actor, what) {
    return queued(async () => {
      const r = await bdRun(db, args);
      await audit({ at: new Date().toISOString(), db, args, actor, what, ok: r.ok, err: r.err });
      return r;
    });
  }

  const WRITE_WHITELIST = Object.assign(Object.create(null), {
    async journal(db, b) {
      const enable = Boolean(b.enabled);
      return bdWriteQ(
        db,
        ["config", "set", "events-journal", enable ? "true" : "false"],
        b.actor,
        `journal(${enable ? "on" : "off"})`,
      );
    },
    async comment(db, b) {
      if (!validId(b.id) || typeof b.text !== "string" || !b.text.trim()) {
        throw Object.assign(new Error("id and text required"), { status: 400 });
      }
      return bdWriteQ(db, ["comment", b.id, b.text.slice(0, 20000)], b.actor, "comment");
    },
    async close(db, b) {
      if (!validId(b.id)) throw Object.assign(new Error("id required"), { status: 400 });
      const args = ["close", b.id];
      if (b.reason) args.push("--reason", String(b.reason).slice(0, 2000));
      return bdWriteQ(db, args, b.actor, "close");
    },
    async reopen(db, b) {
      if (!validId(b.id)) throw Object.assign(new Error("id required"), { status: 400 });
      return bdWriteQ(db, ["reopen", b.id], b.actor, "reopen");
    },
    async claim(db, b) {
      if (!validId(b.id)) throw Object.assign(new Error("id required"), { status: 400 });
      return bdWriteQ(db, ["update", b.id, "--claim"], b.actor, "claim");
    },
    async update(db, b) {
      if (!validId(b.id)) throw Object.assign(new Error("id required"), { status: 400 });
      const args = ["update", b.id];
      if (b.status === "in_progress") args.push("--status", "in_progress");
      if (b.status === "open") args.push("--status", "open");
      if (b.priority !== undefined && /^[0-4]$/.test(String(b.priority))) {
        args.push("-p", String(b.priority));
      }
      if (b.assignee) {
        const assignee = String(b.assignee).trim().slice(0, 200);
        if (assignee.startsWith("-")) {
          throw Object.assign(new Error("invalid assignee"), { status: 400 });
        }
        if (assignee) args.push("--assignee", assignee);
      }
      if (b.claim) args.push("--claim");
      if (args.length <= 2) throw Object.assign(new Error("nothing to update"), { status: 400 });
      return bdWriteQ(db, args, b.actor, "update");
    },
    async queue(db, b) {
      const ids = Array.isArray(b.ids) ? b.ids.filter(validId).slice(0, 50) : [];
      const agent = String(b.agent || "").trim().slice(0, 80);
      if (!ids.length) throw Object.assign(new Error("ids required"), { status: 400 });
      if (!agent || agent.startsWith("-")) {
        throw Object.assign(new Error("valid agent required"), { status: 400 });
      }
      const rows = await issues(db);
      const known = new Set(rows.map((r) => r.id));
      const results = [];
      for (const id of ids) {
        if (!known.has(id)) {
          results.push({ id, ok: false, err: "unknown issue" });
          continue;
        }
        const upd = await bdWriteQ(
          db,
          ["update", id, "--assignee", agent, "--add-label", "queued"],
          b.actor,
          `queue(assign ${agent})`,
        );
        let cmt = { ok: true };
        if (upd.ok && b.note !== false) {
          cmt = await bdWriteQ(
            db,
            [
              "comment",
              id,
              `Queued for ${agent} by ${b.actor || "ui"} at ${new Date().toISOString()}`,
            ],
            b.actor,
            "queue(comment)",
          );
        }
        results.push({ id, ok: upd.ok && cmt.ok, err: upd.err || cmt.err || null });
      }
      return { ok: results.every((r) => r.ok), results };
    },
  });

  let commitTimer = null;
  function auditCommit() {
    if (!config.auditGitCommit || deps.disableAudit) return;
    if (commitTimer) return;
    commitTimer = setTimeout(() => {
      commitTimer = null;
      execFile("git", ["-C", baseDir, "add", "writes-audit.jsonl"], (err) => {
        if (err) return;
        execFile(
          "git",
          ["-C", baseDir, "commit", "-q", "-m", `audit log @ ${new Date().toISOString()}`],
          () => {},
        );
      });
    }, 30_000);
    commitTimer.unref?.();
  }

  // ── HTTP SERVER ───────────────────────────────────────────────────────────
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (req.method === "POST" && url.pathname === "/api/upload") {
        const id = url.searchParams.get("id") || "";
        const db = dbKey(url.searchParams.get("db"));
        const name = (url.searchParams.get("name") || "screenshot.png")
          .replace(/[^a-zA-Z0-9._-]/g, "_")
          .slice(0, 80);
        if (!db) {
          sendJson(res, 400, { ok: false, err: "unknown board" });
          return;
        }
        if (!validId(id)) {
          sendJson(res, 400, { ok: false, err: "bad id" });
          return;
        }
        if (!/\.(png|jpe?g|gif|webp)$/i.test(name)) {
          sendJson(res, 400, { ok: false, err: "png/jpg/gif/webp only" });
          return;
        }
        const chunks = [];
        let size = 0;
        for await (const c of req) {
          size += c.length;
          if (size > MAX_UPLOAD_BYTES) {
            sendJson(res, 413, { ok: false, err: "max 10MB" });
            return;
          }
          chunks.push(c);
        }
        const rows = await issues(db);
        if (!rows.some((r) => r.id === id)) {
          sendJson(res, 400, { ok: false, err: `unknown issue ${id}` });
          return;
        }
        await mkdir(uploadsDir, { recursive: true });
        const file = `${Date.now()}-${name}`;
        await writeFile(path.join(uploadsDir, file), Buffer.concat(chunks));
        const actor = url.searchParams.get("actor") || "ui";
        const caption = (url.searchParams.get("caption") || "").slice(0, 2000);
        const text = `${caption ? caption + "\n\n" : ""}![${name}](/uploads/${file})`;
        const r = await WRITE_WHITELIST.comment(db, { id, text, actor });
        cache.delete(db);
        const board = getBoard(db);
        if ((checkJournalEnabled(DBS[db]) || serveUrlFor(db)) && board.enriched) {
          await syncJournalTail(db);
        } else {
          board.at = 0;
          try {
            await rebaselineBoard(db);
          } catch {}
        }
        auditCommit();
        sendJson(res, r.ok ? 200 : 500, { ok: r.ok, err: r.err, file });
        return;
      }

      if (
        url.pathname.startsWith("/uploads/") &&
        /^\/uploads\/[0-9]+-[a-zA-Z0-9._-]+$/.test(url.pathname) &&
        !url.pathname.includes("..")
      ) {
        const ext = url.pathname.split(".").pop().toLowerCase();
        const type = {
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          gif: "image/gif",
          webp: "image/webp",
        }[ext];
        if (!type) {
          res.writeHead(404);
          res.end();
          return;
        }
        try {
          const filename = url.pathname.slice("/uploads/".length);
          const data = await readFile(path.join(uploadsDir, filename));
          res.writeHead(200, {
            "content-type": type,
            "cache-control": "max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          });
          res.end(data);
        } catch {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/write/")) {
        const op = url.pathname.slice("/api/write/".length);
        const fn = Object.hasOwn(WRITE_WHITELIST, op) ? WRITE_WHITELIST[op] : null;
        if (!fn) {
          sendJson(res, 404, { ok: false, err: "unknown write op" });
          return;
        }
        const rawBody = await readTextBody(req, MAX_JSON_BODY_BYTES);
        if (rawBody === null) {
          sendJson(res, 413, { ok: false, err: "request body too large" });
          return;
        }
        const b = parseJsonSafe(rawBody) || {};
        const db = dbKey(b.db);
        if (!db) {
          sendJson(res, 400, { ok: false, err: "unknown board" });
          return;
        }
        if (["comment", "close", "reopen", "update", "claim"].includes(op)) {
          if (!validId(b.id)) {
            sendJson(res, 400, { ok: false, err: "invalid issue id" });
            return;
          }
          const rows = await issues(db);
          if (!rows.some((r) => r.id === b.id)) {
            sendJson(res, 400, { ok: false, err: `unknown issue ${b.id}` });
            return;
          }
        }
        const r = await fn(db, b);
        if (op === "journal") {
          const enable = Boolean(b.enabled);
          const board = getBoard(db);
          if (enable) {
            try {
              await rebaselineBoard(db);
            } catch {}
            if (board.clients.size > 0) {
              startTailer(db);
            }
            broadcastSSE(board, "status", { journalEnabled: true, seq: board.seq, at: board.at });
          } else {
            stopTailer(db);
            broadcastSSE(board, "status", { journalEnabled: false, seq: board.seq, at: board.at });
          }
        } else {
          cache.delete(db);
          const board = getBoard(db);
          if ((checkJournalEnabled(DBS[db]) || serveUrlFor(db)) && board.enriched) {
            await syncJournalTail(db);
          } else {
            board.at = 0;
            try {
              await rebaselineBoard(db);
            } catch {}
          }
        }
        auditCommit();
        sendJson(res, r.ok ? 200 : 500, {
          ok: r.ok,
          err: r.err,
          results: r.results,
          output: (r.stdout || r.stderr || "").slice(0, 2000),
        });
        return;
      }

      if (url.pathname === "/api/dbs") {
        sendJson(res, 200, {
          ok: true,
          dbs: Object.entries(DB_META).map(([key, m]) => ({
            key,
            label: m.label,
            dir: m.dir,
            database: m.dbName,
            journal: checkJournalEnabled(m.dir),
            mode: serveUrlFor(key) ? "serve" : "cli",
          })),
          excluded: DB_EXCLUDED,
          rule: "a board is a canonical checkout (.git is a directory) holding a tracker no other shown board already has",
        });
        return;
      }

      if (url.pathname === "/api/events") {
        const key = dbKey(url.searchParams.get("db"));
        if (!key) {
          sendJson(res, 400, { ok: false, err: "unknown board" });
          return;
        }
        const board = getBoard(key);
        const dir = DBS[key];
        const journalEnabled = checkJournalEnabled(dir) || Boolean(serveUrlFor(key));

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
        });
        res.write("\n");

        board.clients.add(res);
        if (board.idleTimer) {
          clearTimeout(board.idleTimer);
          board.idleTimer = null;
        }

        if (!board.enriched) {
          try {
            await rebaselineBoard(key);
          } catch (e) {
            res.write(`event: error\ndata: ${JSON.stringify({ err: String(e?.message ?? e) })}\n\n`);
          }
        }

        res.write(
          `event: status\ndata: ${JSON.stringify({ journalEnabled, seq: board.seq, at: board.at })}\n\n`,
        );
        if (journalEnabled) {
          startTailer(key);
        }

        const keepAliveTimer = setInterval(() => {
          try {
            res.write(": keepalive\n\n");
          } catch {}
        }, 25_000);
        keepAliveTimer.unref?.();

        req.on("close", () => {
          clearInterval(keepAliveTimer);
          board.clients.delete(res);
          if (board.clients.size === 0 && !board.idleTimer) {
            board.idleTimer = setTimeout(() => {
              board.idleTimer = null;
              if (board.clients.size === 0) {
                stopTailer(key);
              }
            }, deps.idleStopMs ?? 30_000);
            board.idleTimer.unref?.();
          }
        });
        return;
      }

      if (url.pathname === "/api/issues") {
        const key = dbKey(url.searchParams.get("db"));
        if (!key) {
          sendJson(res, 200, {
            ok: false,
            refused: "no-boards",
            err: "no beads boards were discovered",
          });
          return;
        }
        const force = url.searchParams.get("force") === "1";
        try {
          const rows = await issues(key, { force });
          sendJson(res, 200, rows);
        } catch (e) {
          sendJson(res, 200, {
            ok: false,
            refused: "could-not-read",
            db: key,
            label: DB_META[key]?.label ?? key,
            dir: DBS[key],
            why: String(e?.message ?? e),
          });
        }
        return;
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(await readFile(indexFile));
        return;
      }

      res.writeHead(404);
      res.end();
    } catch (e) {
      const status = typeof e?.status === "number" ? e.status : 500;
      if (status >= 400 && status < 500) {
        sendJson(res, status, { ok: false, err: String(e?.message ?? e) });
      } else {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(e?.message ?? e));
      }
    }
  });

  function cleanup() {
    for (const db of boards.keys()) {
      stopTailer(db);
    }
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = null;
    }
  }

  return {
    server,
    DBS,
    DB_META,
    DB_EXCLUDED,
    boards,
    enrich,
    rebaselineBoard,
    cleanup,
  };
}

const isMain =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const CONFIG = loadConfig();
  const app = createBeadsApp(CONFIG);
  process.on("exit", app.cleanup);
  process.on("SIGINT", () => {
    app.cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    app.cleanup();
    process.exit(0);
  });

  app.server.listen(CONFIG.port, CONFIG.host, () => {
    console.log(`beads-ui listening on http://${CONFIG.host}:${CONFIG.port}`);
    const dbKeys = Object.keys(app.DBS);
    console.log(`discovered ${dbKeys.length} beads board(s): ${dbKeys.join(", ") || "(none)"}`);
  });
}
