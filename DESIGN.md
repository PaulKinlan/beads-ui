# DESIGN.md — beads-ui "The Standard"

Recorded from the built world (2026-09-09, after the finish review). Direction: canon, chosen by Paul in the direction round (seed 23e2748b); craft bar Linear / GitHub / Stripe.

## Color

| Role | Value | Use |
|---|---|---|
| Ground | `#ffffff` | page field |
| Subtle | `#f6f7f8` | kanban columns, table hover, comment heads, skeletons |
| Hairline | `#e5e7eb` | all borders, tree guides |
| Border | `#d8dde1` | control borders, scrollbar thumb |
| Ink | `#1f2328` | titles, primary text |
| Ink-2 / Ink-3 | `#57606a` / `#6e7781` | meta, labels, timestamps |
| Accent | `#0969da` (+ `#ddf4ff` subtle) | primary buttons, links, active states, selection — the only accent |
| Status | open `#1a7f37/#dafbe1` · in-progress `#9a6700/#fff8c5` · closed `#57606a/#eff1f3` | GitHub-class tinted pills, dot + label |
| Signals | danger `#cf222e/#ffebe9` · attention `#9a6700/#fff8c5` · done `#8250df/#fbefff` | blocked/branch-only chips, review comments, landed panels |

Light only (`color-scheme: light`). No dark variant: the tool is Paul's daytime working surface; the dark incumbent is the named anti-reference.

## Type

System sans stack (`-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial`); mono (`ui-monospace, SFMono-Regular, Menlo`) strictly for ids, SHAs, and the `/` kbd hint. Scale: 14px body, 13.5px row titles (550 weight masters / 400 children), 13px controls, 12px meta, 11px chips. `font-variant-numeric: tabular-nums` on ages, counts, audit figures. No display face — the category standard earns restraint.

## Components

- **Rows, not cards**: list is a hairline-bordered table; masters carry 550-weight titles, children indent 46px on tree-guide elbows. Hover = subtle fill, never elevation.
- **Pills**: dot + label, tinted fg/bg pairs, 11px. Dep chips are neutral until hovered (accent); blocked chips carry the danger pair always.
- **Icons**: authored inline SVG, 1.6px stroke, 11–16px — commit, blocked, blocks, children (branch), related (link), discovered (subdir), search, refresh, warning. No emoji, no icon font.
- **Landed panel**: green or red tinted full-border panel with MERGED badge + mono commit link; the page's single strongest color moment, earned by data.
- **Kanban**: subtle-ground columns with status dots, white hairline cards, drag-to-state with accent-tinted drop target; writes confirm-gated.
- **Queue bar**: fixed bottom sheet on white, blue count, primary Dispatch.
- **Toast**: dark ink field, white text, bottom-right; errors carry red text.

## Motion

One authored moment: skeleton shimmer on load. Subordinate: 120ms viewswap fade, 150ms queue-bar rise, toast slide. `prefers-reduced-motion` collapses all of it. Nothing else moves.

## Browser surfaces

`accent-color` on checkboxes/file inputs; `::selection` accent at 20%; thin scrollbars (`scrollbar-width: thin`, `--border` thumb, 2px ground inset); visible focus rings (2px accent, 2px offset); permalink reveals on hover AND `:focus-visible`.
