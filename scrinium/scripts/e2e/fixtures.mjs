// Generates deterministic E2E workspaces under the OS temp directory and
// snapshots/restores the app config so tests never leave settings behind.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigDir } from "./harness.mjs";

export const E2E_ROOT = path.join(os.tmpdir(), "scrinium-e2e");
const E2E_ASSETS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "assets"
);

/** Text files for the language coverage sweep: [relative path, marker]. */
export const LANGUAGE_TEXT_FILES = [
  ["src/main.rs", "SCRINIUM_RS_MARKER"],
  ["src/app.ts", "SCRINIUM_TS_MARKER"],
  ["src/widget.tsx", "SCRINIUM_TSX_MARKER"],
  ["src/script.js", "SCRINIUM_JS_MARKER"],
  ["src/main.py", "SCRINIUM_PY_MARKER"],
  ["src/Main.java", "SCRINIUM_JAVA_MARKER"],
  ["src/lib.cpp", "SCRINIUM_CPP_MARKER"],
  ["src/Program.cs", "SCRINIUM_CS_MARKER"],
  ["src/server.go", "SCRINIUM_GO_MARKER"],
  ["src/app.rb", "SCRINIUM_RB_MARKER"],
  ["src/app.php", "SCRINIUM_PHP_MARKER"],
  ["src/App.swift", "SCRINIUM_SWIFT_MARKER"],
  ["src/Main.kt", "SCRINIUM_KT_MARKER"],
  ["src/lib.lua", "SCRINIUM_LUA_MARKER"],
  ["src/query.sql", "SCRINIUM_SQL_MARKER"],
  ["src/index.html", "SCRINIUM_HTML_MARKER"],
  ["src/styles.css", "SCRINIUM_CSS_MARKER"],
  ["src/config.yaml", "SCRINIUM_YAML_MARKER"],
  ["src/config.toml", "SCRINIUM_TOML_MARKER"],
  ["src/data.json", "SCRINIUM_JSON_MARKER"],
  ["src/README.md", "SCRINIUM_MD_MARKER"],
  ["src/script.sh", "SCRINIUM_SH_MARKER"],
  ["src/main.zig", "SCRINIUM_ZIG_MARKER"],
  ["src/app.dart", "SCRINIUM_DART_MARKER"],
  ["src/Program.fs", "SCRINIUM_FS_MARKER"],
  ["src/Main.hs", "SCRINIUM_HS_MARKER"],
  ["src/default.nix", "SCRINIUM_NIX_MARKER"],
  ["src/Makefile", "SCRINIUM_MAKE_MARKER"],
  ["src/Dockerfile", "SCRINIUM_DOCKER_MARKER"],
  ["src/script.ps1", "SCRINIUM_PS_MARKER"],
  ["src/schema.proto", "SCRINIUM_PROTO_MARKER"],
  ["src/notes.unknownext", "SCRINIUM_UNKNOWN_TEXT"],
];

export const SEARCH_FIXTURE = path.join(E2E_ROOT, "search-workspace");
export const GOVERNANCE_FIXTURE = path.join(E2E_ROOT, "governance-workspace");
export const DIRTY_FIXTURE_1 = path.join(E2E_ROOT, "dirty-ws1");
export const DIRTY_FIXTURE_2 = path.join(E2E_ROOT, "dirty-ws2");
export const WORKSPACE_FIXTURE = path.join(E2E_ROOT, "e2e-workspace");
export const TERMINAL_FIXTURE = path.join(E2E_ROOT, "terminal-workspace");
export const TERMINAL_ALT_FIXTURE = path.join(E2E_ROOT, "terminal-alt");
export const PALETTE_FIXTURE = path.join(E2E_ROOT, "palette-workspace");
export const SPLIT_FIXTURE = path.join(E2E_ROOT, "split-workspace");

export const SIDECAR_RELATIVE =
  process.platform === "win32"
    ? "sidecar/anchor-audit/target/release/anchor-audit.exe"
    : "sidecar/anchor-audit/target/release/anchor-audit";

/** Layer-2 enabled policy pointing at the repo sidecar (resolved via the
 * workspace-relative path, the debug checkout fallback, or the bundled
 * resource directory depending on the build under test). */
export function policyWithSidecar(comment) {
  return [
    `# ${comment}`,
    "max_delete_ratio = 1.0",
    'locked_patterns = [".env", "*.env"]',
    "",
    "[audit]",
    `sidecarExecutable = "${SIDECAR_RELATIVE}"`,
    'sidecarArgs = ["--config", "anchor.policy.toml"]',
    "sidecarTimeoutMs = 5000",
    'sidecarFailPolicy = "fail_closed"',
    "sidecarEnabled = true",
    "",
  ].join("\n");
}

