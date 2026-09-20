# beads-ui

A lightweight, high-density visual dashboard and Kanban board for repositories using the [Beads (`bd`)](https://github.com/gastownhall/beads) issue tracker.

Zero external dependencies — built with vanilla JavaScript, modern CSS, and a Node.js standard library backend.

![Beads UI Kanban and List View](.impeccable/review/desktop.png)

## Features

- **Live Database Source**: Reads directly from local embedded Dolt databases via `bd export` with background cache (20s TTL). Never relies on stale static exports.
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

## Architecture

- **HTTP Server**: Pure Node.js `node:http`, zero third-party dependencies.
- **Frontend**: Single vanilla HTML/CSS/JS file (`index.html`). No build or bundle steps needed.
- **Writes**: Serialized single-flight command queue. All UI updates shell out through `bd -C <repo> <command>` to protect embedded Dolt databases from concurrent write collisions.
- **Canonical Repo Filter**: Only directories with a real `.git/` folder are treated as primary boards. Git worktrees (where `.git` is a pointer file) and duplicate database copies are automatically excluded from the project switcher.

## License

Apache-2.0
