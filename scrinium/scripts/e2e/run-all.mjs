// Runs every native E2E suite sequentially against one running Scrinium
// window started with WebView2 remote debugging on port 9222 (or
// SCRINIUM_E2E_PORT). Each suite snapshots/restores the app config and removes
// its own temp fixtures.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const suites = [
  "workspace-features.mjs",
  "dirty-buffer.mjs",
  "workspace-media-language.mjs",
  "terminal-surface.mjs",
  "palette-navigation.mjs",
  "split-editor.mjs",
];

let failed = false;
for (const suite of suites) {
  console.log(`\n=== ${suite} ===`);
  const result = spawnSync(process.execPath, [path.join(here, suite)], {
    stdio: "inherit",
  });
  if (result.error) {
    console.error(`Failed to run ${suite}:`, result.error);
    failed = true;
    break;
  }
  if (result.status !== 0) {
    console.error(`${suite} failed with exit code ${result.status}`);
    failed = true;
    break;
  }
}

if (failed) process.exit(1);
console.log("\nAll native E2E suites passed.");
