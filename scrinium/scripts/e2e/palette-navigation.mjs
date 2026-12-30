// Native E2E coverage for keyboard-first navigation in Quick Open and the
// Command Palette: fuzzy subsequence matching (names, paths, commands),
// ranked results, open-tab boost, arrow key wrap-around, Enter activation,
// Escape dismissal, empty states, and mutually exclusive overlays.
//
// Run against a debug build started with WebView2 remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:palette
import fs from "node:fs";
import { canonicalPath, connectToApp, sleep } from "./harness.mjs";
import {
  E2E_ROOT,
  PALETTE_FIXTURE,
  backupAndResetConfig,
  buildPaletteFixture,
} from "./fixtures.mjs";

const backup = backupAndResetConfig();
let app;

try {
  buildPaletteFixture();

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

  async function switchWorkspace(root) {
    const expected = canonicalPath(root);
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
    await waitFor(`workspace ${root}`, async () => {
      const title = await evalJs(
        'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
      );
      return title.toLowerCase() === expected;
    });
  }

  async function readPalette(label) {
    const selector = `[role="dialog"][aria-label="${label}"]`;
    return evalJs(`(() => {
      const dialog = document.querySelector(${JSON.stringify(selector)});
      if (!dialog) return null;
      const input = dialog.querySelector("input");
      const items = [...dialog.querySelectorAll(".scrinium-palette-item")];
      return {
        inputValue: input?.value ?? "",
        inputFocused: document.activeElement === input,
        activeDescendant: input?.getAttribute("aria-activedescendant") ?? "",
        items: items.map((item) => ({
          label: item.getAttribute("data-label") ?? "",
          path: item.getAttribute("data-path") ?? "",
          active: item.getAttribute("data-active") === "true",
          ariaSelected: item.getAttribute("aria-selected") === "true",
          highlightCount: item.querySelectorAll(".scrinium-palette-match").length,
        })),
        emptyText:
          dialog.querySelector(".scrinium-palette-empty")?.textContent?.trim() ?? "",
        footer:
          dialog.querySelector(".scrinium-palette-footer")?.textContent?.trim() ?? "",
      };
    })()`);
  }

  const keyCodes = {
    ArrowDown: "ArrowDown",
    ArrowUp: "ArrowUp",
    Enter: "Enter",
    Escape: "Escape",
  };

  async function pressKey(key) {
    await evalJs(`(() => {
      const el = document.activeElement ?? document.body;
      el.dispatchEvent(new KeyboardEvent("keydown", {
        key: ${JSON.stringify(key)},
        code: ${JSON.stringify(keyCodes[key] ?? key)},
        bubbles: true,
        cancelable: true,
      }));
    })()`);
    await sleep(110);
  }

  async function waitPalette(label) {
    return waitFor(`${label} dialog`, async () => {
      const state = await readPalette(label);
      return state || false;
    });
  }

  async function waitPaletteGone(label) {
    await waitFor(`${label} closes`, async () =>
      (await readPalette(label)) === null
    );
  }

  async function waitPaletteItems(label, count) {
    return waitFor(`${label} with ${count} item(s)`, async () => {
      const state = await readPalette(label);
      return state && state.items.length === count ? state : false;
    }, 8000);
  }

  async function activeIndex(state) {
    return state.items.findIndex((item) => item.active);
  }

  async function waitTabAndContent(fileName, marker) {
    await waitFor(`${fileName} tab open`, async () =>
      evalJs(
        `[...document.querySelectorAll(".scrinium-tab")].some((tab) => tab.textContent.includes(${JSON.stringify(
          fileName
        )}))`
      )
    );
    await waitFor(
      `${fileName} rendered in Monaco`,
      async () =>
        evalJs(
          `document.querySelector(".view-lines")?.innerText.includes(${JSON.stringify(
            marker
          )}) ?? false`
        ),
      20000
    );
  }

  // ========================================= 1. quick open keyboard flow
  await switchWorkspace(PALETTE_FIXTURE);
  await waitFor("palette fixture tree loads", async () =>
    evalJs(
      '(() => { const text = [...document.querySelectorAll(".yggdrasil-node")].map((node) => node.textContent).join(" "); return text.includes("notes.txt") && text.includes("src"); })()'
    )
  );
  check(
    "palette overlays start closed",
    (await evalJs(
      'document.querySelector(\'[role="dialog"][aria-label="Quick Open"], [role="dialog"][aria-label="Command Palette"]\') === null'
    )) === true
  );

  await app.dispatchShortcut("p");
  const initialQuick = await waitPalette("Quick Open");
  check(
    "Ctrl+P opens a focused Quick Open dialog listing workspace files",
    initialQuick.inputFocused &&
      initialQuick.items.length >= 7 &&
      (await activeIndex(initialQuick)) === 0 &&
      initialQuick.activeDescendant === "scrinium-file-0" &&
      initialQuick.footer.includes("Up/Down navigate"),
    JSON.stringify({
      count: initialQuick.items.length,
      focused: initialQuick.inputFocused,
      activeDescendant: initialQuick.activeDescendant,
      footer: initialQuick.footer,
    })
  );

  await pressKey("ArrowDown");
  const downOne = await readPalette("Quick Open");
  check(
    "ArrowDown moves the active quick-open row",
    (await activeIndex(downOne)) === 1 &&
      downOne.items[1].ariaSelected === true &&
      downOne.activeDescendant === "scrinium-file-1"
  );
  await pressKey("ArrowUp");
  await pressKey("ArrowUp");
  const wrappedUp = await readPalette("Quick Open");
  check(
    "ArrowUp wraps from the first result to the last",
    (await activeIndex(wrappedUp)) === wrappedUp.items.length - 1
  );
  await pressKey("ArrowDown");
  const wrappedDown = await readPalette("Quick Open");
  check(
    "ArrowDown wraps from the last result back to the first",
    (await activeIndex(wrappedDown)) === 0
  );

  await app.setInput('[role="dialog"][aria-label="Quick Open"] input', "apl");
  const fuzzy = await waitFor("fuzzy quick-open results", async () => {
    const state = await readPalette("Quick Open");
    return state?.items[0]?.path === "src/apple.ts" ? state : false;
  });
  check(
    "Quick Open fuzzy matches non-contiguous characters and ranks the file name first",
    fuzzy.items[0].path === "src/apple.ts" &&
      fuzzy.items[0].label === "apple.ts" &&
      fuzzy.items[0].active &&
      fuzzy.items[0].highlightCount >= 1 &&
      fuzzy.items.some((item) => item.path === "anchor.policy.toml") &&
      !fuzzy.items.some((item) => item.path === "src/banana.ts"),
    JSON.stringify(fuzzy.items)
  );

  await pressKey("Enter");
  await waitPaletteGone("Quick Open");
  await waitTabAndContent("apple.ts", "PALETTE_APPLE");
  check("Enter opens the highlighted Quick Open file in Monaco", true);

  // Open a second file via a fuzzy path-only query.
  await app.dispatchShortcut("p");
  await waitPalette("Quick Open");
  await app.setInput(
    '[role="dialog"][aria-label="Quick Open"] input',
    "compbut"
  );
  const pathMatch = await waitFor("fuzzy path quick-open result", async () => {
    const state = await readPalette("Quick Open");
    return state?.items[0]?.path === "src/components/Button.tsx" ? state : false;
  });
  check(
    "Quick Open matches across directory and file path segments",
    pathMatch.items.length === 1 &&
      pathMatch.items[0].path === "src/components/Button.tsx" &&
      pathMatch.items[0].highlightCount >= 1,
    JSON.stringify(pathMatch.items)
  );
  await pressKey("Enter");
  await waitPaletteGone("Quick Open");
  await waitTabAndContent("Button.tsx", "PALETTE_BUTTON");

  // Open tabs receive a ranking boost for an empty query.
  await app.dispatchShortcut("p");
  const ranked = await waitPalette("Quick Open");
  check(
    "open tabs are ranked first when the Quick Open query is empty",
    ranked.items[0].path === "src/apple.ts" &&
      ranked.items[1].path === "src/components/Button.tsx",
    JSON.stringify(ranked.items.slice(0, 3))
  );

  // Empty state and Escape handling.
  await app.setInput(
    '[role="dialog"][aria-label="Quick Open"] input',
    "zzzznomatch"
  );
  const emptyQuick = await waitFor("quick-open empty state", async () => {
    const state = await readPalette("Quick Open");
    return state?.emptyText ? state : false;
  });
  const tabsBeforeEmptyEnter = await evalJs(
    'document.querySelectorAll(".scrinium-tab").length'
  );
  await pressKey("Enter");
  const stillOpen = await readPalette("Quick Open");
  const tabsAfterEmptyEnter = await evalJs(
    'document.querySelectorAll(".scrinium-tab").length'
  );
  check(
    "Quick Open shows an empty state and ignores Enter when nothing matches",
    emptyQuick.items.length === 0 &&
      emptyQuick.emptyText === "No matching files." &&
      stillOpen !== null &&
      tabsBeforeEmptyEnter === tabsAfterEmptyEnter,
    JSON.stringify({ emptyText: emptyQuick.emptyText, stillOpen: Boolean(stillOpen) })
  );
  await pressKey("Escape");
  await waitPaletteGone("Quick Open");
  check("Escape dismisses Quick Open", true);

  // ========================================== 2. command palette keyboard
  await app.dispatchShortcut("p", { shiftKey: true });
  const initialCommands = await waitPalette("Command Palette");
  check(
    "Ctrl+Shift+P opens a focused Command Palette with the default command order",
    initialCommands.inputFocused &&
      initialCommands.items.length >= 15 &&
      initialCommands.items[0].label === "Save File" &&
      (await activeIndex(initialCommands)) === 0 &&
      initialCommands.footer.includes("Up/Down navigate"),
    JSON.stringify({
      count: initialCommands.items.length,
      first: initialCommands.items[0],
      focused: initialCommands.inputFocused,
    })
  );

  await pressKey("ArrowUp");
  const commandsUp = await readPalette("Command Palette");
  await pressKey("ArrowDown");
  const commandsDown = await readPalette("Command Palette");
  check(
    "Command Palette arrow navigation wraps at both ends",
    (await activeIndex(commandsUp)) === commandsUp.items.length - 1 &&
      (await activeIndex(commandsDown)) === 0
  );

  await app.setInput(
    '[role="dialog"][aria-label="Command Palette"] input',
    "togterm"
  );
  const commandFuzzy = await waitFor("fuzzy command match", async () => {
    const state = await readPalette("Command Palette");
    return state?.items[0]?.label === "Toggle Terminal" ? state : false;
  });
  check(
    "Command Palette fuzzy-matches commands and highlights matched letters",
    commandFuzzy.items.length === 1 &&
      commandFuzzy.items[0].label === "Toggle Terminal" &&
      commandFuzzy.items[0].highlightCount >= 1 &&
      commandFuzzy.items[0].active,
    JSON.stringify(commandFuzzy.items)
  );

  await pressKey("Enter");
  await waitPaletteGone("Command Palette");
  await waitFor("terminal drawer opens from command", async () =>
    evalJs(
      'document.querySelector(".scrinium-terminal-drawer") !== null && document.querySelector(".scrinium-terminal-toggle")?.getAttribute("aria-pressed") === "true"'
    )
  );
  check("Enter runs the highlighted command", true);
  await app.clickSelector(".scrinium-terminal-close");
  await waitFor("terminal drawer closes", async () =>
    evalJs('document.querySelector(".scrinium-terminal-drawer") === null')
  );

  // Filtered command arrow navigation + Enter activation.
  await app.dispatchShortcut("p", { shiftKey: true });
  await waitPalette("Command Palette");
  await app.setInput(
    '[role="dialog"][aria-label="Command Palette"] input',
    "toggle"
  );
  const toggleCommands = await waitPaletteItems("Command Palette", 4);
  await pressKey("ArrowDown");
  const secondToggle = await readPalette("Command Palette");
  check(
    "filtered command results reset selection and support arrow navigation",
    (await activeIndex(toggleCommands)) === 0 &&
      (await activeIndex(secondToggle)) === 1 &&
      secondToggle.items[1].label === "Toggle Settings",
    JSON.stringify(secondToggle.items.map((item) => item.label))
  );
  await pressKey("Enter");
  await waitPaletteGone("Command Palette");
  await waitFor("settings sidebar opened by command", async () =>
    evalJs('document.body.innerText.includes("Scrinium Policy")')
  );
  check("ArrowDown + Enter executes the second filtered command", true);

  // Command palette empty state + Escape.
  await app.dispatchShortcut("p", { shiftKey: true });
  await waitPalette("Command Palette");
  await app.setInput(
    '[role="dialog"][aria-label="Command Palette"] input',
    "zzzznomatch"
  );
  const emptyCommand = await waitFor("command-palette empty state", async () => {
    const state = await readPalette("Command Palette");
    return state?.emptyText ? state : false;
  });
  check(
    "Command Palette shows an empty state when no command matches",
    emptyCommand.items.length === 0 &&
      emptyCommand.emptyText === "No matching commands.",
    JSON.stringify(emptyCommand)
  );
  await pressKey("Escape");
  await waitPaletteGone("Command Palette");

  // ============================ 3. mutually exclusive palette overlays
  await app.dispatchShortcut("p", { shiftKey: true });
  await waitPalette("Command Palette");
  await app.dispatchShortcut("p");
  await waitPalette("Quick Open");
  const commandClosedForQuick = await readPalette("Command Palette");
  check(
    "opening Quick Open closes the Command Palette",
    commandClosedForQuick === null
  );
  await pressKey("Escape");
  await waitPaletteGone("Quick Open");

  // Opening the Command Palette via the status bar clears the previous query.
  await app.dispatchShortcut("p", { shiftKey: true });
  await app.setInput(
    '[role="dialog"][aria-label="Command Palette"] input',
    "save"
  );
  await pressKey("Escape");
  await waitPaletteGone("Command Palette");
  await app.clickSelector('button[title="Command Palette (Ctrl+Shift+P)"]');
  const reopened = await waitPalette("Command Palette");
  check(
    "reopening the Command Palette from the status bar starts with a clean query",
    reopened.inputValue === "" && (await activeIndex(reopened)) === 0
  );
  await pressKey("Escape");
  await waitPaletteGone("Command Palette");

  check(
    "no console or runtime errors during palette navigation flows",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} palette navigation E2E checks passed.`);
} catch (err) {
  console.error("\nE2E FAILED:", err instanceof Error ? err.stack : err);
  if (app?.consoleErrors?.length) {
    console.error("Console errors:", app.consoleErrors);
  }
  try {
    if (app) {
      console.error(
        "PALETTE STATE:",
        await app.evalJs(
          '[...document.querySelectorAll(\'[role="dialog"]\')].map((dialog) => dialog.innerText.slice(0, 500)).join("\\n---\\n") || "no dialog"'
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
