# beads-ui

A lightweight, high-density visual dashboard and Kanban board for repositories using the [Beads (`bd`)](https://github.com/gastownhall/beads) issue tracker.

Zero external dependencies — built with vanilla JavaScript, modern CSS, and a Node.js standard library backend.

![Beads UI Kanban and List View](.impeccable/review/desktop.png)

## Features

- **Live Database Source & Event Streaming**: Reads directly from local embedded Dolt databases via `bd export --all`, streams live changes via `bd events tail --follow` (with per-board toggle in the UI and automatic re-baselining on journal truncation), and optionally consumes `bd serve` HTTP event endpoints (`/v0/beads/events` and `/v0/beads/events:watch`).
- **Hierarchical Dependency Trees**: Multi-generation children inlined under epics with tree-guide elbows; typed dependency chips (`blocks`, `blocked-by`, `related`, `discovered-from`).
- **Kanban Board**: Drag-and-drop cards across status columns (`open`, `in_progress`, `closed`, `deferred`) with confirmation modal before write-back.
- **Review & Discussion Threads**: Comment streams with permalinks, avatar icons, and specialized badges for review/audit reports.
- **Agent Queue Dispatch**: Multi-select issues from list or Kanban and dispatch them to an agent in one click (assigns + labels `queued` + routes comment).
- **Commit Linkage & Audit**: Automatically extracts candidate commit SHAs from close reasons and comments, verifies ancestry against `origin/main` via `git cat-file` and `git merge-base`, and flags unverified or branch-only closures.
- **Screenshot Attachments**: Upload screenshots directly from the UI (`/api/upload`), saved locally and linked in markdown.
- **Multi-Board Switcher**: Automatically discovers all canonical beads repositories on disk or accepts explicit project lists.

## Requirements

- **Node.js**: >= 18.0.0
- **Beads CLI (`bd`)**: Installed and in your `$PATH`
- **Git**: Installed and in your `$PATH`

## Quick Start

1. Clone this repository:
   ```bash
   git clone https://github.com/PaulKinlan/beads-ui.git
   cd beads-ui
   ```

2. Start the server:
   ```bash
   node server.mjs
   ```

3. Open [http://127.0.0.1:7777](http://127.0.0.1:7777) in your browser.

By default, the server scans the current directory and user home directory for canonical Git repositories containing a `.beads` issue tracker.

## Configuration

You can configure `beads-ui` via CLI arguments, environment variables, or a `beads-ui.json` configuration file.

### CLI Arguments

```bash
# Point directly at one or more repositories
node server.mjs /path/to/project1 /path/to/project2

# Custom host and port
node server.mjs --host 0.0.0.0 --port 8080

# Custom configuration file
node server.mjs --config /path/to/beads-ui.json

# Optional: stream events from a running `bd serve` HTTP instance
node server.mjs --serve-url http://127.0.0.1:7778
```

### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Network interface to bind |
| `PORT` | `7777` | Port to listen on |
| `BEADS_DIRS` | `""` | Comma- or colon-separated list of project directories |
| `BEADS_SCAN_DIRS` | `cwd, ~` | Comma- or colon-separated list of root directories to scan |
| `BEADS_SCAN_DEPTH` | `3` | Maximum directory recursion depth during auto-discovery |
| `BEADS_CONFIG` | `""` | Path to JSON config file |
| `BEADS_SERVE_URL` | `""` | Optional `bd serve` HTTP base URL for `/v0/beads/events*` |

### Configuration File (`beads-ui.json`)

Create `beads-ui.json` in the working directory (or specify via `--config`):

```json
{
  "host": "127.0.0.1",
  "port": 7777,
  "scanDirs": ["~/projects"],
  "scanDepth": 3,
  "denyDirs": [
    "worktrees",
    ".cache",
    ".local",
    "node_modules",
    "tmp",
    "uploads"
  ],
  "databases": {
    "my-app": "/home/user/code/my-app",
    "platform": "/home/user/code/platform"
  },
  "aliases": {
    "app": "my-app"
  }
}
```

See `beads-ui.example.json` for a complete template.

## Architecture & Discovery Discipline

- **HTTP Server**: Pure Node.js `node:http`, zero third-party dependencies.
- **Frontend**: Single vanilla HTML/CSS/JS file (`index.html`). No build or bundle steps needed.
- **Writes**: Serialized single-flight command queue. All UI updates shell out through `bd -C <repo> <command>` to protect embedded Dolt databases from concurrent write collisions.
- **Canonical Repo Filter & Trust Boundary**:
  - **Excludes Linked Worktrees**: The discovery engine checks whether `.git` is a directory rather than a file. In Git, linked worktrees have `.git` as a file referencing the main worktree metadata. This single check structurally excludes worktree copies by construction without brittle path regexes.
  - **Integrity Validation**: Verifies that a discovered `.beads` directory actually holds valid configuration (`.beads/config.yaml`) and an active Dolt database (`.beads/embeddeddolt/<db>/.dolt`), preventing half-initialized checkouts from cluttering the board list.
  - **One Entry per Tracker**: Checkouts sharing the exact same underlying Dolt database (such as private backup clones) are detected by database identity; the primary canonical checkout is listed, and duplicates are reported under `/api/dbs` as excluded with the reason.
  - **Fail-Loud Diagnostics**: If `bd export --all` fails or emits diagnostics on stderr, the dashboard displays a clear `could-not-read` named refusal banner instead of misrepresenting unreadable databases as "empty" boards.

## Tests

```bash
npm run check
npm test
```

## License

Apache-2.0