function write(root, relPath, content) {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

export function buildSearchFixture() {
  const root = SEARCH_FIXTURE;
  resetDir(root);

  write(
    root,
    "anchor.policy.toml",
    [
      "# E2E search workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );

  write(
    root,
    "src/main.rs",
    [
      "fn main() {",
      "    let needle = lower;",
      "    let Needle = mixed;",
      "    let needle_value = suffixed;",
      "}",
      "",
    ].join("\n")
  );
  write(
    root,
    "src/notes.md",
    ["# Notes", "needle in markdown", "another Needle line", ""].join("\n")
  );
  write(
    root,
    "src/nested/util.ts",
    [
      "export const needleValue = 1;",
      'export const needle = "Needle";',
      "",
    ].join("\n")
  );
  write(root, "src/app.ts", ["const needle = 1;", "const needle = 2;", ""].join("\n"));
  write(root, "docs/readme.md", "needle in docs\n");

  // Deep tree: the initial Explorer scan stops at l5 (7 path segments); l5's
  // direct children are fetched lazily and l6/l7 continue below the cap.
  write(root, "lazy/l0/l1/l2/l3/l4/l5/leaf.txt", "needle at depth seven\n");
  write(
    root,
    "lazy/l0/l1/l2/l3/l4/l5/l6/l7/goal.txt",
    "needle at the very bottom\n"
  );

  // Ignored directories and binary content must never appear in search.
  write(root, "node_modules/pkg/needle.txt", "needle ignored\n");
  write(root, ".hidden/needle.txt", "needle hidden\n");
  const binaryTarget = path.join(root, "binary.dat");
  fs.writeFileSync(binaryTarget, Buffer.from("needle\0binary", "utf8"));
}

export function seedReplaceFiles() {
  const root = SEARCH_FIXTURE;
  write(
    root,
    "replace/allowed.ts",
    [
      "const needle = 1;",
      "const needle = 2;",
      "const needle_value = 3;",
      "",
    ].join("\n")
  );
  write(root, "replace/locked.env", "needle=secret\n");
}

export function buildGovernanceFixture() {
  const root = GOVERNANCE_FIXTURE;
  resetDir(root);
  write(root, "anchor.policy.toml", policyWithSidecar("E2E governance workspace policy"));
  write(root, "risky.rs", "");
  write(root, "guard.rs", "");
  write(root, "notes.txt", "governance fixture\n");
}

/** Workspace fixture covering language modes, SVG editing, and native media
 * previews (small checked-in assets under scripts/e2e/assets). */
export function buildWorkspaceFixture() {
  const root = WORKSPACE_FIXTURE;
  resetDir(root);
  write(root, "anchor.policy.toml", policyWithSidecar("E2E workspace/media/language policy"));
  for (const [relPath, marker] of LANGUAGE_TEXT_FILES) {
    if (relPath === "src/notes.unknownext") continue;
    write(root, relPath, `${marker}\n`);
  }
  write(root, "src/notes.unknownext", "SCRINIUM_UNKNOWN_TEXT\n");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.copyFileSync(
    path.join(E2E_ASSETS_DIR, "drawing.svg"),
    path.join(root, "src/drawing.svg")
  );
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  for (const name of ["pixel.jpg", "clip.mp4", "tone.mp3"]) {
    fs.copyFileSync(
      path.join(E2E_ASSETS_DIR, name),
      path.join(root, "assets", name)
    );
  }
  fs.writeFileSync(
    path.join(root, "assets/blob.bin"),
    Buffer.from([0x0b, 0x30, 0x55, 0x7a, 0x00, 0xff, 0x10, 0x20, 0x30, 0x40])
  );
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.copyFileSync(
    path.join(E2E_ASSETS_DIR, "sample.pdf"),
    path.join(root, "docs/sample.pdf")
  );
}

/** Two small workspaces for the unsaved-buffer guard: ws1 has a governance-
 * locked file, ws2 has its own clean file so Save All vs Discard All can be
 * distinguished from disk contents. */
export function buildDirtyFixtures() {
  resetDir(DIRTY_FIXTURE_1);
  resetDir(DIRTY_FIXTURE_2);
  write(
    DIRTY_FIXTURE_1,
    "anchor.policy.toml",
    [
      "# E2E dirty-buffer workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env", "locked.txt"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(DIRTY_FIXTURE_1, "a.txt", "alpha\n");
  write(DIRTY_FIXTURE_1, "b.txt", "beta\n");
  write(DIRTY_FIXTURE_1, "locked.txt", "locked\n");
  write(
    DIRTY_FIXTURE_2,
    "anchor.policy.toml",
    [
      "# E2E dirty-buffer workspace 2 policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(DIRTY_FIXTURE_2, "c.txt", "gamma\n");
}

/** Small isolated workspace for the on-demand terminal surface. */
export function buildTerminalFixture() {
  resetDir(TERMINAL_FIXTURE);
  write(
    TERMINAL_FIXTURE,
    "anchor.policy.toml",
    [
      "# E2E terminal workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(TERMINAL_FIXTURE, "notes.txt", "terminal fixture\n");
  resetDir(TERMINAL_ALT_FIXTURE);
  write(
    TERMINAL_ALT_FIXTURE,
    "anchor.policy.toml",
    [
      "# E2E terminal alt workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(TERMINAL_ALT_FIXTURE, "alt.txt", "terminal alt fixture\n");
}

/** Small workspace with predictable names for palette/quick-open ranking. */
export function buildPaletteFixture() {
  resetDir(PALETTE_FIXTURE);
  write(
    PALETTE_FIXTURE,
    "anchor.policy.toml",
    [
      "# E2E palette workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(PALETTE_FIXTURE, "notes.txt", "palette fixture notes\n");
  write(
    PALETTE_FIXTURE,
    "src/apple.ts",
    'export const apple = "PALETTE_APPLE";\n'
  );
  write(
    PALETTE_FIXTURE,
    "src/banana.ts",
    'export const banana = "PALETTE_BANANA";\n'
  );
  write(
    PALETTE_FIXTURE,
    "src/strawberry.ts",
    'export const strawberry = "PALETTE_STRAWBERRY";\n'
  );
  write(
    PALETTE_FIXTURE,
    "src/components/Button.tsx",
    'export const button = "PALETTE_BUTTON";\n'
  );
  write(PALETTE_FIXTURE, "docs/guide.md", "# Palette Guide\n");
}

/** Workspace with multiple source files for split editor testing. */
export function buildSplitFixture() {
  resetDir(SPLIT_FIXTURE);
  write(
    SPLIT_FIXTURE,
    "anchor.policy.toml",
    [
      "# E2E split editor workspace policy",
      "max_delete_ratio = 1.0",
      'locked_patterns = [".env", "*.env"]',
      "",
      "[audit]",
      "sidecarEnabled = false",
      "",
    ].join("\n")
  );
  write(
    SPLIT_FIXTURE,
    "src/main.rs",
    'fn main() { println!("SPLIT_MAIN"); }\n'
  );
  write(
    SPLIT_FIXTURE,
    "src/lib.rs",
    'pub fn lib_fn() -> i32 { 42 }\n'
  );
  write(
    SPLIT_FIXTURE,
    "src/app.ts",
    'export const app = "SPLIT_APP";\n'
  );
  write(
    SPLIT_FIXTURE,
    "src/widget.tsx",
    'export const widget = "SPLIT_WIDGET";\n'
  );
  write(
    SPLIT_FIXTURE,
    "src/utils.ts",
    'export const util = "SPLIT_UTIL";\n'
  );
}

export function removeFixtures() {
  fs.rmSync(E2E_ROOT, { recursive: true, force: true });
}

/**
 * Snapshot the real app config (if any), start the suite from a clean config,
 * and return a restore() callback that puts the original state back.
 */
export function backupAndResetConfig() {
  const configDir = defaultConfigDir();
  const backupDir = path.join(
    E2E_ROOT,
    `config-backup-${Date.now()}-${process.pid}`
  );
  const existed = fs.existsSync(configDir);
  fs.mkdirSync(E2E_ROOT, { recursive: true });
  if (existed) {
    fs.cpSync(configDir, backupDir, { recursive: true });
  }
  fs.rmSync(configDir, { recursive: true, force: true });
  return {
    configDir,
    restore() {
      fs.rmSync(configDir, { recursive: true, force: true });
      if (existed && fs.existsSync(backupDir)) {
        fs.mkdirSync(path.dirname(configDir), { recursive: true });
        fs.cpSync(backupDir, configDir, { recursive: true });
      }
      fs.rmSync(backupDir, { recursive: true, force: true });
    },
  };
}

/** Find the workspace-scoped audit history file containing a marker path. */
export function findAuditHistoryFile(configDir, marker) {
  if (!fs.existsSync(configDir)) return null;
  for (const name of fs.readdirSync(configDir)) {
    if (!name.startsWith("audit-history-") || !name.endsWith(".json")) continue;
    const filePath = path.join(configDir, name);
    try {
      const entries = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(entries) && entries.some((entry) => entry.path === marker)) {
        return filePath;
      }
    } catch {
      // Ignore files being rewritten concurrently.
    }
  }
  return null;
}
