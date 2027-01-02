// Native E2E coverage for the workspace UX, search upgrades, governance
// persistence/approval review, and lazy Explorer work.
//
// Requires a running Scrinium window with WebView2/Chromium remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:features
//
// The suite snapshots and restores the real app config directory and builds
// isolated workspaces under the OS temp directory, so it leaves no settings,
// audit files, or fixtures behind.
import fs from "node:fs";
import path from "node:path";
import {
  canonicalPath,
  connectToApp,
  sleep,
} from "./harness.mjs";
import {
  E2E_ROOT,
  GOVERNANCE_FIXTURE,
  SEARCH_FIXTURE,
  backupAndResetConfig,
  buildGovernanceFixture,
  buildSearchFixture,
  findAuditHistoryFile,
  seedReplaceFiles,
} from "./fixtures.mjs";

const CONFIG_DIR = process.env.SCRINIUM_E2E_CONFIG_DIR ?? null;
const backup = backupAndResetConfig();
const configDir = CONFIG_DIR ?? backup.configDir;

function readSettings() {
  return JSON.parse(fs.readFileSync(path.join(configDir, "settings.json"), "utf8"));
}

/** Sessions are keyed by the host's canonical root string (case preserved). */
function sessionFor(settings, root) {
  const target = canonicalPath(root);
  for (const [key, value] of Object.entries(settings.sessions ?? {})) {
    if (canonicalPath(key) === target) return value;
  }
  return undefined;
}

function waitDisk(relPath, expected, timeout = 15000) {
  return app.waitFor(
    `disk ${relPath}`,
    () =>
      fs.existsSync(path.join(SEARCH_FIXTURE, relPath)) &&
      fs.readFileSync(path.join(SEARCH_FIXTURE, relPath), "utf8") === expected,
    timeout
  );
}

