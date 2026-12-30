// Native E2E coverage for the on-demand terminal surface: overlay drawer
// (no permanent editor split), multiple tabs, shell picker, real PTY command
// execution, workspace cwd, keyboard/status/command-palette toggles, and
// closing terminal sessions when the drawer or workspace closes.
//
// Requires a running Scrinium window with WebView2/Chromium remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:terminal
import fs from "node:fs";
import {
  canonicalPath,
  connectToApp,
  sleep,
} from "./harness.mjs";
import {
  E2E_ROOT,
  TERMINAL_ALT_FIXTURE,
  TERMINAL_FIXTURE,
  backupAndResetConfig,
  buildTerminalFixture,
} from "./fixtures.mjs";

const backup = backupAndResetConfig();
let app;

try {
  buildTerminalFixture();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9222),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });
  await app.reload();
  app.consoleErrors.length = 0;

  const { evalJs, waitFor, check } = app;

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
    await waitFor("workspace dialog closes", async () =>
      evalJs(
        'document.querySelector(\'[role=dialog][aria-label="Switch Workspace"]\') === null'
      )
    );
    await waitWorkspace(root);
  }

  async function editorRect() {
    return evalJs(`(() => {
      const el = document.querySelector(".scrinium-editor-mount");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`);
  }

  async function terminalState() {
    return evalJs(`(() => {
      const drawer = document.querySelector(".scrinium-terminal-drawer");
      if (!drawer) return null;
      const tabs = [...drawer.querySelectorAll(".scrinium-terminal-tab")].map((tab) => ({
        title: tab.querySelector(".scrinium-terminal-tab-label")?.textContent?.trim() ?? "",
        shell: tab.getAttribute("data-shell") ?? "",
        active: tab.getAttribute("data-active") === "true",
      }));
      const panes = [...drawer.querySelectorAll(".scrinium-terminal-pane")].map((pane) => ({
        shell: pane.getAttribute("data-shell") ?? "",
        active: pane.getAttribute("data-active") === "true",
        display: getComputedStyle(pane).display,
        text: [...pane.querySelectorAll(".xterm-rows > div")]
          .map((row) => row.textContent ?? "")
          .join("\\n"),
      }));
      const toggle = document.querySelector(".scrinium-terminal-toggle");
      const rect = drawer.getBoundingClientRect();
      return {
        tabs,
        panes,
        position: getComputedStyle(drawer).position,
        rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        togglePressed: toggle?.getAttribute("aria-pressed") ?? null,
      };
    })()`);
  }

  async function waitDrawer() {
    return waitFor("terminal drawer", async () => (await terminalState()) || false);
  }

  async function waitDrawerGone() {
    await waitFor("terminal drawer closed", async () =>
      evalJs('document.querySelector(".scrinium-terminal-drawer") === null')
    );
  }

  async function waitTabs(count) {
    return waitFor(`${count} terminal tab(s)`, async () => {
      const state = await terminalState();
      return state && state.tabs.length === count ? state : false;
    });
  }

  async function activePaneText() {
    return evalJs(`(() => {
      const pane = document.querySelector('.scrinium-terminal-pane[data-active="true"]');
      if (!pane) return "";
      return [...pane.querySelectorAll(".xterm-rows > div")]
        .map((row) => row.textContent ?? "")
        .join("\\n");
    })()`);
  }

  async function waitPaneText(predicate, label, timeout = 30000) {
    return waitFor(
      label,
      async () => {
        const text = await activePaneText();
        return predicate(text) ? text : false;
      },
      timeout
    );
  }

  async function waitPrompt() {
    return waitPaneText(
      (text) => text.trim().length > 0,
      "terminal shell prompt"
    );
  }

  function occurrences(text, needle) {
    return text.split(needle).length - 1;
  }

  async function sendTerminalInput(text) {
    const focused = await evalJs(`(() => {
      const pane = document.querySelector('.scrinium-terminal-pane[data-active="true"]');
      const textarea = pane?.querySelector("textarea");
      if (!textarea) return false;
      textarea.focus();
      return document.activeElement === textarea;
    })()`);
    if (!focused) throw new Error("Terminal textarea is not focusable");
    await app.send("Input.insertText", { text });
    await sleep(80);
    await app.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await app.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await sleep(120);
  }

  async function runEcho(marker) {
    await sendTerminalInput(`echo ${marker}`);
    return waitPaneText(
      (text) => occurrences(text, marker) >= 2,
      `terminal output ${marker}`
    );
  }

  async function selectShell(shellId) {
    const ok = await evalJs(`(() => {
      const picker = document.querySelector(".scrinium-terminal-shell-picker");
      if (!picker) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(picker, ${JSON.stringify(shellId)});
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error("Terminal shell picker not found");
    await sleep(80);
  }

  async function openViaCommandPalette() {
    await app.dispatchShortcut("p", { shiftKey: true });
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
      setter.call(input, "Toggle Terminal");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error("Command palette input not found");
    await sleep(120);
    const clicked = await evalJs(`(() => {
      const item = [...document.querySelectorAll(".scrinium-palette-item")]
        .find((button) => button.textContent.includes("Toggle Terminal"));
      if (!item) return false;
      item.click();
      return true;
    })()`);
    if (!clicked) throw new Error("Toggle Terminal palette item not found");
    await sleep(100);
  }

  // ============================================ 1. open via command palette
  await switchWorkspace(TERMINAL_FIXTURE);
  await waitFor("terminal drawer initially closed", async () =>
    evalJs(
      '!document.querySelector(".scrinium-terminal-drawer") && document.querySelector(".scrinium-terminal-toggle")?.getAttribute("aria-pressed") === "false"'
    )
  );
  const editorBefore = await editorRect();
  check(
    "terminal starts closed behind a status-bar toggle and leaves the editor untouched",
    Boolean(editorBefore) && editorBefore.height > 0
  );

  await openViaCommandPalette();
  const opened = await waitDrawer();
  await waitTabs(1);
  await waitPrompt();
  const editorWhileOpen = await editorRect();
  check(
    "command palette opens an overlay terminal without reflowing the editor",
    opened.position === "fixed" &&
      opened.togglePressed === "true" &&
      Boolean(editorWhileOpen) &&
      Math.abs(editorWhileOpen.height - editorBefore.height) < 0.5 &&
      Math.abs(editorWhileOpen.y - editorBefore.y) < 0.5,
    JSON.stringify({ editorBefore, editorWhileOpen, opened: opened.rect })
  );

  check(
    "the drawer starts with one active shell tab from the host shell catalog",
    (await terminalState()).tabs.length === 1 &&
      (await terminalState()).tabs[0].active &&
      (await terminalState()).tabs[0].title.length > 0 &&
      (await terminalState()).panes[0].active &&
      (await terminalState()).panes[0].display !== "none"
  );

  // ==================================== 2. real PTY command + workspace cwd
  const firstText = await runEcho("SCRINIUM_TERM_ONE");
  check(
    "typing in the terminal runs a real command through the PTY backend",
    firstText.includes("SCRINIUM_TERM_ONE"),
    firstText.slice(-300)
  );

  const firstState = await terminalState();
  const firstShell = firstState.tabs[0].shell;
  if (firstShell === "powershell.exe") {
    await sendTerminalInput('Write-Output ("CWD_" + (Get-Location).Path)');
  } else if (firstShell === "cmd.exe") {
    await sendTerminalInput("echo CWD_%CD%");
  } else {
    await sendTerminalInput('echo "CWD_$(pwd)"');
  }
  await waitPaneText(
    (text) =>
      text
        .split(/\r?\n/)
        .some(
          (line) =>
            line.includes("CWD_") && line.includes("terminal-workspace")
        ),
    "terminal cwd equals workspace"
  );
  check(
    "new terminal sessions start in the active workspace root",
    true
  );

  // ========================================= 3. tabs + shell picker + close
  const shellOptions = await evalJs(
    '[...document.querySelectorAll(".scrinium-terminal-shell-picker option")].map(o => o.value)'
  );
  check(
    "shell picker exposes the host shell catalog",
    shellOptions.includes(firstShell) &&
      (process.platform !== "win32" ||
        (shellOptions.includes("powershell.exe") &&
          shellOptions.includes("cmd.exe"))),
    JSON.stringify(shellOptions)
  );

  const secondShell =
    firstShell === "cmd.exe"
      ? shellOptions.find((id) => id !== "cmd.exe")
      : shellOptions.includes("cmd.exe")
        ? "cmd.exe"
        : shellOptions.find((id) => id !== firstShell);
  if (!secondShell) throw new Error("No second shell available");
  await selectShell(secondShell);
  await app.clickSelector(".scrinium-terminal-new");
  const twoTabs = await waitTabs(2);
  await waitPrompt();
  check(
    "the + button opens a second shell tab with the picked shell",
    twoTabs.tabs.length === 2 &&
      twoTabs.tabs[1].shell === secondShell &&
      twoTabs.tabs[1].active &&
      !twoTabs.tabs[0].active &&
      twoTabs.panes.length === 2 &&
      twoTabs.panes[0].display === "none" &&
      twoTabs.panes[1].display !== "none",
    JSON.stringify(twoTabs.tabs)
  );

  const secondText = await runEcho("SCRINIUM_TERM_TWO");
  const afterSecond = await terminalState();
  check(
    "each terminal tab keeps its own live session and output",
    occurrences(secondText, "SCRINIUM_TERM_TWO") >= 2 &&
      !secondText.includes("SCRINIUM_TERM_ONE") &&
      afterSecond.panes[0].text.includes("SCRINIUM_TERM_ONE") &&
      afterSecond.panes[1].text.includes("SCRINIUM_TERM_TWO"),
    JSON.stringify({
      second: secondText.slice(-200),
      firstHidden: afterSecond.panes[0].text.slice(-120),
    })
  );

  await evalJs(`(() => {
    const labels = [...document.querySelectorAll(".scrinium-terminal-tab-label")];
    labels[0].click();
    return true;
  })()`);
  await waitFor("first terminal tab active again", async () => {
    const state = await terminalState();
    return (
      state?.tabs[0]?.active === true &&
      state?.panes[0]?.display !== "none" &&
      state?.panes[1]?.display === "none"
    );
  });
  await waitPaneText(
    (text) => text.includes("SCRINIUM_TERM_ONE"),
    "first terminal tab preserves output after switching"
  );
  check("switching terminal tabs restores the original live session", true);

  // Close the second tab; the first remains active and alive.
  await evalJs(`(() => {
    const tabs = [...document.querySelectorAll(".scrinium-terminal-tab")];
    tabs[1].querySelector(".scrinium-terminal-tab-close").click();
    return true;
  })()`);
  const oneTab = await waitTabs(1);
  check(
    "closing a terminal tab mounts out only that session and keeps the survivor",
    oneTab.tabs.length === 1 &&
      oneTab.tabs[0].active &&
      oneTab.panes.length === 1 &&
      oneTab.panes[0].text.includes("SCRINIUM_TERM_ONE")
  );

  // ========================================== 4. close/reopen via all toggles
  await app.clickSelector(".scrinium-terminal-close");
  await waitDrawerGone();
  const editorAfterClose = await editorRect();
  check(
    "closing the terminal removes the overlay and restores the status toggle",
    Boolean(editorAfterClose) &&
      Math.abs(editorAfterClose.height - editorBefore.height) < 0.5 &&
      (await evalJs(
        'document.querySelector(".scrinium-terminal-toggle")?.getAttribute("aria-pressed")'
      )) === "false"
  );

  await app.dispatchShortcut("`");
  await waitDrawer();
  await waitTabs(1);
  await waitPrompt();
  check(
    "Ctrl+` opens the terminal drawer with a fresh default shell tab",
    (await terminalState()).togglePressed === "true" &&
      (await terminalState()).tabs[0].shell === firstShell &&
      (await terminalState()).tabs[0].active
  );

  await app.clickSelector(".scrinium-terminal-toggle");
  await waitDrawerGone();
  check(
    "status-bar toggle closes the terminal drawer",
    (await evalJs(
      'document.querySelector(".scrinium-terminal-toggle")?.getAttribute("aria-pressed")'
    )) === "false"
  );

  // ================================== 5. workspace switch tears down terminal
  await app.clickSelector(".scrinium-terminal-toggle");
  await waitDrawer();
  await waitTabs(1);
  await waitPrompt();
  await switchWorkspace(TERMINAL_ALT_FIXTURE);
  await waitDrawerGone();
  check(
    "switching workspaces closes the terminal surface and clears its sessions",
    (await evalJs(
      'document.querySelector(".scrinium-terminal-toggle")?.getAttribute("aria-pressed")'
    )) === "false" &&
      (await evalJs(
        'document.querySelector(".scrinium-terminal-drawer") === null'
      )) === true
  );

  // Reopen in the new workspace and verify the shell starts in the new root.
  await app.clickSelector(".scrinium-terminal-toggle");
  await waitDrawer();
  await waitTabs(1);
  await waitPrompt();
  const altShell = (await terminalState()).tabs[0].shell;
  if (altShell === "powershell.exe") {
    await sendTerminalInput('Write-Output ("CWD_" + (Get-Location).Path)');
  } else if (altShell === "cmd.exe") {
    await sendTerminalInput("echo CWD_%CD%");
  } else {
    await sendTerminalInput('echo "CWD_$(pwd)"');
  }
  await waitPaneText(
    (text) =>
      text
        .split(/\r?\n/)
        .some(
          (line) => line.includes("CWD_") && line.includes("terminal-alt")
        ),
    "reopened terminal cwd equals new workspace"
  );
  check(
    "reopening after a workspace switch spawns the shell in the new workspace",
    true
  );

  await app.clickSelector(".scrinium-terminal-close");
  await waitDrawerGone();

  check(
    "no console or runtime errors during terminal surface flows",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} terminal surface E2E checks passed.`);
} catch (err) {
  console.error("\nE2E FAILED:", err instanceof Error ? err.stack : err);
  if (app?.consoleErrors?.length) {
    console.error("Console errors:", app.consoleErrors);
  }
  try {
    if (app) {
      console.error(
        "TERMINAL STATE:",
        await app.evalJs(
          'document.querySelector(".scrinium-terminal-drawer")?.innerText?.slice(0, 1500) ?? "no drawer"'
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
