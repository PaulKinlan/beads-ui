# Surface brief — tracker main surface (list / kanban / audit / detail)

Scope: the whole beads-ui single-page tool. Visitor mode: **Operate** — Paul completes tracking tasks; scanability, consistency, native expectations outrank expression.

Audience: Paul + agent fleet; job: read live beads state in seconds, act without the CLI. Constraints: vanilla, no build, tailscale-only, live DB with confirm-gated writes.

## Direction contract

THESIS: The category standard executed at full fidelity — a tracker that looks like the best version of what it is, refusing the AI-default dark-neon look and every smuggled quirk.

OWN-WORLD: white ground, #f6f7f8 subtle sections, hairline #e5e7eb borders, ink #1f2328, one blue accent #0969da; system sans, tabular numerals for ids and times; drawn 1.5px-stroke SVG icons; status vocabulary as GitHub-class tinted pills.

STORY: Paul opens it, sees true fleet state in seconds, acts (claim/close/queue/comment) with confidence that every write hit the live DB.

FIRST VIEWPORT: white top bar (brand, live sync count, refresh); one toolbar row (search with /, status, priority, db, segmented List/Kanban/Audit, Queue); below, a single hairline-bordered table of issue rows — priority chip, title, pill row with id + dep chips, right-aligned age; masters with children indented on tree guides; closed dependents greyed.

FORM: code-led build of the canon direction; seed key 23e2748b. Signature interaction: kanban drag-to-state with confirm-gated write-back. Canon comp (canon.png) rides as critique reference only.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
