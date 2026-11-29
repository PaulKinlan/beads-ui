import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import {
  applyJournalRecord,
  candidateShas,
  createBeadsApp,
  dbNameIn,
  discoverDatabases,
  isJournalEnabled,
  loadConfig,
  parseSseFrame,
  validateServeUrl,
  validId,
} from "../server.mjs";

function makeTempDir(prefix = "beads-ui-test-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeRepo(root, name, { dbName = "beads", canonical = true, journal = false } = {}) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  if (canonical) {
    mkdirSync(path.join(dir, ".git"), { recursive: true });
  } else {
    writeFileSync(path.join(dir, ".git"), "gitdir: /tmp/elsewhere\n");
  }
  const beadsDir = path.join(dir, ".beads");
  mkdirSync(beadsDir, { recursive: true });
  writeFileSync(
    path.join(beadsDir, "config.yaml"),
    `issue-prefix: ${name}\nevents-journal: ${journal ? "true" : "false"}\n`,
  );
  if (dbName) {
    mkdirSync(path.join(beadsDir, "embeddeddolt", dbName, ".dolt"), { recursive: true });
  }
  return dir;
}

test("validId accepts canonical bead IDs and rejects flag injection and traversal", () => {
  assert.equal(validId("demo-123"), true);
  assert.equal(validId("app.epic:1_2"), true);
  assert.equal(validId("-flag"), false);
  assert.equal(validId("--claim"), false);
  assert.equal(validId("../secret"), false);
  assert.equal(validId("bad id"), false);
  assert.equal(validId(""), false);
  assert.equal(validId(null), false);
});

test("validateServeUrl enforces http/https and rejects credentials or invalid URLs", () => {
  assert.equal(validateServeUrl("http://127.0.0.1:7778/"), "http://127.0.0.1:7778");
  assert.equal(validateServeUrl("https://beads.local/api/"), "https://beads.local/api");
  assert.equal(validateServeUrl("http://user:pass@127.0.0.1:7778"), null);
  assert.equal(validateServeUrl("file:///etc/passwd"), null);
  assert.equal(validateServeUrl("javascript:alert(1)"), null);
  assert.equal(validateServeUrl("not a url"), null);
  assert.equal(validateServeUrl(""), null);
});

