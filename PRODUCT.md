# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Paul Kinlan — engineering leader running an agent fleet (multiple AI coding sessions across models). Primary scene: desktop browser over tailscale, checking fleet state several times an hour between tasks; occasionally the same sessions that use `bd` CLI read the UI. Sole operator; no public audience.

## Product Purpose
A comprehensive visual tracker for beads issue databases (embedded-Dolt, bd CLI). Makes live fleet state visible and actionable: dependency trees, kanban by state, agent queue with write-back, commit/landing linkage, backfill audits ("closed but never landed"). Success: Paul trusts it as the single view of truth across repos and acts on issues without dropping to the CLI.

## Positioning
Reads the LIVE Dolt database (via bd export) with write-back through a serialized bd command queue — every other viewer reads stale JSONL exports. The audit view's "landed = ancestor of origin/main" classification exists nowhere else in the beads ecosystem.

## Operating Context
Runs on a tailscale-only box (no auth boundary beyond the network). Two databases: chrome-agent-platform (~600 beads, high churn — merges and closures land mid-session) and journal. The bd CLI remains the primary write surface; the UI is a complement that can also comment/update/queue.

## Capabilities and Constraints
Vanilla HTML/JS served by one Node file — no build step, no framework, no external requests (offline-safe on tailscale). Features: list with children inlined + dep chips, kanban with drag-to-status, audit view with stat cards, detail with landing panels + GitHub links, comment/screenshot write-back, agent queue dispatch. All writes confirm-gated and audit-logged.

## Brand Commitments
Binding brief from Paul (2026-09-07): **clean and modern — must NOT read as AI-generated.** The incumbent look (near-black, neon-violet accents, glow pulses, gradient blobs, glass header) is the explicit anti-reference.
Standing preference (2026-09-09, Paul voted "standard" in the direction round): **the category standard, played straight** — a clean neutral light tracker. Craft bar calibrated to Linear / GitHub / Stripe-class execution. No irony, no smuggled quirk.

## Evidence on Hand
Live data in two real beads DBs; the epic's verbatim requirements (chrome-agent-platform-rd94 comment); screenshots of the incumbent under `.impeccable/review/` once captured. No marketing assets, no logo, no testimonials — none to fabricate.

## Product Principles
- Truth over decoration: every pixel of state shown is real DB state; no invented numbers or placeholders.
- Speed of read: fleet state understood in seconds; density beats whitespace heroics.
- Calm machine: it is a tool Paul stares at for hours; nothing glows, bounces, or nags.

## Accessibility & Inclusion
Keyboard usable end to end (hash routing, / search focus); contrast ≥ 4.5:1 for body text; prefers-reduced-motion respected.
