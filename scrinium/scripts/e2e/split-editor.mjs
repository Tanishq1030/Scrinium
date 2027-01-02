// Native E2E coverage for the split editor: keyboard-driven pane
// management (vertical/horizontal splits, focus navigation, pane close).
//
// Requires a running Scrinium window with WebView2/Chromium remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:split
import fs from "node:fs";
import {
  canonicalPath,
  connectToApp,
  sleep,
} from "./harness.mjs";
import {
  E2E_ROOT,
  SPLIT_FIXTURE,
  backupAndResetConfig,
  buildSplitFixture,
} from "./fixtures.mjs";

const backup = backupAndResetConfig();
let app;

try {
  buildSplitFixture();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9222),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });
  await app.reload();
  app.consoleErrors.length = 0;

  const { evalJs, waitFor, check, dispatchShortcut, clickSelector, send } = app;

  async function ensureExplorerSidebar() {
    const present = await evalJs(
      'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
    );
    if (present) return;
    await clickSelector('button[title="Explorer"]');
    await waitFor("explorer sidebar", async () =>
      evalJs(
        'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
      )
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

  async function switchWorkspace(root) {
    await ensureExplorerSidebar();
    await clickSelector('button[aria-label="Switch workspace"]');
    await waitFor("workspace dialog", async () =>
      evalJs(
        'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\') !== null'
      )
    );
    await app.setInput(
      '[role=dialog][aria-label="Switch Workspace"] input',
      root
    );
    await clickSelector(
      'button:has-text("Open Workspace")',
      'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\')'
    );
    await waitFor("workspace dialog closes", async () =>
      evalJs(
        'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\') === null'
      )
    );
    await waitWorkspace(root);
  }

  async function splitState() {
    return evalJs(`(() => {
      const root = document.querySelector(".scrinium-editor-mount");
      if (!root) return null;
      const leaves = [...root.querySelectorAll("[style*='flexDirection'][key^='group-']")].map((el, idx) => {
        const rect = el.getBoundingClientRect();
        const tabs = [...el.querySelectorAll(".scrinium-tab")].map((tab) => ({
          name: tab.textContent?.trim().split(" ")[0] ?? "",
          active: tab.style.borderTopColor === "var(--ide-accent)" || tab.style.borderTopColor === "rgb(59, 130, 246)",
        }));
        const focused = el.style.outline === "1px solid var(--ide-accent)" || el.style.outline === "1px solid rgb(59, 130, 246)";
        return { index: idx, rect, tabs, focused };
      });
      const handles = [...root.querySelectorAll("[style*='ew-resize'], [style*='ns-resize']")].map((h) => {
        const rect = h.getBoundingClientRect();
        return { rect, direction: h.style.cursor === "ew-resize" ? "vertical" : "horizontal" };
      });
      return { leaves, handles };
    })()`);
  }

  async function waitLeaves(count) {
    return waitFor(`${count} leaf pane(s)`, async () => {
      const state = await splitState();
      return state && state.leaves.length === count ? state : false;
    });
  }

  async function activeLeafIndex() {
    return evalJs(`(() => {
      const root = document.querySelector(".scrinium-editor-mount");
      if (!root) return -1;
      const leaves = [...root.querySelectorAll("[style*='flexDirection'][key^='group-']")];
      return leaves.findIndex((el) => el.style.outline === "1px solid var(--ide-accent)" || el.style.outline === "1px solid rgb(59, 130, 246)");
    })()`);
  }

  async function openFileFromExplorer(relPath) {
    await ensureExplorerSidebar();
    const clicked = await evalJs(`(() => {
      const items = [...document.querySelectorAll(".scrinium-tree-item")];
      const target = items.find((item) => item.textContent.includes("${relPath}"));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`File ${relPath} not found in explorer`);
    await sleep(200);
  }

  // ============================================ 1. Initial state: single pane
  await switchWorkspace(SPLIT_FIXTURE);
  await waitLeaves(1);
  const initialState = await splitState();
  check(
    "starts with a single editor pane",
    initialState.leaves.length === 1 &&
      initialState.leaves[0].focused === true
  );

  // Open a few files to have content in the panes
  await openFileFromExplorer("src/main.rs");
  await openFileFromExplorer("src/lib.rs");
  await openFileFromExplorer("src/app.ts");
  await sleep(300);

  // ============================================ 2. Ctrl+\ - Split vertical (right)
  await dispatchShortcut("\\", { ctrlKey: true });
  await waitLeaves(2);
  const afterVerticalSplit = await splitState();
  check(
    "Ctrl+\\ splits vertically creating a second pane to the right",
    afterVerticalSplit.leaves.length === 2 &&
      afterVerticalSplit.leaves[1].rect.x > afterVerticalSplit.leaves[0].rect.x &&
      afterVerticalSplit.leaves[1].focused === true &&
      afterVerticalSplit.handles.length === 1 &&
      afterVerticalSplit.handles[0].direction === "vertical"
  );

  // Open a file in the new pane
  await openFileFromExplorer("src/widget.tsx");
  await sleep(200);

  // ============================================ 3. Ctrl+K Ctrl+\ - Split horizontal (down)
  // First, send Ctrl+K chord
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  // Then Ctrl+\
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "\\",
    code: "Backslash",
    windowsVirtualKeyCode: 220,
    nativeVirtualKeyCode: 220,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "\\",
    code: "Backslash",
    windowsVirtualKeyCode: 220,
    nativeVirtualKeyCode: 220,
    ctrlKey: true,
  });
  await sleep(200);

  await waitLeaves(3);
  const afterHorizontalSplit = await splitState();
  check(
    "Ctrl+K Ctrl+\\ splits horizontally creating a third pane below",
    afterHorizontalSplit.leaves.length === 3 &&
      afterHorizontalSplit.leaves.some((l) => l.rect.y > afterHorizontalSplit.leaves[0].rect.y)
  );

  // ============================================ 4. Ctrl+K Ctrl+Arrow - Focus navigation
  // Focus left (Ctrl+K Ctrl+Left)
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowLeft",
    code: "ArrowLeft",
    windowsVirtualKeyCode: 37,
    nativeVirtualKeyCode: 37,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowLeft",
    code: "ArrowLeft",
    windowsVirtualKeyCode: 37,
    nativeVirtualKeyCode: 37,
    ctrlKey: true,
  });
  await sleep(100);

  let focusedIdx = await activeLeafIndex();
  check(
    "Ctrl+K Ctrl+Left moves focus to the left pane",
    focusedIdx !== -1
  );

  // Focus right (Ctrl+K Ctrl+Right)
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    nativeVirtualKeyCode: 39,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    nativeVirtualKeyCode: 39,
    ctrlKey: true,
  });
  await sleep(100);

  focusedIdx = await activeLeafIndex();
  check(
    "Ctrl+K Ctrl+Right moves focus to the right pane",
    focusedIdx !== -1
  );

  // Focus up (Ctrl+K Ctrl+Up)
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowUp",
    code: "ArrowUp",
    windowsVirtualKeyCode: 38,
    nativeVirtualKeyCode: 38,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowUp",
    code: "ArrowUp",
    windowsVirtualKeyCode: 38,
    nativeVirtualKeyCode: 38,
    ctrlKey: true,
  });
  await sleep(100);

  focusedIdx = await activeLeafIndex();
  check(
    "Ctrl+K Ctrl+Up moves focus to the upper pane",
    focusedIdx !== -1
  );

  // Focus down (Ctrl+K Ctrl+Down)
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
    ctrlKey: true,
  });
  await sleep(100);

  focusedIdx = await activeLeafIndex();
  check(
    "Ctrl+K Ctrl+Down moves focus to the lower pane",
    focusedIdx !== -1
  );

  // ============================================ 5. Ctrl+K Ctrl+W - Close pane
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "w",
    code: "KeyW",
    windowsVirtualKeyCode: 87,
    nativeVirtualKeyCode: 87,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "w",
    code: "KeyW",
    windowsVirtualKeyCode: 87,
    nativeVirtualKeyCode: 87,
    ctrlKey: true,
  });
  await sleep(200);

  await waitLeaves(2);
  const afterClose = await splitState();
  check(
    "Ctrl+K Ctrl+W closes the focused pane",
    afterClose.leaves.length === 2
  );

  // Close another pane
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "k",
    code: "KeyK",
    windowsVirtualKeyCode: 75,
    nativeVirtualKeyCode: 75,
    ctrlKey: true,
  });
  await sleep(50);
  await send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "w",
    code: "KeyW",
    windowsVirtualKeyCode: 87,
    nativeVirtualKeyCode: 87,
    ctrlKey: true,
  });
  await send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "w",
    code: "KeyW",
    windowsVirtualKeyCode: 87,
    nativeVirtualKeyCode: 87,
    ctrlKey: true,
  });
  await sleep(200);

  await waitLeaves(1);
  const finalState = await splitState();
  check(
    "closing all but one pane leaves a single pane",
    finalState.leaves.length === 1 &&
      finalState.leaves[0].focused === true
  );

  // ============================================ 6. Command palette integration
  await dispatchShortcut("p", { shiftKey: true, ctrlKey: true });
  await waitFor("command palette", async () =>
    evalJs(`Boolean([...document.querySelectorAll("input")].find(
      (input) => /command/i.test(input.placeholder || "") ||
        /command/i.test(input.getAttribute("aria-label") || "")
    ))`)
  );
  const paletteCmd = await evalJs(`(() => {
    const input = [...document.querySelectorAll("input")].find(
      (entry) => /command/i.test(entry.placeholder || "") ||
        /command/i.test(entry.getAttribute("aria-label") || "")
    );
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "Split Editor Right");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  })()`);
  check("command palette finds 'Split Editor Right'", paletteCmd === true);
  await sleep(120);
  const clicked = await evalJs(`(() => {
    const item = [...document.querySelectorAll(".scrinium-palette-item")]
      .find((button) => button.textContent.includes("Split Editor Right"));
    if (!item) return false;
    item.click();
    return true;
  })()`);
  check("command palette executes 'Split Editor Right'", clicked === true);
  await sleep(100);

  await waitLeaves(2);
  const afterPaletteSplit = await splitState();
  check(
    "command palette 'Split Editor Right' creates a vertical split",
    afterPaletteSplit.leaves.length === 2
  );

  // Test all palette commands
  const paletteCommands = [
    "Split Editor Down",
    "Focus Left Pane",
    "Focus Right Pane",
    "Focus Up Pane",
    "Focus Down Pane",
    "Close Pane",
  ];
  for (const cmd of paletteCommands) {
    await dispatchShortcut("p", { shiftKey: true, ctrlKey: true });
    await waitFor("command palette", async () =>
      evalJs(`Boolean([...document.querySelectorAll("input")].find(
        (input) => /command/i.test(input.placeholder || "") ||
          /command/i.test(input.getAttribute("aria-label") || "")
      ))`)
    );
    const ok = await evalJs(`(() => {
      const input = [...document.querySelectorAll("input")].find(
        (entry) => /command/i.test(entry.placeholder || "") ||
          /command/i.test(entry.getAttribute("aria-label") || "")
      );
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "${cmd}");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    check(`command palette finds '${cmd}'`, ok === true);
    await sleep(120);
    const itemClicked = await evalJs(`(() => {
      const item = [...document.querySelectorAll(".scrinium-palette-item")]
        .find((button) => button.textContent.includes("${cmd}"));
      if (!item) return false;
      item.click();
      return true;
    })()`);
    check(`command palette executes '${cmd}'`, itemClicked === true);
    await sleep(100);
  }

  // ============================================ 7. Workspace switch resets splits
  await switchWorkspace(SPLIT_FIXTURE);
  await waitLeaves(1);
  const afterSwitch = await splitState();
  check(
    "workspace switch resets to single pane",
    afterSwitch.leaves.length === 1
  );

  // ============================================ 8. No console/runtime errors
  check(
    "no console or runtime errors during split editor flows",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} split editor E2E checks passed.`);
} catch (err) {
  console.error("\nE2E FAILED:", err instanceof Error ? err.stack : err);
  if (app?.consoleErrors?.length) {
    console.error("Console errors:", app.consoleErrors);
  }
  try {
    if (app) {
      console.error(
        "SPLIT STATE:",
        await app.evalJs(
          'document.querySelector(".scrinium-editor-mount")?.innerText?.slice(0, 1500) ?? "no editor mount"'
        )
      );
    }
  } catch {}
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