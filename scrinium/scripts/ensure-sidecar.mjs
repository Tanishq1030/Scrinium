// Builds the release `anchor-audit` sidecar when the binary is missing or
// older than its Rust sources. Tauri bundles the result as a resource.
import { existsSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sidecarDir = path.join(repoRoot, "sidecar", "anchor-audit");
const manifest = path.join(sidecarDir, "Cargo.toml");
const binary = path.join(
  sidecarDir,
  "target",
  "release",
  process.platform === "win32" ? "anchor-audit.exe" : "anchor-audit"
);

function newestMtime(target) {
  if (!existsSync(target)) return 0;
  const stats = statSync(target);
  if (!stats.isDirectory()) return stats.mtimeMs;
  let newest = stats.mtimeMs;
  for (const entry of readdirSync(target)) {
    newest = Math.max(newest, newestMtime(path.join(target, entry)));
  }
  return newest;
}

const newestSource = Math.max(
  newestMtime(path.join(sidecarDir, "src")),
  newestMtime(path.join(sidecarDir, "Cargo.toml")),
  newestMtime(path.join(sidecarDir, "Cargo.lock"))
);
const binaryMtime = existsSync(binary) ? statSync(binary).mtimeMs : 0;

if (binaryMtime >= newestSource) {
  console.log(`[sidecar] up to date: ${path.relative(repoRoot, binary)}`);
  process.exit(0);
}

console.log("[sidecar] building release anchor-audit binary...");
const result = spawnSync("cargo", ["build", "--release", "--manifest-path", manifest], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (result.error) {
  console.error(`[sidecar] failed to run cargo: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