let app;
try {
  buildSearchFixture();
  buildGovernanceFixture();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9222),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });

  // Start from a fresh document so stale modals, console history, and
  // in-memory state from earlier runs cannot leak into this suite.
  await app.reload();
  app.consoleErrors.length = 0;

  const { evalJs, waitFor, check } = app;

  // ------------------------------------------------------------------ helpers
  async function ensureExplorerSidebar() {
    const present = await evalJs(
      'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
    );
    if (present) return;
    await app.clickSelector('button[title="Explorer"]');
    await waitFor("explorer sidebar", async () =>
      evalJs(
        'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
      )
    );
  }

  async function ensureSearchSidebar() {
    const present = await evalJs(
      "Boolean(document.querySelector('.scrinium-search-input'))"
    );
    if (present) return;
    await app.clickSelector('button[title="Search"]');
    await waitFor("search sidebar", async () =>
      evalJs("Boolean(document.querySelector('.scrinium-search-input'))")
    );
  }

  async function ensureGovernanceSidebar() {
    const present = await evalJs(
      "Boolean(document.querySelector('.scrinium-audit-export'))"
    );
    if (present) return;
    await app.clickSelector('button[title="Governance"]');
    await waitFor("governance sidebar", async () =>
      evalJs("Boolean(document.querySelector('.scrinium-audit-export'))")
    );
  }

  async function ensureSettingsSidebar() {
    const present = await evalJs(
      "Boolean(document.querySelector('.scrinium-settings-recent'))"
    );
    if (present) return;
    await app.clickSelector('button[title="Settings"]');
    await waitFor("settings sidebar", async () =>
      evalJs("Boolean(document.querySelector('.scrinium-settings-recent'))")
    );
  }

  async function workspaceTitle() {
    return evalJs(
      'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
    );
  }

  async function waitWorkspace(root) {
    const expected = canonicalPath(root);
    await waitFor(`workspace ${root}`, async () => {
      const title = await workspaceTitle();
      return title.toLowerCase() === expected;
    });
  }

  async function treeText() {
    return evalJs(
      '[...document.querySelectorAll(".yggdrasil-node")].map(n => n.textContent).join(" ")'
    );
  }

  async function switchWorkspaceViaDialog(root, expectedTreeText) {
    await ensureExplorerSidebar();
    await app.clickSelector('button[aria-label="Switch workspace"]');
    await waitFor("switch workspace dialog", async () =>
      evalJs(
        'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\') !== null'
      )
    );
    await app.setInput(
      '[role=dialog][aria-label="Switch Workspace"] input',
      root
    );
    await app.clickButtonExact(
      "Open Workspace",
      'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\')'
    );
    await waitFor("switch workspace dialog closed", async () =>
      evalJs("document.querySelector('[role=dialog]') === null")
    );
    await waitWorkspace(root);
    if (expectedTreeText) {
      await waitFor("workspace tree", async () =>
        (await treeText()).includes(expectedTreeText)
      );
    }
  }

  async function activeEditorPath() {
    return evalJs(`(() => {
      const model = window.monaco?.editor?.getEditors?.()[0]?.getModel?.();
      return model?.uri?.path ?? "";
    })()`);
  }

  async function activeEditorValue() {
    return evalJs(
      'window.monaco?.editor?.getEditors?.()[0]?.getModel?.()?.getValue?.() ?? ""'
    );
  }

  async function waitActiveEditorPath(relPath) {
    await waitFor(`active editor ${relPath}`, async () => {
      const uri = await activeEditorPath();
      // Normalize both paths for comparison (handle file:// URIs, backslashes, Windows drive letters)
      let normalizedUri = uri.replace(/^file:\/\//, "").replace(/\\/g, "/");
      const normalizedRelPath = relPath.replace(/\\/g, "/");
      // Remove leading slash if present (from file:///D:/... -> /D:/... -> D:/...)
      if (normalizedUri.startsWith("/")) {
        normalizedUri = normalizedUri.slice(1);
      }
      // Handle Windows drive letter: /D:/path -> D:/path
      normalizedUri = normalizedUri.replace(/^\/([A-Za-z]):\//, "$1:/");
      return normalizedUri.endsWith(`/${normalizedRelPath}`) || normalizedUri === normalizedRelPath;
    });
  }

  async function setEditorValue(text) {
    await evalJs(`(() => {
      const editor = window.monaco?.editor?.getEditors?.()[0];
      const model = editor?.getModel?.();
      if (!model) throw new Error("no active Monaco model");
      model.setValue(${JSON.stringify(text)});
      return true;
    })()`);
    await sleep(140);
  }

  async function tabNames() {
    return evalJs(
      '[...document.querySelectorAll(".scrinium-tab")].map(t => t.textContent.replace(/\\s+/g, " ").trim())'
    );
  }

  async function switchTab(name) {
    const clicked = await evalJs(`(() => {
      const tab = [...document.querySelectorAll(".scrinium-tab")]
        .find(t => t.textContent.includes(${JSON.stringify(name)}));
      if (!tab) return false;
      tab.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`Tab not found: ${name}`);
    await sleep(140);
  }

  async function closeAllCleanTabs() {
    for (let guard = 0; guard < 20; guard++) {
      const count = await evalJs(
        'document.querySelectorAll(".scrinium-tab").length'
      );
      if (count === 0) return;
      const clicked = await evalJs(`(() => {
        const btn = document.querySelector('.scrinium-tab button[title="Close"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) throw new Error("Close tab button unavailable");
      await sleep(90);
      const dialog = await evalJs(
        'document.querySelector(".scrinium-unsaved-dialog") !== null'
      );
      if (dialog) {
        throw new Error("Unexpected unsaved-changes dialog while closing clean tabs");
      }
    }
    throw new Error("Tabs did not close");
  }

  async function openViaExplorer(relPath) {
    await ensureExplorerSidebar();
    const selector = 'input[placeholder="Search files"]';
    await app.setInput(selector, relPath);
    const clicked = await waitFor(`explorer result ${relPath}`, async () =>
      evalJs(`(() => {
        const btn = [...document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === ${JSON.stringify(relPath)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
    );
    await waitActiveEditorPath(relPath);
    await app.setInput(selector, "");
    await sleep(80);
    return clicked;
  }

  async function searchSummary() {
    return evalJs(
      'document.querySelector(".scrinium-search-summary")?.textContent?.trim() ?? ""'
    );
  }

  async function waitSummary(expected) {
    await waitFor(`search summary "${expected}"`, async () => {
      const text = await searchSummary();
      return text === expected;
    });
  }

  async function setSearch(value) {
    await app.setInput(".scrinium-search-input", value);
  }

  async function searchFiles() {
    return evalJs(
      `[...document.querySelectorAll(".scrinium-search-file")].map(b => {
        const spans = b.querySelectorAll("span");
        return {
          path: spans[0]?.textContent?.trim() ?? "",
          count: spans[1]?.textContent?.trim() ?? "",
        };
      })`
    );
  }

  async function waitPressed(selector, expected) {
    await waitFor(
      `${selector} aria-pressed=${expected}`,
      async () =>
        (await evalJs(
          `document.querySelector(${JSON.stringify(selector)})?.getAttribute("aria-pressed")`
        )) === String(expected)
    );
  }

  async function setToggle(selector, desired) {
    const current = await evalJs(
      `document.querySelector(${JSON.stringify(selector)})?.getAttribute("aria-pressed") === "true"`
    );
    if (current !== desired) {
      await app.clickSelector(selector);
      await waitPressed(selector, desired);
    }
  }

  async function auditRows() {
    return evalJs(
      `[...document.querySelectorAll(".scrinium-audit-row")].map(r => ({
        path: r.getAttribute("data-path") ?? "",
        decision: r.getAttribute("data-decision") ?? "",
        text: r.innerText.replace(/\\s+/g, " ").trim(),
      }))`
    );
  }

  async function waitAuditRow(relPath, decision, ruleId, timeout = 15000) {
    return waitFor(
      `audit row ${relPath} ${decision}`,
      async () => {
        const rows = await auditRows();
        return (
          rows.find(
            (row) =>
              row.path === relPath &&
              row.decision === decision &&
              (!ruleId || row.text.includes(ruleId))
          ) || false
        );
      },
      timeout
    );
  }

  async function clickTreeNode(name) {
    const clicked = await evalJs(`(() => {
      const names = [...document.querySelectorAll("button.yggdrasil-node")];
      const btn = names.find((b) => {
        const spans = b.querySelectorAll("span");
        const label = spans[2]?.textContent?.trim();
        return label === ${JSON.stringify(name)};
      });
      if (!btn) return false;
      // Try clicking the button first (for folders)
      btn.click();
      // Also try clicking the text label (for files)
      const label = btn.querySelectorAll("span")[2];
      if (label) label.click();
      // Also try clicking the whole treeitem
      const treeItem = btn.closest('[role="treeitem"]');
      if (treeItem) treeItem.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`Yggdrasil node not found: ${name}`);
    await sleep(300);
  }

  async function waitTreeNode(name) {
    await waitFor(`Yggdrasil node ${name}`, async () => {
      return evalJs(`[...document.querySelectorAll("button.yggdrasil-node")]
        .some(b => b.querySelectorAll("span")[2]?.textContent?.trim() === ${JSON.stringify(name)})`);
    });
  }

  async function treeNodeExpanded(name) {
    return evalJs(`(() => {
      const btn = [...document.querySelectorAll("button.yggdrasil-node")]
        .find(b => b.querySelectorAll("span")[2]?.textContent?.trim() === ${JSON.stringify(name)});
      return btn?.closest('[role="treeitem"]')?.getAttribute("aria-expanded") ?? null;
    })()`);
  }

  // ================================================================ boot
  await waitFor("app shell", async () =>
    evalJs('Boolean(document.querySelector(\'button[title="Explorer"]\'))')
  );

  // ================================================= 1. search + lazy tree
  await switchWorkspaceViaDialog(SEARCH_FIXTURE, "src");
  {
    const tree = await treeText();
    check(
      "search fixture workspace loads into the Explorer",
      tree.includes("src") && tree.includes("docs") && tree.includes("lazy"),
      tree.slice(0, 180)
    );
  }

  await app.dispatchShortcut("f", { shiftKey: true });
  await waitFor("search input", async () =>
    evalJs("Boolean(document.querySelector('.scrinium-search-input'))")
  );
  const focused = await evalJs(
    "document.activeElement?.classList.contains('scrinium-search-input') === true"
  );
  check("Ctrl+Shift+F opens Search and focuses the query input", focused);

  await setSearch("needle");
  await waitSummary("12 matches in 7 files");
  const defaultFiles = await searchFiles();
  const sortedDefault = [...defaultFiles].sort((a, b) =>
    a.path.localeCompare(b.path)
  );
  check(
    "default search is case-insensitive, spans the whole workspace, and skips ignored/binary files",
    JSON.stringify(sortedDefault) ===
      JSON.stringify([
        { path: "docs/readme.md", count: "1" },
        { path: "lazy/l0/l1/l2/l3/l4/l5/l6/l7/goal.txt", count: "1" },
        { path: "lazy/l0/l1/l2/l3/l4/l5/leaf.txt", count: "1" },
        { path: "src/app.ts", count: "2" },
        { path: "src/main.rs", count: "3" },
        { path: "src/nested/util.ts", count: "2" },
        { path: "src/notes.md", count: "2" },
      ]) &&
      defaultFiles.every(
        (f) =>
          !f.path.includes("node_modules") &&
          !f.path.includes(".hidden") &&
          !f.path.includes("binary.dat")
      ),
    JSON.stringify(defaultFiles)
  );
  const highlightInfo = await evalJs(`(() => {
    const marks = [...document.querySelectorAll(".scrinium-search-highlight")];
    const main = [...document.querySelectorAll(".scrinium-search-match")]
      .find(b => (b.getAttribute("title") ?? "").startsWith("src/main.rs:2:"));
    return {
      markCount: marks.length,
      markTexts: marks.slice(0, 4).map(m => m.textContent),
      mainPreview: main?.innerText ?? "",
      mainHasMark: Boolean(main?.querySelector(".scrinium-search-highlight")),
    };
  })()`);
  check(
    "match previews highlight the matched slice using UTF-16 positions",
    highlightInfo.markCount > 0 &&
      highlightInfo.mainHasMark &&
      highlightInfo.mainPreview.includes("let needle = lower;"),
    JSON.stringify(highlightInfo)
  );

  await app.clickSelector(".scrinium-search-case");
  await waitSummary("10 matches in 7 files");
  await app.clickSelector(".scrinium-search-word");
  await waitSummary("8 matches in 7 files");
  await setSearch("Needle");
  await waitSummary("3 matches in 3 files");
  {
    const files = await searchFiles();
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    const marks = await evalJs(
      '[...document.querySelectorAll(".scrinium-search-highlight")].map(m => m.textContent)'
    );
    check(
      "Match Case + Whole Word + UTF-16 highlighting narrow to exact-case whole-word hits",
      JSON.stringify(sorted) ===
        JSON.stringify([
          { path: "src/main.rs", count: "1" },
          { path: "src/nested/util.ts", count: "1" },
          { path: "src/notes.md", count: "1" },
        ]) &&
        marks.length === 3 &&
        marks.every((m) => m === "Needle"),
      JSON.stringify({ sorted, marks })
    );
  }

  // Reset criteria with an empty query between scenario groups.
  async function resetSearchCriteria() {
    await setSearch("");
    await waitFor("empty search summary", async () => {
      const summary = await searchSummary();
      return summary === "Search across text files in this workspace.";
    });
  }

  await resetSearchCriteria();
  await setToggle(".scrinium-search-case", true);
  await setToggle(".scrinium-search-word", false);
  await setToggle(".scrinium-search-regex", false);
  await setSearch("needle(?:Value|_value)");
  await waitSummary("No matches");
  await app.clickSelector(".scrinium-search-regex");
  await waitSummary("2 matches in 2 files");
  {
    const files = await searchFiles();
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    check(
      "regex search supports alternation and matches needle_value / needleValue",
      JSON.stringify(sorted) ===
        JSON.stringify([
          { path: "src/main.rs", count: "1" },
          { path: "src/nested/util.ts", count: "1" },
        ]),
      JSON.stringify(sorted)
    );
  }
  await setSearch("(");
  await waitSummary("Search failed");
  const regexError = await evalJs(
    'document.querySelector(".scrinium-search-error")?.textContent ?? ""'
  );
  check(
    "invalid regex reports an inline search error without crashing",
    /invalid regular expression/i.test(regexError),
    regexError
  );
  await setSearch("needle");
  await waitSummary("10 matches in 7 files");
  await app.clickSelector(".scrinium-search-regex");
  await waitPressed(".scrinium-search-regex", false);

  await resetSearchCriteria();
  await setToggle(".scrinium-search-case", false);
  await setToggle(".scrinium-search-word", false);
  await app.setInput(".scrinium-search-include", "src/**/*.{rs,md}");
  await setSearch("needle");
  await waitSummary("5 matches in 2 files");
  {
    const files = await searchFiles();
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    check(
      "include glob with brace alternation limits search to src/**/*.{rs,md}",
      JSON.stringify(sorted) ===
        JSON.stringify([
          { path: "src/main.rs", count: "3" },
          { path: "src/notes.md", count: "2" },
        ]),
      JSON.stringify(sorted)
    );
  }
  await app.setInput(".scrinium-search-exclude", "src/main.rs");
  await waitSummary("2 matches in 1 file");
  await app.setInput(".scrinium-search-include", "src/**/*.rs, docs/**");
  await app.setInput(".scrinium-search-exclude", "");
  await waitSummary("4 matches in 2 files");
  await app.setInput(".scrinium-search-exclude", "docs/**");
  await waitSummary("3 matches in 1 file");
  await app.setInput(".scrinium-search-include", "");
  await app.setInput(".scrinium-search-exclude", "");
  await waitSummary("12 matches in 7 files");
  check("comma-separated include/exclude glob lists recompute results", true);

  // Lazy expansion beyond the initial tree depth.
  await ensureExplorerSidebar();
  const beforeLazy = await treeText();
  check(
    "folders below the Explorer depth cap are not loaded into the initial tree",
    !beforeLazy.includes("leaf.txt") && !beforeLazy.includes("goal.txt"),
    beforeLazy.slice(-160)
  );
  await clickTreeNode("lazy");
  for (const name of ["l0", "l1", "l2", "l3", "l4"]) {
    await waitTreeNode(name);
    await clickTreeNode(name);
  }
  await waitTreeNode("l5");
  const beforel5 = await treeText();
  check(
    "depth-boundary folder l5 is shown collapsed before lazy loading",
    !beforel5.includes("leaf.txt") && !beforel5.includes("l6"),
    beforel5.slice(-160)
  );
  await clickTreeNode("l5");
  await waitTreeNode("leaf.txt");
  await waitTreeNode("l6");
  const afterL5 = await treeText();
  check(
    "expanding the boundary folder lazily loads its direct children (leaf.txt + l6)",
    afterL5.includes("leaf.txt") &&
      afterL5.includes("l6") &&
      !afterL5.includes("goal.txt") &&
      (await treeNodeExpanded("l5")) === "true",
    afterL5.slice(-200)
  );
  // Test that the lazily loaded leaf.txt (direct child of l5) can be opened
  await clickTreeNode("leaf.txt");
  await sleep(800); // Allow time for file to open via IPC (slow on CI)
  // Use longer timeout for file open via IPC
  await waitFor(`active editor lazy/l0/l1/l2/l3/l4/l5/leaf.txt`, async () => {
    const uri = await activeEditorPath();
    const normalizedUri = uri.replace(/^file:\/\//, "").replace(/\\/g, "/");
    const normalizedRelPath = "lazy/l0/l1/l2/l3/l4/l5/leaf.txt".replace(/\\/g, "/");
    return normalizedUri.endsWith(`/${normalizedRelPath}`) || normalizedUri === normalizedRelPath;
  }, 30000);
  check(
    "a lazily listed deep file opens in the editor",
    (await activeEditorValue()) === "needle at depth seven\n"
  );
  await closeAllCleanTabs();

  // Continue with deeper lazy expansion: l6 -> l7 -> goal.txt
  await clickTreeNode("l6");
  await waitTreeNode("l7");
  await clickTreeNode("l7");
  await waitTreeNode("goal.txt");
  check(
    "lazy expansion continues past depth 6 through nested folders (l6 → l7 → goal.txt)",
    (await treeNodeExpanded("l7")) === "true" &&
      (await treeText()).includes("goal.txt")
  );
  await closeAllCleanTabs();

  // ================================================ 2. Replace All + audit
  seedReplaceFiles();
  await ensureExplorerSidebar();
  await app.clickSelector('button[title="Refresh Explorer"]');
  await waitFor("replace folder refreshed into tree", async () =>
    (await treeText()).includes("replace")
  );
  await openViaExplorer("replace/allowed.ts");
  await ensureSearchSidebar();
  await resetSearchCriteria();
  await setToggle(".scrinium-search-word", true);
  await app.setInput(".scrinium-search-include", "replace/**");
  await setSearch("needle");
  await waitSummary("3 matches in 2 files");
  {
    const files = await searchFiles();
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    check(
      "replace fixture search sees allowed.ts + protected locked.env",
      JSON.stringify(sorted) ===
        JSON.stringify([
          { path: "replace/allowed.ts", count: "2" },
          { path: "replace/locked.env", count: "1" },
        ]),
      JSON.stringify(sorted)
    );
  }
  await setToggle(".scrinium-search-replace-toggle", true);
  await waitFor("replace row", async () =>
    evalJs("Boolean(document.querySelector('.scrinium-replace-input'))")
  );
  await app.setInput(".scrinium-replace-input", "cat");
  await app.clickSelector(".scrinium-replace-all");
  await waitFor("replace summary", async () =>
    evalJs(`(() => {
      const text = document.querySelector(".scrinium-replace-summary")?.innerText ?? "";
      return text.includes("Replaced 2 occurrences in 1 file.") &&
        text.includes("1 file blocked by governance.");
    })()`)
  );
  const replaceSummary = await evalJs(
    'document.querySelector(".scrinium-replace-summary")?.innerText ?? ""'
  );
  const blockedRowText = await evalJs(
    'document.querySelector(".scrinium-replace-blocked")?.innerText ?? ""'
  );
  const allowedAfterReplace = fs.readFileSync(
    path.join(SEARCH_FIXTURE, "replace/allowed.ts"),
    "utf8"
  );
  const lockedAfterReplace = fs.readFileSync(
    path.join(SEARCH_FIXTURE, "replace/locked.env"),
    "utf8"
  );
  check(
    "Replace All rewrites allowed files through governance and reports blocked files",
    replaceSummary.includes("Replaced 2 occurrences in 1 file.") &&
      replaceSummary.includes("1 file blocked by governance.") &&
      blockedRowText.includes("replace/locked.env") &&
      blockedRowText.includes("BLOCK") &&
      blockedRowText.includes("L1-POLICY") &&
      allowedAfterReplace ===
        "const cat = 1;\nconst cat = 2;\nconst needle_value = 3;\n" &&
      lockedAfterReplace === "needle=secret\n",
    JSON.stringify({ replaceSummary, blockedRowText, allowedAfterReplace, lockedAfterReplace })
  );
  await waitSummary("1 match in 1 file");
  const cleanTabValue = await activeEditorValue();
  check(
    "a clean open tab refreshes to the replaced content while search re-runs",
    cleanTabValue ===
      "const cat = 1;\nconst cat = 2;\nconst needle_value = 3;\n",
    cleanTabValue
  );
  await ensureGovernanceSidebar();
  const allowedAudit = await waitAuditRow("replace/allowed.ts", "allow");
  const blockedAudit = await waitAuditRow(
    "replace/locked.env",
    "block",
    "L1-POLICY"
  );
  const auditFile = await waitFor("persisted audit history file", async () =>
    findAuditHistoryFile(configDir, "replace/allowed.ts") ?? false
  );
  const persistedAudit = JSON.parse(fs.readFileSync(auditFile, "utf8"));
  check(
    "replace verdicts land in the governance log and persisted audit history",
    allowedAudit.text.includes("ALLOW") &&
      blockedAudit.text.includes("BLOCK") &&
      persistedAudit.some(
        (entry) => entry.path === "replace/allowed.ts" && entry.decision === "allow"
      ) &&
      persistedAudit.some(
        (entry) =>
          entry.path === "replace/locked.env" &&
          entry.decision === "block" &&
          entry.ruleIds.includes("L1-POLICY")
      ),
    JSON.stringify({ persistedCount: persistedAudit.length })
  );

  // ======================================= 3. policy edit hot reload
  const originalPolicy = fs.readFileSync(
    path.join(SEARCH_FIXTURE, "anchor.policy.toml"),
    "utf8"
  );
  const lockedPolicy = originalPolicy.replace(
    'locked_patterns = [".env", "*.env"]',
    'locked_patterns = [".env", "*.env", "*.ts"]'
  );
  check(
    "policy fixture contains the expected locked_patterns line",
    lockedPolicy !== originalPolicy
  );
  await app.clickSelector(".scrinium-open-policy");
  await waitActiveEditorPath("anchor.policy.toml");
  await openViaExplorer("src/app.ts");
  await waitActiveEditorPath("src/app.ts");
  const originalAppTs = fs.readFileSync(
    path.join(SEARCH_FIXTURE, "src/app.ts"),
    "utf8"
  );
  await switchTab("anchor.policy.toml");
  await waitActiveEditorPath("anchor.policy.toml");
  await setEditorValue(lockedPolicy);
  await app.dispatchShortcut("s");
  await waitDisk("anchor.policy.toml", lockedPolicy);
  await ensureGovernanceSidebar();
  await waitAuditRow("anchor.policy.toml", "allow");

  const editedAppTs = "const edited = true;\n";
  await switchTab("app.ts");
  await waitActiveEditorPath("src/app.ts");
  await setEditorValue(editedAppTs);
  await app.dispatchShortcut("s");
  await waitAuditRow("src/app.ts", "block", "L1-POLICY");
  check(
    "saving anchor.policy.toml immediately enforces the new locked_patterns",
    fs.readFileSync(path.join(SEARCH_FIXTURE, "src/app.ts"), "utf8") ===
      originalAppTs && (await activeEditorValue()) === editedAppTs,
    fs.readFileSync(path.join(SEARCH_FIXTURE, "src/app.ts"), "utf8")
  );

  // Restore the policy; the still-open dirty tab can now save.
  await switchTab("anchor.policy.toml");
  await waitActiveEditorPath("anchor.policy.toml");
  await setEditorValue(originalPolicy);
  await app.dispatchShortcut("s");
  await waitDisk("anchor.policy.toml", originalPolicy);
  await waitFor("restored policy audited", async () => {
    const rows = await auditRows();
    return rows[0]?.path === "anchor.policy.toml" && rows[0]?.decision === "allow";
  });
  await switchTab("app.ts");
  await waitActiveEditorPath("src/app.ts");
  check(
    "blocked save keeps the dirty buffer open for retry after policy reload",
    (await activeEditorValue()) === editedAppTs
  );
  await app.dispatchShortcut("s");
  await waitDisk("src/app.ts", editedAppTs);
  await waitFor("app.ts becomes saveable after restoring policy", async () => {
    const rows = await auditRows();
    return rows[0]?.path === "src/app.ts" && rows[0]?.decision === "allow";
  });
  check(
    "restoring the policy immediately unblocks the next save",
    fs.readFileSync(path.join(SEARCH_FIXTURE, "src/app.ts"), "utf8") ===
      editedAppTs
  );
  await closeAllCleanTabs();

  // ============================== 4. approval review + sidecar governance
  await switchWorkspaceViaDialog(GOVERNANCE_FIXTURE, "risky.rs");
  await openViaExplorer("risky.rs");
  await waitActiveEditorPath("risky.rs");
  const riskyContent = "pub fn risky() {\n    let _ = Some(1).unwrap();\n}\n";
  await setEditorValue(riskyContent);
  await app.dispatchShortcut("s");
  await waitFor("approval banner", async () =>
    evalJs("Boolean(document.querySelector('.scrinium-approval-banner-review'))")
  );
  const riskyDiskAfterPause = fs.readFileSync(
    path.join(GOVERNANCE_FIXTURE, "risky.rs"),
    "utf8"
  );
  await ensureGovernanceSidebar();
  const approvalCard = await evalJs(
    'document.querySelector(".scrinium-approval-card")?.innerText ?? ""'
  );
  const pendingRow = await waitAuditRow(
    "risky.rs",
    "require_approval",
    "AUDIT-021"
  );
  check(
    "Layer-2 require_approval pauses the write and surfaces the approval card",
    riskyDiskAfterPause === "" &&
      approvalCard.includes("risky.rs") &&
      approvalCard.includes("AUDIT-021") &&
      pendingRow.text.includes("REQUIRE_APPROVAL"),
    JSON.stringify({ riskyDiskAfterPause, approvalCard })
  );

  await app.clickSelector(".scrinium-approval-banner-review");
  await waitFor("approval review modal", async () =>
    evalJs(
      'document.querySelector(\'[role=dialog][aria-label="Approval Review"]\') !== null'
    )
  );
  const reviewModal = await evalJs(`(() => {
    const dialog = document.querySelector('[role=dialog][aria-label="Approval Review"]');
    return {
      text: dialog?.innerText ?? "",
      preview: dialog?.querySelector(".scrinium-approval-preview")?.textContent ?? "",
      hasHash: /[0-9a-f]{64}/i.test(dialog?.innerText ?? ""),
    };
  })()`);
  check(
    "Approval Review modal shows file, rule ids, reason, SHA-256 and buffer preview",
    reviewModal.text.includes("risky.rs") &&
      reviewModal.text.includes("AUDIT-021") &&
      reviewModal.text.toLowerCase().includes("content sha-256") &&
      reviewModal.hasHash &&
      reviewModal.preview.includes("Some(1).unwrap()"),
    JSON.stringify(reviewModal).slice(0, 300)
  );
  await app.dispatchEscape();
  await waitFor("approval review closed via Escape", async () =>
    evalJs(
      'document.querySelector(\'[role=dialog][aria-label="Approval Review"]\') === null'
    )
  );
  check(
    "Escape dismisses the review modal while the pending approval stays available",
    fs.readFileSync(path.join(GOVERNANCE_FIXTURE, "risky.rs"), "utf8") === "" &&
      (await evalJs(
        "Boolean(document.querySelector('.scrinium-approval-banner-review'))"
      ))
  );

  await app.clickSelector(".scrinium-approval-review");
  await waitFor("approval review reopened", async () =>
    evalJs(
      'document.querySelector(\'[role=dialog][aria-label="Approval Review"]\') !== null'
    )
  );
  await app.clickSelector(".scrinium-approval-dialog-approve");
  await waitFor("approval dialog closes", async () =>
    evalJs(
      'document.querySelector(\'[role=dialog][aria-label="Approval Review"]\') === null'
    )
  );
  await waitFor("risky.rs written after scoped approval", () =>
    fs.readFileSync(path.join(GOVERNANCE_FIXTURE, "risky.rs"), "utf8") ===
    riskyContent
  );
  await waitFor("approval banner cleared", async () =>
    evalJs("!document.querySelector('.scrinium-approval-banner-review')")
  );
  const approvedRow = await waitAuditRow("risky.rs", "allow");
  check(
    "Approve & Write from the review modal writes the approved content and clears the hold",
    approvedRow.text.includes("ALLOW") &&
      fs.readFileSync(path.join(GOVERNANCE_FIXTURE, "risky.rs"), "utf8") ===
        riskyContent
  );

  // Layer-2 hard block stays non-overridable in the UI.
  await openViaExplorer("guard.rs");
  await waitActiveEditorPath("guard.rs");
  await setEditorValue('export const marker = "ANCHOR_BYPASS";\n');
  await app.dispatchShortcut("s");
  await ensureGovernanceSidebar();
  const guardRow = await waitAuditRow("guard.rs", "block", "AUDIT-001");
  check(
    "ANCHOR_BYPASS is blocked by Layer-2 with no approval prompt",
    fs.readFileSync(path.join(GOVERNANCE_FIXTURE, "guard.rs"), "utf8") === "" &&
      guardRow.text.includes("BLOCK") &&
      !(await evalJs(
        "Boolean(document.querySelector('.scrinium-approval-banner-review'))"
      ))
  );

  // ============================================== 5. audit export + session
  await app.clickSelector(".scrinium-audit-export");
  const exportNotice = await waitFor("audit export notice", async () => {
    const text = await evalJs(
      'document.querySelector(".scrinium-audit-notice")?.textContent ?? ""'
    );
    return text.startsWith("Exported ") ? text : false;
  });
  const exportPath = exportNotice.split(" to ").slice(1).join(" to ").trim();
  const exportData = fs.existsSync(exportPath)
    ? JSON.parse(fs.readFileSync(exportPath, "utf8"))
    : null;
  check(
    "audit history exports to a JSON file under app config with all entries",
    Boolean(exportData) &&
      path.resolve(exportPath).toLowerCase().startsWith(
        path.join(configDir, "audit-exports").toLowerCase()
      ) &&
      exportData.count === exportData.entries.length &&
      exportData.entries.some(
        (entry) => entry.path === "risky.rs" && entry.decision === "allow"
      ) &&
      exportData.entries.some(
        (entry) =>
          entry.path === "guard.rs" &&
          entry.decision === "block" &&
          entry.ruleIds.includes("AUDIT-001")
      ),
    JSON.stringify({ exportPath, count: exportData?.count })
  );

  // Wait for the debounced session save, then reload and verify restore.
  const expectedSessionTabs = await tabNames();
  await waitFor("session state persisted", () => {
    if (!fs.existsSync(path.join(configDir, "settings.json"))) return false;
    const settings = readSettings();
    const session = sessionFor(settings, GOVERNANCE_FIXTURE);
    return (
      session &&
      session.activeTab === "guard.rs" &&
      session.openTabs.includes("risky.rs") &&
      session.openTabs.includes("guard.rs")
    );
  });
  const historyFileBeforeReload = await waitFor(
    "governance audit history persisted",
    () => findAuditHistoryFile(configDir, "risky.rs") ?? false
  );
  const settingsBeforeReload = readSettings();
  const persistedSession = sessionFor(settingsBeforeReload, GOVERNANCE_FIXTURE);
  check(
    "session state persists paths + active tab per workspace without buffer contents",
    expectedSessionTabs.length === 2 &&
      JSON.stringify([...persistedSession.openTabs].sort()) ===
        JSON.stringify(["guard.rs", "risky.rs"]) &&
      persistedSession.activeTab === "guard.rs",
    JSON.stringify(settingsBeforeReload.sessions)
  );
  check(
    "audit history persists per workspace outside settings.json",
    fs.existsSync(historyFileBeforeReload) &&
      path.basename(historyFileBeforeReload).startsWith("audit-history-")
  );

  await app.reload();
  await waitFor("workspace title after reload", async () => {
    const title = await workspaceTitle();
    return title.toLowerCase() === canonicalPath(GOVERNANCE_FIXTURE);
  });
  await waitFor("tabs restored after reload", async () => {
    const tabs = await tabNames();
    return (
      tabs.length === 2 &&
      tabs.some((t) => t.includes("risky.rs")) &&
      tabs.some((t) => t.includes("guard.rs"))
    );
  });
  await waitActiveEditorPath("guard.rs");
  check(
    "reload restores saved tabs and active tab from the persisted session",
    (await tabNames()).length === 2 &&
      (await activeEditorPath()).endsWith("/guard.rs") &&
      (await activeEditorValue()) === ""
  );
  await ensureGovernanceSidebar();
  await waitFor("audit history restored after reload", async () => {
    const rows = await auditRows();
    return (
      rows.length === 3 &&
      rows.some(
        (row) => row.path === "risky.rs" && row.decision === "allow"
      ) &&
      rows.some(
        (row) => row.path === "guard.rs" && row.decision === "block"
      )
    );
  });
  check("persisted audit history reloads into the governance panel", true);

  await app.clickSelector(".scrinium-audit-clear");
  await waitFor("audit cleared notice", async () => {
    const text = await evalJs(
      'document.querySelector(".scrinium-audit-notice")?.textContent ?? ""'
    );
    return text === "Audit history cleared.";
  });
  await waitFor("audit rows cleared", async () => (await auditRows()).length === 0);
  await waitFor("audit history file removed", () => !fs.existsSync(historyFileBeforeReload));
  check(
    "Clear removes the workspace audit history file and empties the panel",
    (await evalJs("document.body.innerText.includes('No writes yet.')")) === true
  );

  // ================================ 6. recent workspaces + reset on switch
  await ensureExplorerSidebar();
  await app.clickSelector('button[aria-label="Switch workspace"]');
  await waitFor("recent workspaces in switch dialog", async () => {
    const titles = await evalJs(
      '[...document.querySelectorAll(".scrinium-recent-workspace")].map(b => b.title)'
    );
    return (
      titles.length >= 2 &&
      titles.some((t) => t.toLowerCase() === canonicalPath(GOVERNANCE_FIXTURE)) &&
      titles.some((t) => t.toLowerCase() === canonicalPath(SEARCH_FIXTURE))
    );
  });
  const recentDialogState = await evalJs(
    `[...document.querySelectorAll(".scrinium-recent-workspace")].map(b => ({
      title: b.title,
      disabled: b.disabled,
      text: b.innerText.replace(/\\s+/g, " ").trim(),
    }))`
  );
  const currentRecent = recentDialogState.find(
    (b) => b.title.toLowerCase() === canonicalPath(GOVERNANCE_FIXTURE)
  );
  check(
    "Switch Workspace dialog lists recent workspaces and marks the current one",
    currentRecent?.disabled === true &&
      currentRecent.text.includes("(current)"),
    JSON.stringify(recentDialogState)
  );

  const clickedRecent = await evalJs(`(() => {
    const btn = [...document.querySelectorAll(".scrinium-recent-workspace")]
      .find(b => b.title.toLowerCase() === ${JSON.stringify(canonicalPath(SEARCH_FIXTURE))});
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  check("recent workspace button is enabled and clickable", clickedRecent);
  await waitFor("switched via recent workspace", async () => {
    const title = await workspaceTitle();
    return title.toLowerCase() === canonicalPath(SEARCH_FIXTURE);
  });
  await waitFor("tabs reset after switching workspaces", async () =>
    evalJs("document.querySelectorAll('.scrinium-tab').length === 0")
  );
  await waitFor("search state reset after switching workspaces", async () =>
    evalJs(`(() => {
      const input = document.querySelector(".scrinium-search-input");
      if (!input) return true;
      return input.value === "";
    })()`)
  );

  await sleep(450);
  const settingsAfterSwitch = readSettings();
  const searchKey = canonicalPath(SEARCH_FIXTURE);
  const governanceKey = canonicalPath(GOVERNANCE_FIXTURE);
  check(
    "switching via recent workspaces persists workspace + recent order and clears the new workspace session",
    settingsAfterSwitch.workspace?.toLowerCase() === searchKey &&
      settingsAfterSwitch.recentWorkspaces?.[0]?.toLowerCase() === searchKey &&
      settingsAfterSwitch.recentWorkspaces?.some(
        (p) => p.toLowerCase() === governanceKey
      ) &&
      !sessionFor(settingsAfterSwitch, SEARCH_FIXTURE),
    JSON.stringify({
      workspace: settingsAfterSwitch.workspace,
      recent: settingsAfterSwitch.recentWorkspaces,
      sessions: Object.keys(settingsAfterSwitch.sessions ?? {}),
    })
  );

  await ensureSearchSidebar();
  const resetSearch = await evalJs(`(() => {
    const input = document.querySelector(".scrinium-search-input");
    const summary = document.querySelector(".scrinium-search-summary")?.textContent?.trim() ?? "";
    const toggles = [".scrinium-search-case", ".scrinium-search-word", ".scrinium-search-regex", ".scrinium-search-replace-toggle"]
      .map(sel => document.querySelector(sel)?.getAttribute("aria-pressed"));
    return {
      value: input?.value ?? null,
      summary,
      toggles,
      include: document.querySelector(".scrinium-search-include")?.value ?? null,
      exclude: document.querySelector(".scrinium-search-exclude")?.value ?? null,
      hasReplaceRow: Boolean(document.querySelector(".scrinium-replace-row")),
    };
  })()`);
  check(
    "workspace switch resets search query, filters, replace row, and toggles",
    resetSearch.value === "" &&
      resetSearch.summary ===
        "Search across text files in this workspace." &&
      resetSearch.toggles.every((v) => v === "false") &&
      resetSearch.include === "" &&
      resetSearch.exclude === "" &&
      resetSearch.hasReplaceRow === false,
    JSON.stringify(resetSearch)
  );

  await ensureSettingsSidebar();
  const settingsRecent = await evalJs(
    `[...document.querySelectorAll(".scrinium-settings-recent")].map(b => ({
      title: b.title,
      disabled: b.disabled,
    }))`
  );
  check(
    "Settings shows the recent workspaces list with the current workspace disabled",
    settingsRecent.length >= 2 &&
      settingsRecent[0].title.toLowerCase() === searchKey &&
      settingsRecent[0].disabled === true &&
      settingsRecent.some(
        (b) => b.title.toLowerCase() === governanceKey && b.disabled === false
      ),
    JSON.stringify(settingsRecent)
  );

  await ensureExplorerSidebar();
  await app.clickSelector('button[aria-label="Switch workspace"]');
  await waitFor("recent list honored in dialog again", async () => {
    const titles = await evalJs(
      '[...document.querySelectorAll(".scrinium-recent-workspace")].map(b => b.title)'
    );
    return titles[0]?.toLowerCase() === searchKey;
  });
  await app.clickButtonExact(
    "Cancel",
    'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\')'
  );
  await waitFor("workspace dialog cancelled", async () =>
    evalJs("document.querySelector('[role=dialog]') === null")
  );

  check(
    "no console or runtime errors during workspace feature flow",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );

  console.log(`\nAll ${app.checks.length} workspace feature E2E checks passed.`);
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
  await sleep(150);
  try {
    backup.restore();
  } catch (err) {
    console.error("Failed to restore app config:", err);
  }
  try {
    fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  } catch {}
}
