# Scrinium

Scrinium is a standalone, Tauri-based desktop IDE: a VS Code-style workspace explorer, local Monaco editor, governance/audit console, and native media previews for the files in your project. The terminal is a separate product surface, so there is no permanent terminal split competing with the editor.

## Features

- **Workspace picker with persistence** — switch the open folder from the Explorer banner (`Switch`), `Ctrl+Shift+O`, the command palette, or Settings. Use the native folder dialog (`Browse...`) or paste an absolute path. The last valid workspace is saved to `settings.json` in the app config directory and restored on the next launch. Invalid or deleted folders fall back to the default workspace.
- **Local Monaco editor** — Monaco and its workers are bundled by Vite (no CDN), with eight selectable theme palettes. Tabs are isolated by workspace-relative path and keep cursor/selection metadata in sync.
- **Broad language support** — 200+ extension mappings plus special filenames (`Makefile`, `Dockerfile`, `CMakeLists.txt`, ...). Unrecognized text extensions open as editable `plaintext` rather than failing. Additional Monarch grammars are built in for TOML, Zig, Nim, Nix, Haskell, OCaml, Erlang, Elm, Groovy, Makefile, CMake, Fish, AWK, V, Odin, and Gleam.
- **Safe previews for every file type**
  - SVG opens as a rendered image with **Edit Source** / **Preview SVG** toggling; edits save through governance like any text file.
  - Images (PNG, JPG, GIF, WebP, BMP, ICO, AVIF), video (MP4, WebM, OGV, MOV, MKV), audio (MP3, WAV, OGG, M4A, AAC, FLAC, Opus), and PDFs open in read-only preview tabs.
  - Known binaries and unknown non-UTF-8 files open as a read-only hex dump (first 256 bytes).
  - Preview bytes are read via `read_workspace_file_bytes`; in-memory previews are capped at 256 MB.
- **Yggdrasil workspace explorer** — host-provided tree with filtering, refresh, new file/folder, rename, delete, and context menus. All mutations go through the Rust workspace commands.
- **Workspace content search** — press `Ctrl+Shift+F` (or click the Search activity bar) to search text files. Results are grouped by file with line:column locations and previews; clicking a match opens the file, flips SVG tabs from preview to source when needed, and reveals the exact location in Monaco. Toggle **Aa** for Match Case, and use `Ctrl+F` for Monaco's built-in in-editor find widget. Search skips ignored/hidden directories (`node_modules`, `target`, `.git`, `dist`), symlinks, non-UTF-8 or binary files, and files over 2 MB, and caps results at 200 matching lines.
- **Governance built in**
  - **Layer-1 (Rust hard guards, never overridable):** protected path patterns (`.env`, keys, certificates), `max_delete_ratio`, path traversal/symlink containment, and create-only protection.
  - **Layer-2 (`anchor-audit` sidecar):** JSON-RPC checks for blocks (`AUDIT-001` / `ANCHOR_BYPASS`) and `require_approval` verdicts. Approval is scoped to `(relPath, contentSha256, ruleIds)`; stale SHA-256 values and partial rule acknowledgements are rejected.
  - The policy file is `anchor.policy.toml` at the workspace root; switching workspaces reloads it. Fail-closed/fail-open behavior, timeout, and enablement follow the `[audit]` section.

## Prerequisites

- Node.js 20.19+ or 22.12+ (developed with Node 26)
- Rust stable (edition 2024 / rustc 1.85+)
- [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS (WebView2 on Windows, WebKitGTK on Linux, Xcode CLT on macOS)

## Development

```bash
npm install
npm run tauri dev
```

`tauri dev` runs `npm run sidecar:build` first. `scripts/ensure-sidecar.mjs` builds `sidecar/anchor-audit` in release mode when the binary is missing or older than its sources, so the Layer-2 sidecar is ready during development.

Other scripts:

```bash
npm run dev          # frontend only (browser mock transport)
npm run build        # type-check + production frontend bundle
npm run lint         # oxlint
npm run sidecar:build
npm run tauri build  # packaged desktop build
```

The browser-only `npm run dev` transport uses an in-memory mock workspace and mock governance checks. The native Tauri transport is required for real filesystem access, the native folder picker, and the sidecar.

## Packaging and sidecar resolution

`tauri.conf.json` wires the sidecar build into both `beforeDevCommand` and `beforeBuildCommand`. Platform overlays bundle the release executable as a Tauri resource:

- `src-tauri/tauri.windows.conf.json` → `sidecar/anchor-audit.exe`
- `src-tauri/tauri.linux.conf.json` / `tauri.macos.conf.json` → `sidecar/anchor-audit`

At runtime, `commands::resolve_sidecar_executable` resolves the configured executable in this order:

1. An absolute `sidecarExecutable` is used verbatim.
2. Bundled resource: `<resource_dir>/sidecar/<file name>`, then `<resource_dir>/<configured path>`.
3. Workspace-relative path.
4. Debug builds only: the repository checkout (`CARGO_MANIFEST_DIR/..`).

If the sidecar cannot be spawned, times out, or returns malformed/error JSON-RPC, the configured failure policy applies: `fail_closed` blocks the write with `LAYER2_UNAVAILABLE`, while `fail_open` allows it with a warning.

## Workspace persistence

The selected workspace is stored as canonical absolute path (without Windows `\\?\` prefixes) in the app config directory:

- Windows: `%APPDATA%\com.scrinium.app\settings.json`
- macOS: `~/Library/Application Support/com.scrinium.app/settings.json`
- Linux: `~/.config/com.scrinium.app/settings.json`

On launch, a persisted folder that no longer exists is ignored and the default workspace is used. Switching workspaces resets open tabs, dirty buffers, diagnostics, pending approvals, search state, and audit logs before loading the new tree.

## Project layout

```
src/                  React + Monaco frontend
  App.tsx             IDE shell, workspace picker, tabs, governance flows
  components/         Yggdrasil explorer, previews, terminal pane (separate surface)
  lib/fileTypes.ts    extension/filename classification and language mapping
  lib/monacoSetup.ts  local Monaco workers + custom Monarch grammars
  lib/ipc.ts          Tauri/mock IPC boundary
src-tauri/            Tauri host, workspace runtime, policy + sidecar orchestration
sidecar/anchor-audit/ Layer-2 audit sidecar (JSON-RPC over stdio)
scripts/              sidecar build freshness helper
```
