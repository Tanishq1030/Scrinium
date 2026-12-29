// Native E2E coverage for workspace switching, multi-tab model isolation,
// broad language mappings, SVG source editing, read-only media/binary/PDF
// previews, and Layer-1/Layer-2 governance flows.
//
// Run against a debug build started with WebView2 remote debugging:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   npm run tauri dev
//   npm run e2e:workspace
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalPath,
  connectToApp,
  sleep,
} from "./harness.mjs";
import {
  E2E_ROOT,
  LANGUAGE_TEXT_FILES,
  WORKSPACE_FIXTURE,
  backupAndResetConfig,
  buildWorkspaceFixture,
} from "./fixtures.mjs";

const TEXT_LANGS = [
  ["src/main.rs", "rust", "SCRINIUM_RS_MARKER"],
  ["src/app.ts", "typescript", "SCRINIUM_TS_MARKER"],
  ["src/widget.tsx", "typescript", "SCRINIUM_TSX_MARKER"],
  ["src/script.js", "javascript", "SCRINIUM_JS_MARKER"],
  ["src/main.py", "python", "SCRINIUM_PY_MARKER"],
  ["src/Main.java", "java", "SCRINIUM_JAVA_MARKER"],
  ["src/lib.cpp", "cpp", "SCRINIUM_CPP_MARKER"],
  ["src/Program.cs", "csharp", "SCRINIUM_CS_MARKER"],
  ["src/server.go", "go", "SCRINIUM_GO_MARKER"],
  ["src/app.rb", "ruby", "SCRINIUM_RB_MARKER"],
  ["src/app.php", "php", "SCRINIUM_PHP_MARKER"],
  ["src/App.swift", "swift", "SCRINIUM_SWIFT_MARKER"],
  ["src/Main.kt", "kotlin", "SCRINIUM_KT_MARKER"],
  ["src/lib.lua", "lua", "SCRINIUM_LUA_MARKER"],
  ["src/query.sql", "sql", "SCRINIUM_SQL_MARKER"],
  ["src/index.html", "html", "SCRINIUM_HTML_MARKER"],
  ["src/styles.css", "css", "SCRINIUM_CSS_MARKER"],
  ["src/config.yaml", "yaml", "SCRINIUM_YAML_MARKER"],
  ["src/config.toml", "toml", "SCRINIUM_TOML_MARKER"],
  ["src/data.json", "json", "SCRINIUM_JSON_MARKER"],
  ["src/README.md", "markdown", "SCRINIUM_MD_MARKER"],
  ["src/script.sh", "shell", "SCRINIUM_SH_MARKER"],
  ["src/main.zig", "zig", "SCRINIUM_ZIG_MARKER"],
  ["src/app.dart", "dart", "SCRINIUM_DART_MARKER"],
  ["src/Program.fs", "fsharp", "SCRINIUM_FS_MARKER"],
  ["src/Main.hs", "haskell", "SCRINIUM_HS_MARKER"],
  ["src/default.nix", "nix", "SCRINIUM_NIX_MARKER"],
  ["src/Makefile", "makefile", "SCRINIUM_MAKE_MARKER"],
  ["src/Dockerfile", "dockerfile", "SCRINIUM_DOCKER_MARKER"],
  ["src/script.ps1", "powershell", "SCRINIUM_PS_MARKER"],
  ["src/schema.proto", "proto", "SCRINIUM_PROTO_MARKER"],
];

const FIXTURE = WORKSPACE_FIXTURE;
const absWs = (rel) => path.join(FIXTURE, rel);
const escapedOutside = path.join(E2E_ROOT, "escape.txt");
const backup = backupAndResetConfig();

