// Smoke test for a packaged/installed production build. It intentionally does
// not rely on the dev-only `window.monaco` debug handle: it drives the DOM and
// the same Tauri IPC commands the frontend uses.
//
// Start the installed/built Scrinium executable with WebView2 remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9333"
//   .\scrinium.exe
//   $env:SCRINIUM_E2E_PORT = "9333"; npm run e2e:release
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalPath, connectToApp, sleep } from "./harness.mjs";
import {
  E2E_ROOT,
  GOVERNANCE_FIXTURE,
  backupAndResetConfig,
  buildGovernanceFixture,
} from "./fixtures.mjs";

const backup = backupAndResetConfig();
let app;

try {
  buildGovernanceFixture();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9333),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });
  app.consoleErrors.length = 0;
  await app.reload();

  const { evalJs, waitFor, check } = app;

  async function invoke(command, args = {}) {
    return evalJs(
      `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`
    );
  }

  async function setInputByPlaceholder(placeholder, value) {
    const ok = await evalJs(`(() => {
      const input = [...document.querySelectorAll("input")]
        .find(i => i.placeholder === ${JSON.stringify(placeholder)});
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`Input not found: ${placeholder}`);
    await sleep(70);
  }

  // 1. Shell boot + workspace switch through the real IPC boundary.
  await waitFor("production shell", async () =>
    evalJs(
      'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
    )
  );
  check(
    "production build boots the IDE shell with Tauri IPC",
    (await evalJs('typeof window.__TAURI_INTERNALS__?.invoke')) === "function" &&
      (await evalJs("document.body.innerText")).includes("Explorer")
  );

  const info = await invoke("open_workspace", { path: GOVERNANCE_FIXTURE });
  check(
    "production IPC switches workspace",
    canonicalPath(info.root) === canonicalPath(GOVERNANCE_FIXTURE),
    JSON.stringify(info)
  );

  await app.reload();
  await waitFor("production workspace tree", async () =>
    evalJs(
      '[...document.querySelectorAll(".yggdrasil-node")].map(n => n.textContent).join(" ").includes("risky.rs")'
    )
  );
  const title = await evalJs(
    'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
  );
  check(
    "loaded production workspace renders its tree",
    title.toLowerCase() === canonicalPath(GOVERNANCE_FIXTURE) &&
      (await evalJs("document.body.innerText")).includes("guard.rs"),
    title
  );

  // 2. Open a file through the Explorer UI without debug-only globals.
  await setInputByPlaceholder("Search files", "notes.txt");
  await waitFor("explorer result notes.txt", async () =>
    evalJs(`(() => {
      const btn = [...document.querySelectorAll("button")]
        .find(b => b.textContent.trim() === "notes.txt");
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
  );
  await waitFor("Monaco renders production file", async () =>
    evalJs(
      'document.querySelector(".view-lines")?.innerText.includes("governance") ?? false'
    ),
    15000
  );
  await setInputByPlaceholder("Search files", "");
  check(
    "production bundle opens and renders a workspace file in Monaco",
    (await evalJs("document.querySelectorAll('.scrinium-tab').length")) === 1
  );

  // 3. Bundled Layer-2 sidecar resolution + scoped approval, via IPC.
  const riskyContent = "pub fn risky() {\n    let _ = Some(1).unwrap();\n}\n";
  const riskyPath = path.join(GOVERNANCE_FIXTURE, "risky.rs");
  const pause = await invoke("write_workspace_file", {
    relPath: "risky.rs",
    content: riskyContent,
  });
  check(
    "bundled sidecar resolves in production and pauses require_approval writes",
    pause?.allowed === false &&
      pause?.layer === "layer-2" &&
      pause?.decision === "require_approval" &&
      pause?.ruleIds?.includes("AUDIT-021") &&
      fs.readFileSync(riskyPath, "utf8") === "",
    JSON.stringify(pause)
  );

  const sha256 = createHash("sha256").update(riskyContent, "utf8").digest("hex");
  const stale = await invoke("write_workspace_file", {
    relPath: "risky.rs",
    content: riskyContent,
    approval: {
      relPath: "risky.rs",
      acknowledgeRuleIds: ["AUDIT-021"],
      contentSha256: "0".repeat(64),
    },
  });
  check(
    "bundled sidecar rejects a stale approval hash",
    stale?.allowed === false &&
      stale?.decision === "require_approval" &&
      fs.readFileSync(riskyPath, "utf8") === "",
    JSON.stringify(stale)
  );

  const approved = await invoke("write_workspace_file", {
    relPath: "risky.rs",
    content: riskyContent,
    approval: {
      relPath: "risky.rs",
      acknowledgeRuleIds: ["AUDIT-021"],
      contentSha256: sha256,
    },
  });
  check(
    "bundled sidecar allows the exactly scoped approval write",
    approved?.allowed === true &&
      approved?.decision === "allow" &&
      fs.readFileSync(riskyPath, "utf8") === riskyContent,
    JSON.stringify(approved)
  );

  const guardPath = path.join(GOVERNANCE_FIXTURE, "guard.rs");
  const guard = await invoke("write_workspace_file", {
    relPath: "guard.rs",
    content: 'export const marker = "ANCHOR_BYPASS";\n',
  });
  check(
    "bundled sidecar hard-blocks ANCHOR_BYPASS without writing",
    guard?.allowed === false &&
      guard?.decision === "block" &&
      guard?.ruleIds?.includes("AUDIT-001") &&
      fs.readFileSync(guardPath, "utf8") === "",
    JSON.stringify(guard)
  );

  const envWrite = await invoke("write_workspace_file", {
    relPath: ".env",
    content: "SECRET=1\n",
    createOnly: true,
  });
  check(
    "production build preserves Layer-1 hard guards",
    envWrite?.allowed === false &&
      envWrite?.layer === "layer-1" &&
      envWrite?.ruleIds?.includes("L1-POLICY") &&
      !fs.existsSync(path.join(GOVERNANCE_FIXTURE, ".env")),
    JSON.stringify(envWrite)
  );

  check(
    "no console or runtime errors during production smoke test",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} production release smoke checks passed.`);
} catch (err) {
  console.error("\nE2E FAILED:", err instanceof Error ? err.stack : err);
  if (app?.consoleErrors?.length) {
    console.error("Console errors:", app.consoleErrors);
  }
  process.exitCode = 1;
} finally {
  try {
    app?.close();
  } catch {}
  await sleep(500);
  try {
    backup.restore();
  } catch (err) {
    console.error("Failed to restore app config:", err);
  }
  try {
    fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  } catch {}
}
