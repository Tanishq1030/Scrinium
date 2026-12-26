// Native E2E coverage for unsaved-buffer protection: Ctrl+W / tab close,
// Save/Discard/Cancel, workspace switches with dirty tabs, blocked saves,
// and the command-palette Close Tab path.
//
// Run against a debug build started with WebView2 remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:dirty
import fs from "node:fs";
import path from "node:path";
import {
  canonicalPath,
  connectToApp,
  sleep,
} from "./harness.mjs";
import {
  DIRTY_FIXTURE_1,
  DIRTY_FIXTURE_2,
  E2E_ROOT,
  backupAndResetConfig,
  buildDirtyFixtures,
} from "./fixtures.mjs";

const backup = backupAndResetConfig();
let app;

try {
  buildDirtyFixtures();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9222),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });
  await app.reload();
  app.consoleErrors.length = 0;

  const { evalJs, waitFor, check } = app;

  async function ensureExplorerSidebar() {
    const present = await evalJs(
      "Boolean(document.querySelector('input[placeholder=\"Search files\"]'))"
    );
    if (present) return;
    await app.clickSelector('button[title="Explorer"]');
    await waitFor("explorer sidebar", async () =>
      evalJs("Boolean(document.querySelector('input[placeholder=\"Search files\"]'))")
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

  async function openFile(relPath) {
    await ensureExplorerSidebar();
    const selector = 'input[placeholder="Search files"]';
    await app.setInput(selector, relPath);
    await waitFor(`explorer result ${relPath}`, async () =>
      evalJs(`(() => {
        const btn = [...document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === ${JSON.stringify(relPath)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
    );
    await waitFor(`editor loaded ${relPath}`, async () =>
      evalJs(`(() => {
        const uri = window.monaco?.editor?.getEditors?.()[0]?.getModel?.()?.uri?.path ?? "";
        return uri.endsWith(${JSON.stringify("/" + relPath)}) || uri === ${JSON.stringify(relPath)};
      })()`)
    );
    await app.setInput(selector, "");
    await sleep(100);
  }

  async function activeEditorText() {
    return evalJs("window.monaco?.editor?.getEditors?.()[0]?.getModel?.()?.getValue?.() ?? ''");
  }

  async function setEditorText(text) {
    await evalJs(
      `window.monaco.editor.getEditors()[0].getModel().setValue(${JSON.stringify(text)})`
    );
    await sleep(120);
  }

  async function tabNames() {
    return evalJs(
      '[...document.querySelectorAll(".scrinium-tab")].map(t => t.textContent.replace(/\\s+/g, " ").trim())'
    );
  }

  async function waitTabDirty(name) {
    await waitFor(`tab ${name} dirty`, async () => {
      const tabs = await tabNames();
      return tabs.some((t) => t.includes(name) && t.includes("•"));
    });
  }

  async function unsavedState() {
    return evalJs(`(() => {
      const dialog = document.querySelector(".scrinium-unsaved-dialog");
      if (!dialog) return null;
      return {
        label: dialog.getAttribute("aria-label"),
        text: dialog.innerText,
        buttons: [...dialog.querySelectorAll("button")].map(b => b.textContent.trim()),
        list: [...dialog.querySelectorAll(".scrinium-unsaved-list > div")].map(n => n.textContent.trim()),
      };
    })()`);
  }

  async function waitUnsaved() {
    return waitFor("unsaved dialog", async () => (await unsavedState()) || false);
  }

  async function waitUnsavedGone() {
    await waitFor("unsaved dialog gone", async () =>
      evalJs('document.querySelector(".scrinium-unsaved-dialog") === null')
    );
  }

  async function clickUnsaved(text) {
    const ok = await evalJs(`(() => {
      const dialog = document.querySelector(".scrinium-unsaved-dialog");
      if (!dialog) return false;
      const btn = [...dialog.querySelectorAll("button")]
        .find(b => b.textContent.trim() === ${JSON.stringify(text)});
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Unsaved button not found/disabled: ${text}`);
  }

  async function closeTabByName(name) {
    const ok = await evalJs(`(() => {
      const tab = [...document.querySelectorAll(".scrinium-tab")]
        .find(t => t.textContent.includes(${JSON.stringify(name)}));
      if (!tab) return false;
      const btn = tab.querySelector('button[title="Close"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error(`tab close not found: ${name}`);
    await sleep(100);
  }

  async function submitSwitchWorkspace(root) {
    await ensureExplorerSidebar();
    await app.clickSelector('button[aria-label="Switch workspace"]');
    await waitFor("workspace dialog", async () =>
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
  }

  // Switch to isolated fixture workspace 1.
  await submitSwitchWorkspace(DIRTY_FIXTURE_1);
  await waitWorkspace(DIRTY_FIXTURE_1);
  await waitFor("fixture tree", async () => {
    const text = await evalJs(
      '[...document.querySelectorAll(".yggdrasil-node")].map(n => n.textContent).join(" ")'
    );
    return (
      text.includes("a.txt") &&
      text.includes("b.txt") &&
      text.includes("locked.txt")
    );
  });
  check("fixture workspace 1 loaded", true);

  // 1. Dirty tab + Ctrl+W opens the guard; Cancel keeps the tab and edits.
  await openFile("a.txt");
  await setEditorText("alpha edited\n");
  await waitTabDirty("a.txt");
  await app.dispatchShortcut("w");
  let state = await waitUnsaved();
  check(
    "Ctrl+W on a dirty tab opens the unsaved changes guard",
    state.label === "Unsaved Changes" &&
      state.text.includes("a.txt") &&
      state.buttons.includes("Save") &&
      state.buttons.includes("Discard") &&
      state.buttons.includes("Cancel"),
    JSON.stringify(state)
  );
  await clickUnsaved("Cancel");
  await waitUnsavedGone();
  const afterCancelText = await activeEditorText();
  const afterCancelTabs = await tabNames();
  check(
    "Cancel keeps the dirty tab and its buffer",
    afterCancelText === "alpha edited\n" &&
      afterCancelTabs.some((t) => t.includes("a.txt") && t.includes("•")),
    JSON.stringify(afterCancelTabs)
  );

  // 2. Escape dismisses the guard; close X + Discard loses edits and leaves disk untouched.
  await app.dispatchShortcut("w");
  await waitUnsaved();
  await app.dispatchEscape();
  await waitUnsavedGone();
  check(
    "Escape dismisses the unsaved changes guard",
    (await tabNames()).some((t) => t.includes("a.txt"))
  );
  await closeTabByName("a.txt");
  await waitUnsaved();
  await clickUnsaved("Discard");
  await waitUnsavedGone();
  await waitFor(
    "a.txt tab closed",
    async () => !(await tabNames()).some((t) => t.includes("a.txt"))
  );
  check(
    "Discard closes the tab without writing edits to disk",
    fs.readFileSync(path.join(DIRTY_FIXTURE_1, "a.txt"), "utf8") === "alpha\n",
    JSON.stringify(
      fs.readFileSync(path.join(DIRTY_FIXTURE_1, "a.txt"), "utf8")
    )
  );

  // 3. Dirty close + Save writes through governance, closes only after success.
  await openFile("a.txt");
  await setEditorText("alpha saved\n");
  await waitTabDirty("a.txt");
  await app.dispatchShortcut("w");
  await waitUnsaved();
  await clickUnsaved("Save");
  await waitUnsavedGone();
  await waitFor(
    "a.txt closed after save",
    async () => !(await tabNames()).some((t) => t.includes("a.txt"))
  );
  check(
    "Save writes the buffer and then closes the tab",
    fs.readFileSync(path.join(DIRTY_FIXTURE_1, "a.txt"), "utf8") ===
      "alpha saved\n",
    JSON.stringify(
      fs.readFileSync(path.join(DIRTY_FIXTURE_1, "a.txt"), "utf8")
    )
  );

  // 4. Ctrl+W on a clean tab closes immediately without the guard.
  await openFile("a.txt");
  await app.dispatchShortcut("w");
  await waitFor(
    "clean a.txt closed immediately",
    async () => !(await tabNames()).some((t) => t.includes("a.txt"))
  );
  check(
    "Ctrl+W closes a clean tab without prompting",
    (await unsavedState()) === null
  );

  // 5. Switching workspaces with two dirty tabs lists them and Cancel returns to picker.
  await openFile("a.txt");
  await setEditorText("alpha both\n");
  await waitTabDirty("a.txt");
  await openFile("b.txt");
  await setEditorText("beta both\n");
  await waitTabDirty("b.txt");
  await submitSwitchWorkspace(DIRTY_FIXTURE_2);
  state = await waitUnsaved();
  check(
    "switching workspaces with dirty tabs lists every file",
    state.buttons.includes("Save All") &&
      state.buttons.includes("Discard All") &&
      state.list.length === 2 &&
      state.list.some((p) => p.endsWith("a.txt")) &&
      state.list.some((p) => p.endsWith("b.txt")),
    JSON.stringify(state)
  );
  await clickUnsaved("Cancel");
  await waitUnsavedGone();
  const pickerStillOpen = await evalJs(
    'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\') !== null'
  );
  const stillOnFixture1 =
    canonicalPath(DIRTY_FIXTURE_1) === (await workspaceTitle()).toLowerCase();
  const stillTwoDirty = (await tabNames()).filter((t) => t.includes("•"))
    .length === 2;
  check(
    "Cancel returns to the workspace picker with both dirty tabs intact",
    pickerStillOpen && stillOnFixture1 && stillTwoDirty,
    JSON.stringify({ pickerStillOpen, stillOnFixture1, stillTwoDirty })
  );

  // 6. Save All writes both files, then switches and persists the new workspace.
  await app.clickButtonExact(
    "Open Workspace",
    'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\')'
  );
  await waitUnsaved();
  await clickUnsaved("Save All");
  await waitWorkspace(DIRTY_FIXTURE_2);
  await waitFor("workspace picker closed", async () =>
    evalJs("document.querySelector('[role=dialog]') === null")
  );
  await waitFor("ws2 tree", async () => {
    const text = await evalJs(
      '[...document.querySelectorAll(".yggdrasil-node")].map(n => n.textContent).join(" ")'
    );
    return text.includes("c.txt");
  });
  const savedA = fs.readFileSync(path.join(DIRTY_FIXTURE_1, "a.txt"), "utf8");
  const savedB = fs.readFileSync(path.join(DIRTY_FIXTURE_1, "b.txt"), "utf8");
  const persisted1 = JSON.parse(
    fs.readFileSync(path.join(backup.configDir, "settings.json"), "utf8")
  );
  check(
    "Save All persists every dirty buffer before switching workspaces",
    savedA === "alpha both\n" &&
      savedB === "beta both\n" &&
      (await tabNames()).length === 0 &&
      persisted1.workspace?.toLowerCase() === canonicalPath(DIRTY_FIXTURE_2),
    JSON.stringify({
      savedA,
      savedB,
      persisted: persisted1.workspace,
      tabs: await tabNames(),
    })
  );

  // 7. Discard All on workspace switch leaves disk untouched and switches.
  await openFile("c.txt");
  await setEditorText("gamma changed\n");
  await waitTabDirty("c.txt");
  await submitSwitchWorkspace(DIRTY_FIXTURE_1);
  state = await waitUnsaved();
  check(
    "discard prompt in workspace 2 lists c.txt",
    state.list.length === 1 && state.list[0].endsWith("c.txt"),
    JSON.stringify(state)
  );
  await clickUnsaved("Discard All");
  await waitWorkspace(DIRTY_FIXTURE_1);
  await waitFor(
    "tabs cleared after discard switch",
    async () => (await tabNames()).length === 0
  );
  check(
    "Discard All switches workspaces without writing discarded edits",
    fs.readFileSync(path.join(DIRTY_FIXTURE_2, "c.txt"), "utf8") === "gamma\n",
    JSON.stringify(
      fs.readFileSync(path.join(DIRTY_FIXTURE_2, "c.txt"), "utf8")
    )
  );

  // 8. Blocked save keeps the dirty tab open instead of closing it.
  await openFile("locked.txt");
  await setEditorText("hacked\n");
  await waitTabDirty("locked.txt");
  await app.dispatchShortcut("w");
  await waitUnsaved();
  await clickUnsaved("Save");
  await waitUnsavedGone();
  await waitFor("blocked verdict shown", async () =>
    evalJs("document.body.innerText.includes('BLOCKED')")
  );
  const blockedTabs = await tabNames();
  const blockedDisk = fs.readFileSync(
    path.join(DIRTY_FIXTURE_1, "locked.txt"),
    "utf8"
  );
  check(
    "a governance-blocked save leaves the dirty tab open and disk untouched",
    blockedTabs.some((t) => t.includes("locked.txt") && t.includes("•")) &&
      blockedDisk === "locked\n",
    JSON.stringify({ blockedTabs, blockedDisk })
  );

  // 9. Command palette Close Tab routes dirty tabs through the same guard.
  await app.dispatchShortcut("p", { shiftKey: true });
  await waitFor("command palette", async () =>
    evalJs(
      'Boolean(document.querySelector(\'input[placeholder*="command" i], input[aria-label*="command" i]\'))'
    )
  );
  const paletteSet = await evalJs(`(() => {
    const inputs = [...document.querySelectorAll("input")];
    const input = inputs.find(i => /command/i.test(i.placeholder || "") || /command/i.test(i.getAttribute("aria-label") || ""));
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "Close Tab");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  if (!paletteSet) throw new Error("command palette input not found");
  await sleep(150);
  const paletteClicked = await evalJs(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => b.textContent.includes("Close Tab"));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  if (!paletteClicked) throw new Error("Close Tab palette item not found");
  state = await waitUnsaved();
  check(
    "command palette Close Tab prompts for a dirty tab",
    state.text.includes("locked.txt") && state.buttons.includes("Save"),
    JSON.stringify(state)
  );
  await clickUnsaved("Cancel");
  await waitUnsavedGone();

  check(
    "no console or runtime errors during unsaved-buffer flows",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} unsaved-buffer E2E checks passed.`);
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
  await sleep(350);
  try {
    backup.restore();
  } catch (err) {
    console.error("Failed to restore app config:", err);
  }
  try {
    fs.rmSync(E2E_ROOT, { recursive: true, force: true });
  } catch {}
}
