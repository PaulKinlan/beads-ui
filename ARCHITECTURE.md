# beads-ui — the comprehensive beads tracker (tracker lane, 2026-09-07)

Epic: chrome-agent-platform-rd94 — ALL child beads rd94.1–.7 closed. Status: LIVE at http://100.67.21.109:7777

## What shipped (all browser-verified via CDP + bd CLI ground truth)

1. **Live DB source** (rd94.1): `bd export --all` per request, 20s cache. Stdout export is fresh + does not touch the git-tracked `.beads/issues.jsonl`. Export inlines comments + dependencies.
2. **Dependency trees** (rd94.2): children inlined under masters (multi-generation), typed dep chips (blocks/blocked-by with open counts/children/related/discovered-from), open-filter = not-closed/deferred, closed dependents shown greyed with count.
3. **Kanban** (rd94.3): columns by status, live data.
4. **Review threads** (rd94.4): review/report comments (TO:/VERDICT/PASS/FAIL/ARCHITECTURE prefixes) get distinct styling + badge; comment permalinks; add-comment via UI.
5. **Agent queue** (rd94.5): multi-select on list+kanban → queue bar → agent name → dispatch = assignee + `queued` label + routing comment per issue.
6. **Commit linkage + backfill audit** (rd94.6): per closed issue, SHAs from close_reason (`MERGED/LANDED @` markers) + last 3 comments; short SHAs resolved; "landed" = ancestor of origin/main; branch-only vs no-ref classification; Audit view + landed chips + detail landing panel with GitHub links.
7. **Rich updates** (rd94.7): screenshot upload (png/jpg/gif/webp, 10MB) → `uploads/` → comment with internal-path markdown → inline rendering. External image URLs not rendered (internal /uploads/ only).

## Architecture

- **Reads**: enriched export. Server computes `children[]`, typed dep edges, `_openBlockedBy`, landed linkage; clients get ready-to-render graphs.
- **Writes**: single-flight serialized queue (embedded Dolt dislikes concurrent writers). Whitelist: comment/update/close/reopen/queue. Validated against current export + bead-ID regex. Audited to `writes-audit.jsonl`. UI confirm-gates everything.
- **Uploads**: raw bytes → `uploads/<ts>-<name>`, extension allowlist, served with fixed content-type; path shape prevents traversal.

## Hard-won lessons (do not regress)

- **"Landed" is time-sensitive**: origin/main moves under you (the merger pushed mid-audit at 19:01 and reclassified beads within minutes). SHA classifications use a 5-min TTL.
- **`git rev-parse` with multiple args aborts at the first unresolvable ref** — args after it are silently never processed. Resolve abbreviated SHAs one-by-one (`rev-parse --verify --quiet <sha>^{commit}`), or you misclassify real landings (this inflated branch-only from 16 to 28 until fixed).
- **Audit numbers move**: closed/branch-only/no-ref counts are valid as-of-last-compute; the Audit view recomputes every load.
- **`pkill -f <script>` self-matches the wrapper shell** and can skip the restart silently. Kill by listening PID; verify `ps -o lstart=` + probe new endpoints before browser-testing.
- `bd export` (stdout) does not mutate the tracked issues.jsonl; `bd update --claim` sets status to in_progress — "open" filters should treat in_progress as open.

## Security (merger review: PASS, 2026-09-07)

execFile argv-array only (no shell), flag injection rejected at validation, ID regex validator, bounds enforced, op whitelist 404s, single-flight queue, audit log. HOST/PORT env overrides for binding. No auth — tailscale-only binding is the boundary.

## Known limits

- No auth (tailscale binding is the boundary). No realtime push (30s poll). Direct Dolt SQL rejected: embedded Dolt is bd-owned; raw access risks corruption + bypasses business logic.
- "no landing ref" ≠ "never landed": migrated TASKS-DONE history dominates that bucket. Branch-only ≠ dead: squash/rebase landings leave candidate SHAs untracked — the triage bead chrome-agent-platform-3o23 (merger) reconciles the 16.
- The audit reads local origin/main: as fresh as the last `git fetch`.