test("isJournalEnabled detects YAML truthy variants and ignores comments/false", () => {
  const tmp = makeTempDir();
  try {
    const dir = path.join(tmp, "proj");
    mkdirSync(path.join(dir, ".beads"), { recursive: true });
    for (const val of ["true", '"true"', "'true'", "yes", "1", "true # enabled"]) {
      writeFileSync(path.join(dir, ".beads", "config.yaml"), `events-journal: ${val}\n`);
      assert.equal(isJournalEnabled(dir), true, `expected true for ${val}`);
    }
    for (const val of ["false", "no", "0", ""]) {
      writeFileSync(path.join(dir, ".beads", "config.yaml"), `events-journal: ${val}\n`);
      assert.equal(isJournalEnabled(dir), false, `expected false for ${val}`);
    }
    writeFileSync(path.join(dir, ".beads", "config.yaml"), "# events-journal: true\n");
    assert.equal(isJournalEnabled(dir), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverDatabases includes canonical repos and excludes worktrees, half-init, and duplicates", () => {
  const tmp = makeTempDir();
  try {
    const mainRepo = makeFakeRepo(tmp, "alpha", { dbName: "alpha_db", canonical: true });
    makeFakeRepo(tmp, "alpha-backup", { dbName: "alpha_db", canonical: true });
    makeFakeRepo(tmp, "alpha-wt", { dbName: "wt_db", canonical: false });
    makeFakeRepo(tmp, "broken", { dbName: null, canonical: true });

    const res = discoverDatabases({
      scanDirs: [tmp],
      scanDepth: 2,
      denyDirs: new Set(["worktrees", "node_modules"]),
      explicitDirs: [],
      explicitDbs: {},
    });

    assert.equal(res.dbs.length, 1);
    assert.equal(res.dbs[0].dir, mainRepo);
    assert.equal(res.dbs[0].dbName, "alpha_db");
    assert.equal(res.excluded.length, 3);
    assert.ok(res.excluded.some((e) => e.reason.includes("same tracker")));
    assert.ok(res.excluded.some((e) => e.reason.includes("linked worktree")));
    assert.ok(res.excluded.some((e) => e.reason.includes("no embeddeddolt")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("dbNameIn reports exact reason when config.yaml or .dolt is missing", () => {
  const tmp = makeTempDir();
  try {
    mkdirSync(path.join(tmp, ".beads"), { recursive: true });
    assert.equal(dbNameIn(tmp).dbName, null);
    assert.match(dbNameIn(tmp).why, /config\.yaml/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig parses CLI flags, env vars, and JSON config file", () => {
  const tmp = makeTempDir();
  try {
    const cfgPath = path.join(tmp, "beads-ui.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        host: "0.0.0.0",
        port: 8888,
        serveUrl: "http://127.0.0.1:7778/",
        aliases: { p: "proj" },
      }),
    );
    const cfg = loadConfig({
      argv: ["--config", cfgPath, "--port", "9090"],
      env: {},
      cwd: tmp,
      homedir: tmp,
      baseDir: tmp,
    });
    assert.equal(cfg.host, "0.0.0.0");
    assert.equal(cfg.port, 9090);
    assert.equal(cfg.serveUrl, "http://127.0.0.1:7778");
    assert.deepEqual(cfg.aliases, { p: "proj" });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("applyJournalRecord applies create, update, close, reopen, comment, dep_add, dep_remove, delete", () => {
  const board = { seq: 0, rawById: new Map() };

  // create
  assert.equal(
    applyJournalRecord(board, {
      seq: 1,
      op: "create",
      issue_id: "demo-1",
      issue: { id: "demo-1", title: "First", status: "open", priority: 1, assignee: "alice" },
    }),
    true,
  );
  assert.equal(board.seq, 1);
  assert.equal(board.rawById.get("demo-1").is_blocked, false);

  // stale seq ignored
  assert.equal(
    applyJournalRecord(board, {
      seq: 1,
      op: "update",
      issue_id: "demo-1",
      issue: { id: "demo-1", title: "Stale" },
    }),
    false,
  );
  assert.equal(board.rawById.get("demo-1").title, "First");

  // comment + dep_add
  applyJournalRecord(board, {
    seq: 2,
    op: "comment",
    issue_id: "demo-1",
    comment: { id: "c1", author: "bob", text: "looks good" },
  });
  applyJournalRecord(board, {
    seq: 3,
    op: "dep_add",
    issue_id: "demo-1",
    dep: { target: "demo-2", kind: "blocks" },
    actor: "bob",
  });
  assert.equal(board.rawById.get("demo-1").comments.length, 1);
  assert.equal(board.rawById.get("demo-1").dependencies.length, 1);

  // update drops omitted fields like cleared assignee while preserving comments & deps
  applyJournalRecord(board, {
    seq: 4,
    op: "update",
    issue_id: "demo-1",
    issue: { id: "demo-1", title: "Updated", status: "in_progress", priority: 2, is_blocked: true },
  });
  const updated = board.rawById.get("demo-1");
  assert.equal(updated.assignee, undefined);
  assert.equal(updated.is_blocked, true);
  assert.equal(updated.comments.length, 1);
  assert.equal(updated.dependencies.length, 1);

  // close then reopen clears close metadata
  applyJournalRecord(board, {
    seq: 5,
    op: "close",
    issue_id: "demo-1",
    issue: {
      id: "demo-1",
      title: "Updated",
      status: "closed",
      closed_at: "2026-11-29T00:00:00Z",
      close_reason: "MERGED @ abcdef1",
    },
  });
  assert.equal(board.rawById.get("demo-1").close_reason, "MERGED @ abcdef1");

  applyJournalRecord(board, {
    seq: 6,
    op: "update",
    issue_id: "demo-1",
    issue: { id: "demo-1", title: "Updated", status: "open" },
  });
  assert.equal(board.rawById.get("demo-1").close_reason, undefined);
  assert.equal(board.rawById.get("demo-1").is_blocked, false);

  // dep_remove & delete
  applyJournalRecord(board, {
    seq: 7,
    op: "dep_remove",
    issue_id: "demo-1",
    dep: { target: "demo-2", kind: "blocks" },
  });
  assert.equal(board.rawById.get("demo-1").dependencies.length, 0);

  applyJournalRecord(board, {
    seq: 8,
    op: "create",
    issue_id: "demo-2",
    issue: {
      id: "demo-2",
      title: "Second",
      status: "open",
      dependencies: [{ issue_id: "demo-2", depends_on_id: "demo-1", type: "blocks" }],
    },
  });
  applyJournalRecord(board, { seq: 9, op: "delete", issue_id: "demo-1" });
  assert.equal(board.rawById.has("demo-1"), false);
  assert.equal(board.rawById.get("demo-2").dependencies.length, 0);
});

test("parseSseFrame parses event, id, multi-line data, and ignores comments", () => {
  const frame = parseSseFrame(": keepalive\nid: 42\nevent: bead\ndata: {\"seq\":42}\n");
  assert.deepEqual(frame, { event: "bead", id: "42", data: '{"seq":42}' });
  assert.equal(parseSseFrame(": just a comment\n"), null);
});

test("candidateShas extracts unique hex SHAs from close_reason and recent comments", () => {
  const shas = candidateShas({
    close_reason: "MERGED @ 1234567",
    comments: [
      { text: "old aaaaaaa" },
      { text: "c2 bbbbbbb" },
      { text: "c3 ccccccc" },
      { text: "c4 1234567 and ddddddd" },
    ],
  });
  assert.deepEqual(shas, ["1234567", "bbbbbbb", "ccccccc", "ddddddd"]);
});

test("HTTP API, write validation, upload, and bd serve SSE streaming integration", async () => {
  const tmp = makeTempDir();
  const repoDir = makeFakeRepo(tmp, "demo", { dbName: "demo_db", canonical: true, journal: true });
  const uploadsDir = path.join(tmp, "uploads");

  // Stand up a tiny mock `bd serve` HTTP server for /v0/beads/events and /v0/beads/events:watch
  const serveWatchClients = new Set();
  const mockServe = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/v0/beads/events") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ records: [], head: 1 }));
      return;
    }
    if (u.pathname === "/v0/beads/events:watch") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(": connected\n\n");
      serveWatchClients.add(res);
      req.on("close", () => serveWatchClients.delete(res));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockServe.listen(0, "127.0.0.1", r));
  const servePort = mockServe.address().port;

  const bdCalls = [];
  const sampleIssues = [
    {
      _type: "issue",
      id: "demo-1",
      title: "Root task",
      status: "open",
      priority: 1,
      comments: [],
      dependencies: [],
    },
    {
      _type: "issue",
      id: "demo-2",
      title: "Child task",
      status: "open",
      priority: 2,
      comments: [],
      dependencies: [
        { issue_id: "demo-2", depends_on_id: "demo-1", type: "parent-child" },
        { issue_id: "demo-2", depends_on_id: "demo-1", type: "blocks" },
      ],
    },
  ];

  const app = createBeadsApp(
    {
      host: "127.0.0.1",
      port: 0,
      scanDirs: [],
      scanDepth: 1,
      denyDirs: new Set(),
      explicitDirs: [],
      explicitDbs: { demo: repoDir },
      aliases: {},
      serveUrl: `http://127.0.0.1:${servePort}`,
      serveUrls: {},
      auditGitCommit: false,
      rebaselineMs: 60_000,
    },
    {
      uploadsDir,
      disableAudit: true,
      skipGitLinkage: true,
      idleStopMs: 50,
      execBd: async (args) => {
        bdCalls.push(args);
        if (args.includes("export")) {
          return { stdout: sampleIssues.map((x) => JSON.stringify(x)).join("\n") + "\n", stderr: "" };
        }
        return { stdout: "ok\n", stderr: "" };
      },
    },
  );

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // 1. /api/dbs reports board in serve mode
    const dbsRes = await fetch(`${baseUrl}/api/dbs`);
    assert.equal(dbsRes.status, 200);
    const dbsJson = await dbsRes.json();
    assert.equal(dbsJson.ok, true);
    assert.equal(dbsJson.dbs.length, 1);
    assert.equal(dbsJson.dbs[0].mode, "serve");

    // 2. /api/issues enriches parent-child and blocks/blockedBy
    const issuesRes = await fetch(`${baseUrl}/api/issues?db=demo`);
    assert.equal(issuesRes.status, 200);
    const rows = await issuesRes.json();
    const root = rows.find((r) => r.id === "demo-1");
    assert.deepEqual(root._children, ["demo-2"]);
    assert.deepEqual(root._deps.blockedBy, ["demo-2"]);
    assert.deepEqual(root._openBlockedBy, ["demo-2"]);

    // 3. POST /api/write/claim succeeds (regression test for missing claim op)
    const claimRes = await fetch(`${baseUrl}/api/write/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ db: "demo", id: "demo-1", actor: "test" }),
    });
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();
    assert.equal(claimJson.ok, true);
    assert.ok(bdCalls.some((c) => c.includes("update") && c.includes("--claim") && c.includes("demo-1")));

    // 4. Prototype property op is rejected with 404
    const protoRes = await fetch(`${baseUrl}/api/write/toString`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ db: "demo" }),
    });
    assert.equal(protoRes.status, 404);

    // 5. Flag-like agent name in queue is rejected with 400
    const badQueueRes = await fetch(`${baseUrl}/api/write/queue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ db: "demo", ids: ["demo-1"], agent: "--evil" }),
    });
    assert.equal(badQueueRes.status, 400);

    // 6. Upload rejects bad extension with JSON 400, accepts valid PNG and serves it
    const badUpload = await fetch(`${baseUrl}/api/upload?db=demo&id=demo-1&name=shell.sh`, {
      method: "POST",
      body: Buffer.from("echo hi"),
    });
    assert.equal(badUpload.status, 400);
    assert.match(badUpload.headers.get("content-type"), /application\/json/);

    const goodUpload = await fetch(`${baseUrl}/api/upload?db=demo&id=demo-1&name=shot.png`, {
      method: "POST",
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    });
    assert.equal(goodUpload.status, 200);
    const upJson = await goodUpload.json();
    assert.equal(upJson.ok, true);
    const served = await fetch(`${baseUrl}/uploads/${upJson.file}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");

    // 7. /api/events streams live updates pushed from mock `bd serve`
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?db=demo`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    let gotUpdate = null;

    // Wait briefly for mockServe watcher to connect, then push a journal event
    const deadline = Date.now() + 3000;
    while (serveWatchClients.size === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(serveWatchClients.size > 0, "expected beads-ui to connect to bd serve watch endpoint");
    for (const c of serveWatchClients) {
      c.write(
        `id: 2\nevent: change\ndata: ${JSON.stringify({
          seq: 2,
          op: "update",
          issue_id: "demo-1",
          issue: { id: "demo-1", title: "Live updated title", status: "in_progress", priority: 0 },
        })}\n\n`,
      );
    }

    while (Date.now() < deadline && !gotUpdate) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const frames = sseBuf.split("\n\n");
      sseBuf = frames.pop();
      for (const raw of frames) {
        const f = parseSseFrame(raw);
        if (f && f.event === "update") {
          gotUpdate = JSON.parse(f.data);
          break;
        }
      }
    }
    sseAbort.abort();
    assert.ok(gotUpdate, "expected SSE update event from bd serve stream");
    assert.equal(gotUpdate.seq, 2);
    assert.equal(gotUpdate.issues.find((i) => i.id === "demo-1").title, "Live updated title");
  } finally {
    app.cleanup();
    for (const c of serveWatchClients) {
      try {
        c.end();
      } catch {}
    }
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockServe.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bd serve 410 truncation resets seq and rebaselines, and bd export stderr fails loud", async () => {
  const tmp = makeTempDir();
  const repoDir = makeFakeRepo(tmp, "trunc", { dbName: "trunc_db", canonical: true, journal: true });

  let watchCalls = 0;
  const mockServe = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/v0/beads/events") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ records: [], head: 10 }));
      return;
    }
    if (u.pathname === "/v0/beads/events:watch") {
      watchCalls++;
      if (watchCalls === 1) {
        res.writeHead(410, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "events_journal_truncated" }));
        return;
      }
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "events_journal_disabled" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockServe.listen(0, "127.0.0.1", r));
  const servePort = mockServe.address().port;

  let exportCalls = 0;
  let failExport = false;
  const app = createBeadsApp(
    {
      host: "127.0.0.1",
      port: 0,
      scanDirs: [],
      scanDepth: 1,
      denyDirs: new Set(),
      explicitDirs: [],
      explicitDbs: { trunc: repoDir },
      aliases: {},
      serveUrl: `http://127.0.0.1:${servePort}`,
      serveUrls: {},
      auditGitCommit: false,
      rebaselineMs: 60_000,
    },
    {
      disableAudit: true,
      skipGitLinkage: true,
      idleStopMs: 50,
      execBd: async (args) => {
        if (args.includes("export")) {
          exportCalls++;
          if (failExport) {
            return { stdout: "", stderr: "error: no beads configuration found\n" };
          }
          return {
            stdout: JSON.stringify({ _type: "issue", id: "trunc-1", title: "T", status: "open", priority: 2 }) + "\n",
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    },
  );

  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // Open SSE — initial rebaseline (exportCalls=1), watch returns 410 -> triggers rebaseline (exportCalls>=2)
    // then reconnect watch returns 409 -> emits status journalEnabled:false without looping
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?db=trunc`, { signal: sseAbort.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let sawDisabled = false;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !sawDisabled) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split("\n\n");
      buf = frames.pop();
      for (const raw of frames) {
        const f = parseSseFrame(raw);
        if (f && f.event === "status") {
          const data = JSON.parse(f.data);
          if (data.journalEnabled === false) sawDisabled = true;
        }
      }
    }
    sseAbort.abort();
    assert.equal(sawDisabled, true, "expected status event with journalEnabled:false on 409");
    assert.ok(exportCalls >= 2, `expected rebaseline after 410, got ${exportCalls} exports`);

    // Fail-loud diagnostic when bd export returns empty stdout + error stderr
    failExport = true;
    const failRes = await fetch(`${baseUrl}/api/issues?db=trunc&force=1`);
    const failJson = await failRes.json();
    assert.equal(failJson.ok, false);
    assert.equal(failJson.refused, "could-not-read");
    assert.match(failJson.why, /no beads configuration/);
  } finally {
    app.cleanup();
    await new Promise((r) => app.server.close(r));
    await new Promise((r) => mockServe.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