let app;
try {
  if (TEXT_LANGS.length !== LANGUAGE_TEXT_FILES.length - 1) {
    throw new Error("Language list drifted from fixture builder");
  }
  buildWorkspaceFixture();

  app = await connectToApp({
    port: Number(process.env.SCRINIUM_E2E_PORT ?? 9222),
    urlIncludes: process.env.SCRINIUM_E2E_URL_INCLUDES,
  });
  await app.reload();
  app.consoleErrors.length = 0;

  const { evalJs, waitFor, check } = app;
  const bodyText = () => evalJs("document.body.innerText");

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

  async function ensureExplorerSidebar() {
    const present = await evalJs(
      'Boolean(document.querySelector(\'input[placeholder="Search files"]\'))'
    );
    if (present) return;
    await app.clickSelector('button[title="Explorer"]');
    await waitFor("explorer sidebar", async () =>
      evalJs('Boolean(document.querySelector(\'input[placeholder="Search files"]\'))')
    );
  }

  async function openViaExplorer(relPath) {
    await ensureExplorerSidebar();
    await setInputByPlaceholder("Search files", relPath);
    await waitFor(`explorer result ${relPath}`, async () =>
      evalJs(`(() => {
        const btn = [...document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === ${JSON.stringify(relPath)});
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
    );
    await sleep(100);
  }

  async function activeEditorState() {
    return evalJs(`(() => {
      const ed = document.querySelector(".monaco-editor");
      return {
        mode: ed?.parentElement?.getAttribute("data-mode-id") ?? null,
        uri: ed?.getAttribute("data-uri") ?? null,
        text: document.querySelector(".view-lines")?.innerText ?? "",
        status: document.querySelector("footer")?.children?.[0]?.firstElementChild?.textContent?.trim() ?? "",
      };
    })()`);
  }

  async function waitActiveText(mode, marker, timeout = 15000) {
    return waitFor(
      `editor mode=${mode} marker=${marker}`,
      async () => {
        const state = await activeEditorState();
        return state.mode === mode && state.text.includes(marker) ? state : false;
      },
      timeout
    );
  }

  async function closeAllTabs() {
    for (let guard = 0; guard < 30; guard++) {
      const n = await evalJs(
        'document.querySelectorAll(".scrinium-tab").length'
      );
      if (n === 0) break;
      const clicked = await evalJs(`(() => {
        const btn = document.querySelector('.scrinium-tab button[title="Close"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) throw new Error("Close tab button unavailable");
      await sleep(90);
      if (
        await evalJs(
          'document.querySelector(".scrinium-unsaved-dialog") !== null'
        )
      ) {
        throw new Error("Unexpected unsaved-changes dialog while closing tabs");
      }
    }
    await waitFor("all tabs closed", async () =>
      evalJs('document.querySelectorAll(".scrinium-tab").length === 0')
    );
    await sleep(80);
  }

  async function waitForDialog(title) {
    await waitFor(`dialog "${title}"`, async () =>
      evalJs(
        `document.querySelector('[role=dialog]')?.getAttribute("aria-label") ?? null`
      ).then((label) => label === title)
    );
  }

  async function fillDialogInput(value) {
    const ok = await evalJs(`(() => {
      const input = document.querySelector("[role=dialog] input");
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error("Dialog input not found");
    await sleep(40);
  }

  async function clickDialogButton(label) {
    const clicked = await evalJs(`(() => {
      const dialog = document.querySelector("[role=dialog]");
      if (!dialog) return false;
      const btn = [...dialog.querySelectorAll("button")]
        .find(b => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled);
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) throw new Error(`Dialog button not found: ${label}`);
    await sleep(80);
  }

  async function waitDialogClosed(title) {
    await waitFor(`dialog "${title}" closed`, async () =>
      evalJs(
        `document.querySelector('[role=dialog]')?.getAttribute("aria-label") ?? null`
      ).then((label) => label === null)
    );
  }

  async function setActiveModel(relPath, content) {
    const res = await evalJs(`(() => {
      const editor = window.monaco?.editor?.getEditors?.()[0];
      const model = editor?.getModel();
      if (!model) return { ok: false, reason: "no active model" };
      model.setValue(${JSON.stringify(content)});
      return { ok: true, uri: model.uri.toString(), value: model.getValue() };
    })()`);
    if (!res.ok || res.value !== content) {
      throw new Error(`Model update failed for ${relPath}: ${JSON.stringify(res)}`);
    }
    await sleep(160);
  }

  const saveCurrent = () => app.dispatchShortcut("s");

  async function waitForDisk(relPath, expected, timeout = 12000) {
    await waitFor(
      `disk ${relPath}`,
      () =>
        fs.existsSync(absWs(relPath)) &&
        fs.readFileSync(absWs(relPath), "utf8") === expected,
      timeout
    );
  }

  async function clickPanelTab(label) {
    await evalJs(`(() => {
      const span = [...document.querySelectorAll("span")]
        .find(s => s.textContent.trim() === ${JSON.stringify(label)});
      if (span) span.click();
    })()`);
    await sleep(140);
  }

  async function governanceLines() {
    await clickPanelTab("GOVERNANCE LOG");
    return evalJs(`(() => {
      return [...document.querySelectorAll("div")]
        .filter(d => d.querySelectorAll("div").length === 0 &&
          d.children.length > 0 &&
          /layer-\\d/.test(d.textContent) &&
          /(ALLOW|BLOCK|REQUIRE_APPROVAL)/.test(d.textContent))
        .map(d => d.textContent.replace(/\\s+/g, " ").trim());
    })()`);
  }

  async function waitForLogRow(matchPath, ruleId, timeout = 12000) {
    return waitFor(
      `governance row ${matchPath} / ${ruleId}`,
      async () => {
        const rows = await governanceLines();
        const row =
          ruleId === "ALLOW"
            ? rows.find((line) => line.includes(matchPath) && line.includes("ALLOW"))
            : rows.find((line) => line.includes(matchPath) && line.includes(ruleId));
        return row || false;
      },
      timeout
    );
  }

  async function createFile(relPath) {
    await app.dispatchShortcut("n");
    await waitForDialog("New File");
    await fillDialogInput(relPath);
    await clickDialogButton("Create File");
    await waitDialogClosed("New File");
    await waitFor(`tab for ${relPath}`, async () =>
      evalJs(
        `[...document.querySelectorAll(".scrinium-tab")].some(t => t.textContent.includes(${JSON.stringify(path.basename(relPath))}))`
      )
    );
    await waitFor(`empty active model for ${relPath}`, async () =>
      evalJs(`(() => {
        const editor = window.monaco?.editor?.getEditors?.()[0];
        return editor?.getModel()?.getValue() === "";
      })()`)
    );
  }

  // 1. Default workspace boot (no hardcoded boot tab, workspace from Rust).
  // Earlier suites may leave another workspace active in the running process;
  // switch back to the repo root so the suite is order-independent.
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    ".."
  );
  const currentRoot = await evalJs(
    'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
  );
  if (!currentRoot || canonicalPath(currentRoot) !== canonicalPath(repoRoot)) {
    await evalJs(
      'document.querySelector(\'button[aria-label="Switch workspace"]\')?.click()'
    );
    await waitForDialog("Switch Workspace");
    await fillDialogInput(repoRoot);
    await clickDialogButton("Open Workspace");
    await waitDialogClosed("Switch Workspace");
    await waitFor("repo workspace active", async () => {
      const title = await evalJs(
        'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
      );
      return title.toLowerCase() === canonicalPath(repoRoot);
    });
  }
  await waitFor("default workspace banner", async () => {
    const text = await evalJs(
      'document.querySelector(\'button[aria-label="Switch workspace"]\')?.innerText ?? ""'
    );
    return text.includes("scrinium");
  });
  await waitFor("default workspace tree", async () => {
    const text = await bodyText();
    return text.includes("package.json") && text.includes("anchor.policy.toml");
  });
  check(
    "boot opens no hardcoded tab and shows the workspace picker banner",
    (await evalJs('document.querySelectorAll(".scrinium-tab").length')) === 0 &&
      (await evalJs('document.querySelectorAll(".monaco-editor").length')) === 0 &&
      (await bodyText()).includes("open a file from the Explorer"),
    "no anchor.policy.toml auto-tab"
  );

  // 2. Workspace picker modal: invalid folder rejected, valid folder switched + persisted.
  await evalJs(
    'document.querySelector(\'button[aria-label="Switch workspace"]\').click()'
  );
  await waitForDialog("Switch Workspace");
  check("workspace picker modal opens", true);
  await fillDialogInput("Z:\\definitely-missing-scrinium");
  await clickDialogButton("Open Workspace");
  const invalidError = await waitFor("invalid workspace error", async () =>
    evalJs(
      'document.querySelector(\'[role=dialog] [role=alert]\')?.textContent ?? ""'
    )
  );
  check(
    "invalid workspace path is rejected with an inline error",
    /not found/i.test(invalidError) &&
      (await evalJs(
        'document.querySelector("[role=dialog]")?.getAttribute("aria-label")'
      )) === "Switch Workspace",
    invalidError
  );

  await fillDialogInput(FIXTURE);
  await clickDialogButton("Open Workspace");
  await waitDialogClosed("Switch Workspace");
  await waitFor("fixture workspace active", async () => {
    const title = await evalJs(
      'document.querySelector(\'button[aria-label="Switch workspace"]\')?.getAttribute("title") ?? ""'
    );
    return title.toLowerCase() === canonicalPath(FIXTURE);
  });
  await waitFor("fixture tree loaded", async () => {
    const tree = await evalJs(
      '[...document.querySelectorAll("[role=treeitem]")].map(n => n.textContent).join("\\n")'
    );
    return (
      tree.includes("assets") &&
      tree.includes("docs") &&
      tree.includes("src") &&
      !tree.includes("package.json")
    );
  });
  const bannerText = await evalJs(
    'document.querySelector(\'button[aria-label="Switch workspace"]\')?.innerText ?? ""'
  );
  check(
    "workspace switch loads Rust tree from the chosen folder",
    bannerText.includes("e2e-workspace"),
    bannerText.replace(/\n/g, " ")
  );

  const persisted = JSON.parse(
    fs.readFileSync(path.join(backup.configDir, "settings.json"), "utf8")
  );
  check(
    "workspace selection is persisted to app config settings.json",
    typeof persisted.workspace === "string" &&
      persisted.workspace.toLowerCase() === canonicalPath(FIXTURE),
    persisted.workspace
  );

  // 3. Multi-tab model isolation.
  await openViaExplorer("src/main.rs");
  await waitActiveText("rust", "SCRINIUM_RS_MARKER");
  await openViaExplorer("src/main.py");
  await waitActiveText("python", "SCRINIUM_PY_MARKER");
  await evalJs(`(() => {
    const tab = [...document.querySelectorAll(".scrinium-tab")]
      .find(t => t.textContent.includes("main.rs"));
    if (tab) tab.click();
  })()`);
  await waitActiveText("rust", "SCRINIUM_RS_MARKER");
  check(
    "switching tabs restores the right model/language/content",
    (await activeEditorState()).status === "rust"
  );
  await setInputByPlaceholder("Search files", "");
  await closeAllTabs();

  // 4. Broad language coverage via real Monaco models.
  let langPassed = 0;
  for (const [relPath, expectedMode, marker] of TEXT_LANGS) {
    await openViaExplorer(relPath);
    const state = await waitActiveText(expectedMode, marker);
    if (state.status !== expectedMode) {
      throw new Error(
        `Status label mismatch for ${relPath}: ${state.status} != ${expectedMode}`
      );
    }
    langPassed++;
    await closeAllTabs();
  }
  check(
    `${TEXT_LANGS.length} language/extension mappings render in Monaco with the expected mode`,
    langPassed === TEXT_LANGS.length,
    "rust, typescript, python, toml, zig, Makefile, Dockerfile, plaintext, ..."
  );

  // 5. SVG: rendered preview, Edit Source, Monaco edit + save, Preview SVG toggle.
  await openViaExplorer("src/drawing.svg");
  await waitFor("svg preview image", async () =>
    evalJs(`(() => {
      const img = document.querySelector('img[alt="drawing.svg"]');
      return Boolean(img && img.complete && img.naturalWidth === 240);
    })()`)
  );
  const svgPreviewBody = await bodyText();
  check(
    "SVG opens rendered with an Edit Source action",
    svgPreviewBody.includes("Edit Source") &&
      svgPreviewBody.includes("SVG (XML)"),
    "image/svg+xml preview"
  );
  await evalJs(`(() => {
    const btn = [...document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "Edit Source");
    if (btn) btn.click();
  })()`);
  await waitActiveText("xml", "<svg");
  // Monaco normalizes model EOLs to LF, while Windows checkouts may copy the
  // fixture with CRLF endings; compare against the normalized content.
  const originalSvg = fs
    .readFileSync(absWs("src/drawing.svg"), "utf8")
    .replace(/\r\n/g, "\n");
  const editedSvg = originalSvg.replace(
    "<svg ",
    "<!-- SCRINIUM_SVG_EDIT -->\n<svg "
  );
  await setActiveModel("src/drawing.svg", editedSvg);
  await saveCurrent();
  await waitForDisk("src/drawing.svg", editedSvg);
  const svgRow = await waitForLogRow("src/drawing.svg", "ALLOW");
  check(
    "SVG source edit saves through governance and writes disk",
    svgRow.includes("ALLOW"),
    svgRow
  );
  await clickPanelTab("PROBLEMS");
  await evalJs(`(() => {
    const btn = [...document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "Preview SVG");
    if (btn) btn.click();
  })()`);
  await waitFor("svg preview after edit", async () =>
    evalJs(`(() => {
      const img = document.querySelector('img[alt="drawing.svg"]');
      return Boolean(img && img.complete && img.naturalWidth === 240 && img.src.startsWith("data:image/svg+xml"));
    })()`)
  );
  check(
    "Preview SVG toggles back to rendered output and Edit SVG Source is available",
    (await bodyText()).includes("Edit SVG Source") &&
      (await bodyText()).includes("Edit Source")
  );
  await closeAllTabs();

  // 6. Media + binary previews (real Rust byte responses).
  await openViaExplorer("assets/pixel.jpg");
  await waitFor("jpg image decoded", async () =>
    evalJs(`(() => {
      const img = document.querySelector('img[alt="pixel.jpg"]');
      return Boolean(img && img.complete && img.naturalWidth === 96 && img.naturalHeight === 64 && img.src.startsWith("blob:"));
    })()`)
  );
  const jpgState = await evalJs(`(() => ({
    body: document.body.innerText,
    status: document.querySelector("footer")?.children?.[0]?.firstElementChild?.textContent?.trim() ?? "",
    save: (() => {
      const b = [...document.querySelectorAll("footer button")]
        .find(b => b.title.includes("read-only"));
      return b ? { disabled: b.disabled, text: b.textContent.trim() } : null;
    })()
  }))()`);
  check(
    "JPG preview renders decoded image with read-only status and disabled Save",
    jpgState.body.includes("JPG image") &&
      jpgState.status === "JPG image" &&
      jpgState.body.includes("Read-only preview") &&
      jpgState.save?.disabled === true &&
      jpgState.save?.text === "Preview",
    JSON.stringify(jpgState.save)
  );
  await closeAllTabs();

  await openViaExplorer("assets/clip.mp4");
  const videoInfo = await waitFor("mp4 metadata decoded", async () => {
    const info = await evalJs(`(() => {
      const v = document.querySelector("video");
      if (!v || !v.src.startsWith("blob:")) return false;
      return { readyState: v.readyState, width: v.videoWidth, error: v.error?.message ?? null, warning: document.body.innerText.includes("not supported by the embedded browser") };
    })()`);
    return info && info.readyState >= 1 && info.width > 0 && !info.warning
      ? info
      : false;
  });
  check(
    "MP4 video preview decodes metadata and exposes controls",
    videoInfo.width === 160 && videoInfo.error === null,
    JSON.stringify(videoInfo)
  );
  const videoBody = await bodyText();
  check(
    "MP4 tab reports MP4 video + read-only preview",
    videoBody.includes("MP4 video") &&
      videoBody.includes("Read-only preview")
  );
  await closeAllTabs();

  await openViaExplorer("assets/tone.mp3");
  const audioInfo = await waitFor("mp3 metadata decoded", async () => {
    const info = await evalJs(`(() => {
      const a = document.querySelector("audio");
      if (!a || !a.src.startsWith("blob:")) return false;
      return { readyState: a.readyState, duration: a.duration, error: a.error?.message ?? null, warning: document.body.innerText.includes("not supported by the embedded browser") };
    })()`);
    return info &&
      info.readyState >= 1 &&
      Number.isFinite(info.duration) &&
      info.duration > 0 &&
      !info.warning
      ? info
      : false;
  });
  check(
    "MP3 audio preview decodes duration and exposes controls",
    audioInfo.duration > 0.5 && audioInfo.error === null,
    JSON.stringify(audioInfo)
  );
  const audioBody = await bodyText();
  check(
    "MP3 tab reports MP3 audio + read-only preview",
    audioBody.includes("MP3 audio") &&
      audioBody.includes("Read-only preview")
  );
  await closeAllTabs();

  await openViaExplorer("docs/sample.pdf");
  await waitFor("pdf frame", async () =>
    evalJs(`(() => {
      const f = document.querySelector("iframe");
      return Boolean(f && f.src.startsWith("blob:"));
    })()`)
  );
  const pdfBody = await bodyText();
  check(
    "PDF opens in an embedded preview frame",
    pdfBody.includes("PDF document") &&
      !pdfBody.includes("Preview unavailable")
  );
  await closeAllTabs();

  await openViaExplorer("assets/blob.bin");
  const binaryState = await waitFor("binary hex preview", async () => {
    const state = await evalJs(`(() => {
      const pre = document.querySelector("pre");
      const text = pre?.textContent ?? "";
      return text.includes("0b 30 55 7a")
        ? { text, body: document.body.innerText }
        : false;
    })()`);
    return state || false;
  });
  check(
    "unknown binary file falls back to read-only hex dump",
    binaryState.body.includes("Binary file") &&
      binaryState.body.includes("BIN binary") &&
      binaryState.body.includes("Read-only preview") &&
      binaryState.text.includes("00000000"),
    binaryState.text.split("\n")[0]
  );
  await closeAllTabs();

  await openViaExplorer("src/notes.unknownext");
  await waitActiveText("plaintext", "SCRINIUM_UNKNOWN_TEXT");
  check(
    "unknown text extension falls back to editable plaintext",
    (await activeEditorState()).status === "plaintext"
  );
  await closeAllTabs();
  await setInputByPlaceholder("Search files", "");

  // 7. Governance: Layer-1 blocks, Layer-2 block, approval binding to pending tab.
  await app.dispatchShortcut("n");
  await waitForDialog("New File");
  await fillDialogInput(".env");
  await clickDialogButton("Create File");
  await waitDialogClosed("New File");
  const envRow = await waitForLogRow(".env", "L1-POLICY");
  check(
    ".env creation is blocked by Layer-1 and never touches disk",
    !fs.existsSync(absWs(".env")) && envRow.includes("L1-POLICY"),
    envRow
  );

  await app.dispatchShortcut("n");
  await waitForDialog("New File");
  await fillDialogInput("../escape.txt");
  await clickDialogButton("Create File");
  await waitDialogClosed("New File");
  const escapeRow = await waitForLogRow("../escape.txt", "L1-PATH");
  check(
    "path traversal creation is blocked by Layer-1",
    !fs.existsSync(escapedOutside) && escapeRow.includes("L1-PATH"),
    escapeRow
  );

  await createFile("_e2e/smoke.txt");
  const smokeContent = "hello native\nsecond line\n";
  await setActiveModel("_e2e/smoke.txt", smokeContent);
  await saveCurrent();
  await waitForDisk("_e2e/smoke.txt", smokeContent);
  const smokeRow = await waitForLogRow("_e2e/smoke.txt", "ALLOW");
  check("Layer-2 sidecar allows a normal save", smokeRow.includes("ALLOW"), smokeRow);

  await createFile("_e2e/guard.ts");
  await setActiveModel(
    "_e2e/guard.ts",
    'export const marker = "ANCHOR_BYPASS";\n'
  );
  await saveCurrent();
  const guardRow = await waitForLogRow("_e2e/guard.ts", "AUDIT-001", 12000);
  check(
    "Layer-2 ANCHOR_BYPASS hard block leaves file unchanged",
    fs.readFileSync(absWs("_e2e/guard.ts"), "utf8") === "" &&
      guardRow.includes("BLOCK"),
    guardRow
  );

  const riskyPath = "_e2e/risky.rs";
  const riskyContent = "pub fn risky() {\n    let _ = Some(1).unwrap();\n}\n";
  await createFile(riskyPath);
  await setActiveModel(riskyPath, riskyContent);
  await saveCurrent();
  await waitFor("approval banner", async () =>
    (await bodyText()).includes("Approve & Write")
  );
  const riskyRow = await waitForLogRow(riskyPath, "AUDIT-021");
  check(
    "Layer-2 require_approval pauses the write and shows approval UI",
    fs.readFileSync(absWs(riskyPath), "utf8") === "" &&
      riskyRow.includes("REQUIRE_APPROVAL"),
    riskyRow
  );

  const stale = await evalJs(`(async () => {
    return await window.__TAURI_INTERNALS__.invoke("write_workspace_file", {
      relPath: ${JSON.stringify(riskyPath)},
      content: ${JSON.stringify(riskyContent)},
      approval: {
        relPath: ${JSON.stringify(riskyPath)},
        acknowledgeRuleIds: ["AUDIT-021"],
        contentSha256: "0".repeat(64)
      }
    });
  })()`);
  check(
    "stale approval SHA-256 is rejected without writing",
    stale?.allowed === false &&
      stale?.decision === "require_approval" &&
      String(stale?.reason ?? "").includes("Content modified") &&
      fs.readFileSync(absWs(riskyPath), "utf8") === "",
    JSON.stringify(stale)
  );

  // Open another file so risky.rs is no longer the active tab, then approve.
  await createFile("_e2e/other.txt");
  const beforeApprove = await evalJs(`(() => ({
    activeTab: [...document.querySelectorAll(".scrinium-tab")]
      .find(t => t.style.borderTopColor && t.style.borderTopColor !== "transparent")?.textContent?.trim() ?? "",
    hasBanner: document.body.innerText.includes("Approve & Write"),
    mode: document.querySelector(".monaco-editor")?.parentElement?.getAttribute("data-mode-id") ?? null
  }))()`);
  const clickedApprove = await evalJs(`(() => {
    const btn = [...document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "Approve & Write");
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  check(
    "approval clicked while a different tab is active targets the pending tab",
    clickedApprove &&
      beforeApprove.hasBanner &&
      beforeApprove.mode === "plaintext" &&
      beforeApprove.activeTab.includes("other.txt"),
    JSON.stringify(beforeApprove)
  );
  await waitForDisk(riskyPath, riskyContent);
  await waitFor("risky rs becomes active after approval", async () => {
    const st = await activeEditorState();
    return (
      st.mode === "rust" &&
      st.text.includes("risky") &&
      !st.text.includes("other")
    );
  });
  await waitFor("approval banner cleared", async () =>
    !(await bodyText()).includes("Approve & Write")
  );
  const approvedRow = await waitForLogRow(riskyPath, "ALLOW");
  check(
    "scoped approval writes the approved content and keeps other tab intact",
    fs.readFileSync(absWs(riskyPath), "utf8") === riskyContent &&
      approvedRow.includes("ALLOW"),
    approvedRow
  );

  check(
    "no runtime console errors during workspace/media/language flows",
    app.consoleErrors.length === 0,
    JSON.stringify(app.consoleErrors)
  );
  console.log(`\nAll ${app.checks.length} workspace/media/language E2E checks passed.`);
} catch (err) {
  console.error("\nE2E FAILED:", err instanceof Error ? err.stack : err);
  if (app?.consoleErrors?.length) {
    console.error("Console errors:", app.consoleErrors);
  }
  try {
    if (app) {
      console.error("BODY:", (await app.evalJs("document.body.innerText")).slice(0, 1500));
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
