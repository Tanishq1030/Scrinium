# Scrinium

[![CI](https://github.com/Tanishq1030/Scrinium/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Tanishq1030/Scrinium/actions/workflows/ci.yml)

Scrinium is a standalone, Tauri-based desktop IDE: a VS Code-style workspace explorer, local Monaco editor, workspace content search and replace, governance/audit console, and native media previews for the files in your project. The terminal is a separate product surface, so there is no permanent terminal split competing with the editor.

## Features

- **Workspace picker with persistence and recent workspaces** — switch the open folder from the Explorer banner (`Switch`), `Ctrl+Shift+O`, the command palette, or Settings. Use the native folder dialog (`Browse...`) or paste an absolute path. The workspace dialog and Settings both list recent workspaces (most recent first, current workspace disabled); clicking a recent entry switches back to it. The last valid workspace is saved to `settings.json` in the app config directory and restored on the next launch. Invalid or deleted folders fall back to the default workspace.
- **Per-workspace session restore** — open tabs (workspace-relative paths only, never buffer contents) and the active tab are saved per workspace in `settings.json` (debounced after changes) and restored on launch or reload. At most 32 tabs are stored, deduplicated and sanitized; stale or invalid paths are ignored. Switching workspaces resets tabs, search state, diagnostics, approvals, and the workspace's stored session.
- **Unsaved-buffer protection** — dirty tabs are marked in the tab strip and Explorer. Closing a dirty tab (`Ctrl+W`, the tab ×, context menu, or command palette) or switching workspaces prompts to **Save**, **Discard**, or **Cancel** (Save All / Discard All for workspace switches, with the affected paths listed). Saves still run through governance: a block or `require_approval` verdict leaves the tab open and dirty, and disk unchanged. The delete confirmation also warns when open tabs under the deleted entry have unsaved edits.
- **Local Monaco editor** — Monaco and its workers are bundled by Vite (no CDN), with eight selectable theme palettes. Tabs are isolated by workspace-relative path and keep cursor/selection metadata in sync. Edits, cursor jumps, and search reveals all target the exact line and UTF-16 column Monaco expects.
- **Broad language support** — 200+ extension mappings plus special filenames (`Makefile`, `Dockerfile`, `CMakeLists.txt`, ...). Unrecognized text extensions open as editable `plaintext` rather than failing. Additional Monarch grammars are built in for TOML, Zig, Nim, Nix, Haskell, OCaml, Erlang, Elm, Groovy, Makefile, CMake, Fish, AWK, V, Odin, and Gleam.
- **Safe previews for every file type**
  - SVG opens as a rendered image with **Edit Source** / **Preview SVG** toggling; edits save through governance like any text file.
  - Images (PNG, JPG, GIF, WebP, BMP, ICO, AVIF), video (MP4, WebM, OGV, MOV, MKV), audio (MP3, WAV, OGG, M4A, AAC, FLAC, Opus), and PDFs open in read-only preview tabs.
  - Known binaries and unknown non-UTF-8 files open as a read-only hex dump (first 256 bytes).
  - Preview bytes are read via `read_workspace_file_bytes`; file previews are capped at 256 MB. Binary and non-text files are never overwritten by the editor.
- **Yggdrasil workspace explorer** — host-provided tree with filtering, refresh, new file/folder, rename, delete, and context menus. The initial scan stops at depth 6; folders at the boundary are shown collapsed and expand lazily via `list_workspace_folder`, so deep trees can be browsed and deep files opened without loading everything up front. All mutations go through the Rust workspace commands and Layer-1 guards (path containment, protected paths, delete ratio). The explorer component receives nodes and callbacks only and has no filesystem or Tauri access.
- **Workspace content search** — press `Ctrl+Shift+F` (or click the Search activity bar) to search text files. Results are grouped by file with line:column locations, trimmed line previews, and highlighted matched slices using UTF-16 offsets. Clicking a match opens the file, flips SVG tabs from preview to source when needed, and reveals the exact location in Monaco.
  - Toggle **Aa** (Match Case), whole-word matching, and **regex** mode. Invalid regexes report an inline error instead of crashing. Include/exclude glob fields narrow the search: patterns are split on commas, semicolons, or newlines at brace depth 0, support `{a,b}` alternation, treat patterns without `/` as basename matches, and support `**` recursion (for example `src/**/*.{rs,md}`). Search is debounced (180 ms) with stale-response cancellation.
  - **Replace** reveals the replacement row; **Replace All** sends the query/replacement through the Rust `replace_workspace_files` command. Every affected file is rewritten through the same governance write pipeline as an editor save: allowed files are updated, while blocked or `require_approval` files are left untouched and reported in the replace summary, governance log, diagnostics, and audit history. Clean open tabs refresh to the updated content and search results re-run.
  - Uses Rust `search_workspace_files(query, options)` / `replace_workspace_files(query, replacement, options)`; the browser mock transport implements the same semantics.
  - Skips ignored and hidden directories (`node_modules`, `target`, `.git`, `dist`, and any dot-directory), symlinks, non-UTF-8 or NUL-containing files, and files over 2 MB. Returns at most one match per line (first occurrence), capped at 200 matching lines total with a truncation notice; columns are UTF-16 code units. The search itself is not depth-capped.
  - `Ctrl+F` focuses Monaco's built-in in-editor find widget for the active editor.
- **Governance built in**
  - **Layer-1 (Rust hard guards, never overridable):** protected path patterns (`.env`, keys, certificates), `max_delete_ratio`, path traversal/symlink containment, and create-only protection. Block verdicts carry rule ids such as `L1-PATH` and `L1-POLICY`.
  - **Layer-2 (`anchor-audit` sidecar):** JSON-RPC checks for blocks (`AUDIT-001` / `ANCHOR_BYPASS`) and `require_approval` verdicts. Approval is scoped to `(relPath, contentSha256, ruleIds)`; stale SHA-256 values and partial rule acknowledgements are rejected. Unavailable or malformed sidecar responses follow `fail_closed` (block with `LAYER2_UNAVAILABLE`) or `fail_open` (allow with a warning).
  - **Approval review** — a `require_approval` verdict pauses the write and shows an approval card. **Review Approval…** opens a modal listing the file, rule ids, reason, content SHA-256, and a buffer preview. **Approve & Write** approves the exact pending buffer (even if another tab is active) and writes it; `Escape` closes the modal while keeping the pending hold available.
  - **Policy hot reload** — the policy file is `anchor.policy.toml` at the workspace root. Saving the policy file (or replacing it through Replace All) immediately reloads it for subsequent writes, so lock/unlock and sidecar changes take effect without restarting; switching workspaces also reloads it. Fail-closed/fail-open behavior, timeout, enablement, executable path, and arguments follow the `[audit]` section.
  - **Audit history** — governance events are appended to a per-workspace audit file in the app config directory (up to 500 newest-first entries) and reloaded into the governance panel. **Export** writes a JSON snapshot under `audit-exports/scrinium-audit-<timestamp>.json` containing `{ exportedAtMs, count, entries }`; **Clear** removes the workspace's audit history.
- **Keyboard-first Command Palette and Quick Open** — `Ctrl+Shift+P` opens the command palette and `Ctrl+P` opens Quick Open with fuzzy subsequence matching over command names, file names, and full workspace paths (whitespace in the query is ignored). Matches are highlighted and ranked: contiguous and boundary matches score higher, open tabs are boosted in Quick Open, and the top 50 files are shown. Use `Up`/`Down` to move the highlighted result with wrap-around, `Enter` to run the command or open the file, and `Escape` to dismiss. Empty queries show every result in a stable order, typing resets the selection to the top result, and both dialogs show explicit empty states. Only one palette overlay is open at a time.
- **On-demand terminal surface** — the terminal is a separate overlay drawer, collapsed by default and opened with `Ctrl+\``, the status-bar **Terminal** toggle, or the command palette (`Toggle Terminal`). There is no permanent terminal split beside the editor: opening or closing the drawer leaves the editor layout untouched. The drawer has a draggable top resize handle (height persisted), tabs with independent live PTY sessions that keep running while hidden, close-tab controls, and a shell picker for new tabs. Available shells are discovered and validated by the Rust host (`list_terminal_shells`): Windows offers PowerShell, Command Prompt, and Git Bash (resolved to a real Git for Windows `bash.exe`, not the WSL launcher); Unix offers `bash`, `zsh`, and `sh` from `PATH` or standard bin directories. New PTYs start in the active workspace root with `TERM=xterm-256color`, resize with the drawer, and are killed when their tab, drawer, or workspace closes. While the terminal has focus, keystrokes go to the terminal instead of the editor shortcuts (only `Ctrl+\`` is intercepted to toggle the drawer).
- **Split editor panes** — `Ctrl+\` splits right, `Ctrl+Shift+\` splits down. Each pane has its own tab strip and editor; click a pane to focus. A file opens in only one pane (jumps to existing). `Ctrl+W` closes the tab, or the pane once empty.
- **IDE shell** — activity bar (Explorer, Search, Governance, Settings), collapsible/resizable sidebar, multi-tab editor, governance/problems panel, status bar, command palette (`Ctrl+Shift+P`), quick open (`Ctrl+P`), and modal prompts.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+S` | Save active file (through governance) |
| `Ctrl+Shift+S` | Save As... |
| `Ctrl+W` | Close active tab (prompts when the tab has unsaved changes); closes pane when empty |
| `Ctrl+N` | New file |
| `Ctrl+P` | Quick open file (fuzzy search, `Up`/`Down` + `Enter`) |
| `Ctrl+Shift+P` | Toggle command palette (fuzzy search, `Up`/`Down` + `Enter`) |
| `Ctrl+F` | Find in current file (Monaco find widget) |
| `Ctrl+Shift+F` | Focus workspace Search sidebar (reopens a collapsed sidebar) |
| `Ctrl+Shift+O` | Switch workspace |
| `Ctrl+B` | Toggle sidebar |
| `Ctrl+\` | Split editor vertically (pane to the right) |
| `Ctrl+Shift+\` | Split editor horizontally (pane below) |
| `Ctrl+\`` | Toggle the terminal overlay drawer |
| `Escape` | Dismiss palette, menus, or modal dialogs |

`Cmd` on macOS maps to the same shortcuts. Editor shortcuts are suppressed while focus is inside the terminal drawer so terminal input (including `Ctrl+C`, `Ctrl+D`, and `Escape`) reaches the shell.

## Prerequisites

- Node.js 22+ (required by the native E2E harness for built-in `WebSocket`/`fetch`; the app itself builds on Node 20.19+ or 22.12+)
- Rust stable (edition 2024 / rustc 1.85+)
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS (WebView2 on Windows, WebKitGTK on Linux, Xcode CLT on macOS)

## Development

```bash
cd scrinium
npm install
npm run tauri dev
```

`tauri dev` runs `npm run sidecar:build` first. `scrinium/scripts/ensure-sidecar.mjs` builds `sidecar/anchor-audit` in release mode when the binary is missing or older than its sources, so the Layer-2 sidecar is ready during development.

Other scripts (run from `scrinium/`):

```bash
npm run dev          # frontend only (browser mock transport)
npm run build        # type-check + production frontend bundle
npm run lint         # oxlint
npm run sidecar:build
npm run e2e          # run all native E2E suites against the running debug app
npm run tauri build  # packaged desktop build + bundled installer/sidecar
```

The browser-only `npm run dev` transport uses an in-memory mock workspace and mock governance checks. The native Tauri transport is required for real filesystem access, the native folder picker, and the sidecar.

### Tests

```bash
cargo test --manifest-path scrinium/src-tauri/Cargo.toml
```

Rust tests cover Layer-1 policy evaluation, write/delete/create/rename guards, path containment and canonicalization, approval binding, sidecar verdict parsing, sidecar resolution order, workspace persistence and recent order, per-workspace sessions, audit history persistence/export/clear, workspace lifecycle, lazy folder listing, content search (filters, globs, UTF-16 columns), replace-through-governance behavior, and the terminal shell catalog (single default, unavailable profiles excluded, unknown shell ids rejected).

#### Native E2E suites

The end-to-end suites drive the real Tauri window over the WebView2 Chrome DevTools Protocol. Start the debug app with remote debugging enabled, then run the suites against it:

```powershell
# PowerShell (Windows)
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
npm run tauri dev
```

In another terminal (from `scrinium/`):

```bash
npm run e2e               # all suites in sequence
npm run e2e:features      # search, filters, lazy explorer, replace, policy hot reload, approvals/audit, sessions/recent workspaces
npm run e2e:dirty         # Ctrl+W, Save/Discard/Cancel, workspace-switch guard, blocked saves, palette Close Tab
npm run e2e:workspace     # workspace picker, tab isolation, language mappings, SVG/media/binary/PDF previews, governance layers
npm run e2e:terminal      # overlay terminal surface: toggles, shell picker, live PTY tabs, workspace cwd, teardown on close/switch
npm run e2e:palette       # command palette + quick open: fuzzy matching, ranking, arrows/Enter/Escape, empty states
npm run e2e:release       # production-build smoke test (DOM + IPC, bundled sidecar) on a running release binary
```

`e2e:release` expects a packaged/installed production build started with WebView2 remote debugging on port 9333 (override with `SCRINIUM_E2E_PORT`). It avoids the dev-only `window.monaco` handle and verifies the bundled `anchor-audit` sidecar via the real Tauri IPC commands.

Each suite starts from a clean app config, builds isolated workspaces under the OS temp directory (`scrinium-e2e`), snapshots and restores the real `%APPDATA%\com.scrinium.app` (or platform equivalent) config directory, and deletes its fixtures afterwards. The harness asserts that no browser console or runtime errors occurred during the run. Set `SCRINIUM_E2E_PORT` or `SCRINIUM_E2E_URL_INCLUDES` to target a different debugging port or page URL.

### Continuous integration

The `.github/workflows/ci.yml` has two jobs (each runs with `scrinium/` as its working directory):

- **checks** (Ubuntu): installs Tauri Linux dependencies, builds the release sidecar, runs `cargo test --manifest-path scrinium/src-tauri/Cargo.toml`, `npm run lint` (from `scrinium/`), and `npm run build` (from `scrinium/`).
- **e2e-windows** (Windows): builds the release sidecar, launches `tauri dev` (from `scrinium/`) with a WebView2 debug-port window config (`--config`, port 9222), waits for the rendered app shell via `scrinium/scripts/e2e/wait-ready.mjs`, runs `npm run e2e` (from `scrinium/`), uploads the dev log, and tears down the process tree.

## Architecture

- **Frontend (`scrinium/src/`)**: React + TypeScript shell in `App.tsx`, Monaco bundled locally via `lib/monacoSetup.ts`, fuzzy match highlighting helpers in `lib/palette.ts`, and a single IPC boundary in `lib/ipc.ts` that selects either the Tauri `invoke` transport or the browser mock.
- **Rust host (`src-tauri/`)**: `AppState` snapshots `(root, Policy, resource_dir)` together under one short lock. Filesystem and sidecar IO happen outside locks, so slow reads or sidecar calls never hold the workspace lock across IPC. Policy checks avoid panics and persisted settings/audit updates are serialized through a persistence lock.
- **Yggdrasil explorer**: receives workspace nodes from the host and reports actions through callbacks only; it has no filesystem or Tauri access of its own. Lazy folder expansion fetches direct children through a callback and merges them into the tree.
- **IPC commands**: `get_workspace_info`, `open_workspace`, `get_recent_workspaces`, `get_session_state`, `save_session_state`, `get_audit_history`, `append_audit_history`, `clear_audit_history`, `export_audit_history`, `list_workspace_files`, `list_workspace_folder`, `search_workspace_files`, `replace_workspace_files`, `read_workspace_file`, `read_workspace_file_bytes`, `write_workspace_file`, `create_workspace_folder`, `rename_workspace_entry`, `delete_workspace_entry`, `list_terminal_shells`, and the `pty_*` terminal surface commands (`pty_spawn`, `pty_write`, `pty_resize`, `pty_kill`). `pty_spawn` runs the requested shell id in the active workspace root and streams output through `pty:output` / `pty:exit` events.
- **Sidecar**: `anchor-audit` speaks JSON-RPC 2.0 over stdio and does not mutate files.

### Policy file

`anchor.policy.toml` at the workspace root controls both layers:

```toml
max_delete_ratio = 0.5
locked_patterns = [".env", "*.env", ".env.*", "secrets.local.env", "*.pem", "*.key"]

[audit]
sidecarExecutable = "sidecar/anchor-audit/target/release/anchor-audit.exe"
sidecarArgs = ["--config", "anchor.policy.toml"]
sidecarTimeoutMs = 1500
sidecarFailPolicy = "fail_closed"   # or "fail_open"
sidecarEnabled = true
```

Saving `anchor.policy.toml` in the editor (or replacing it through Replace All) hot-reloads the workspace policy immediately. A policy file write itself is still evaluated against the governance pipeline before being persisted.

## Packaging and sidecar resolution

`scrinium/tauri.conf.json` wires the sidecar build into both `beforeDevCommand` and `beforeBuildCommand`. Platform overlays bundle the release executable as a Tauri resource:

- `src-tauri/tauri.windows.conf.json` → `sidecar/anchor-audit.exe`
- `src-tauri/tauri.linux.conf.json` / `tauri.macos.conf.json` → `sidecar/anchor-audit`

Running `npm run tauri build` (from `scrinium/`) produces the release executable and platform installers under `src-tauri/target/release/bundle/` (on Windows: MSI package and NSIS setup executable) with the release `anchor-audit` sidecar included as a resource. The Windows installers place `scrinium.exe` and `sidecar\anchor-audit.exe` in the install directory; `npm run e2e:release` smoke-tests that installed layout (or the equivalent extracted MSI files) against the bundled sidecar.

At runtime, `commands::resolve_sidecar_executable` resolves the configured executable in this order:

1. An absolute `sidecarExecutable` is used verbatim.
2. Bundled resource: `<resource_dir>/sidecar/<file name>`, then `<resource_dir>/<configured path>`.
3. Workspace-relative path.
4. Debug builds only: the repository checkout (`CARGO_MANIFEST_DIR/..`).

If the sidecar cannot be spawned, times out, or returns malformed/error JSON-RPC, the configured failure policy applies: `fail_closed` blocks the write with `LAYER2_UNAVAILABLE`, while `fail_open` allows it with a warning.

## Workspace persistence

The app config directory is:

- Windows: `%APPDATA%\com.scrinium.app`
- macOS: `~/Library/Application Support/com.scrinium.app`
- Linux: `~/.config/com.scrinium.app`

`settings.json` stores the canonical absolute workspace path (without Windows `\\?\` prefixes), an ordered `recentWorkspaces` list, and a `sessions` map keyed by workspace root:

```json
{
  "workspace": "C:\\projects\\demo",
  "recentWorkspaces": ["C:\\projects\\demo", "C:\\projects\\other"],
  "sessions": {
    "C:\\projects\\demo": {
      "openTabs": ["src/main.rs", "src/lib.rs"],
      "activeTab": "src/lib.rs"
    }
  }
}
```

Session entries only contain workspace-relative paths (never buffer text). On launch, a persisted folder that no longer exists is ignored and the default workspace is used. Switching workspaces resets open tabs, dirty buffers, diagnostics, pending approvals, search state, audit logs, and the stored session for the new workspace before loading its tree. If any tab has unsaved edits, a confirmation dialog lists the dirty files and offers **Save All**, **Discard All**, or **Cancel**; every save must be allowed by governance before the switch proceeds.

Governance audit history is stored per workspace in `audit-history-<workspace-key>.json` beside `settings.json` (capped at 500 newest-first entries). Exporting writes `audit-exports/scrinium-audit-<timestamp>.json` with `{ "exportedAtMs": ..., "count": ..., "entries": [...] }`. Clearing removes the workspace's audit history file.

## Project layout

```
scrinium/             React + Monaco frontend (run commands from here)
  src/
    App.tsx           IDE shell, workspace picker, tabs, search/replace, governance flows
    components/       Yggdrasil explorer, previews, TerminalDrawer overlay + xterm TerminalPane
    lib/fileTypes.ts  extension/filename classification and language mapping
    lib/monacoSetup.ts local Monaco workers + custom Monarch grammars
    lib/ipc.ts        Tauri/mock IPC boundary
src-tauri/            Tauri host, workspace runtime, policy + sidecar orchestration
sidecar/anchor-audit/ Layer-2 audit sidecar (JSON-RPC over stdio)
scripts/              sidecar build freshness helper
scripts/e2e/          CDP harness, isolated fixtures, native E2E suites and sample assets
.github/workflows/    CI/CD (Ubuntu checks, Windows native E2E)
```

CI lives at the repository root in `.github/workflows/ci.yml` (Ubuntu checks, Windows native E2E).
