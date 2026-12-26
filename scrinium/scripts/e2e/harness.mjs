// Minimal Chrome DevTools Protocol client + DOM helpers for Scrinium native E2E.
// Requires Node 22+ for the built-in WebSocket/fetch globals.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Canonical path in the same form the Rust host reports (no verbatim prefix). */
export function canonicalPath(value) {
  try {
    return fs.realpathSync.native(value).toLowerCase();
  } catch {
    return path.resolve(value).toLowerCase();
  }
}

export function defaultConfigDir() {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
    return path.join(appData, "com.scrinium.app");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "com.scrinium.app");
  }
  const configHome = process.env.XDG_CONFIG_HOME ?? path.join(home, ".config");
  return path.join(configHome, "com.scrinium.app");
}

export async function connectToApp({ port = 9222, urlIncludes } = {}) {
  const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => {
    if (!r.ok) throw new Error(`CDP /json returned HTTP ${r.status}`);
    return r.json();
  });
  const pages = targets.filter(
    (target) =>
      target.type === "page" &&
      typeof target.webSocketDebuggerUrl === "string" &&
      !String(target.url).startsWith("devtools://")
  );
  const page = urlIncludes
    ? pages.find((target) => target.url.includes(urlIncludes))
    : pages[0];
  if (!page) {
    throw new Error(
      `No CDP page target found on port ${port} (urlIncludes=${urlIncludes ?? "any"}). ` +
        "Start the app with WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222."
    );
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      consoleErrors.push(
        message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text ??
          "Runtime exception"
      );
    }
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    ) {
      consoleErrors.push(
        message.params.args
          .map((arg) => arg.value ?? arg.description ?? "")
          .join(" ")
      );
    }
  });

  function send(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  await send("Runtime.enable");
  await send("Page.enable");
  await send("Runtime.discardConsoleEntries").catch(() => {});

  async function evalJs(expression) {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        `JS eval failed: ${
          result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text
        }\nExpression: ${expression}`
      );
    }
    return result.result.value;
  }

  async function waitFor(label, predicate, timeout = 15000, interval = 100) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await predicate();
        if (last) return last;
      } catch (err) {
        last = err instanceof Error ? err.message : err;
      }
      await sleep(interval);
    }
    throw new Error(
      `Timed out waiting for: ${label}. Last value: ${JSON.stringify(last)}`
    );
  }

  const checks = [];
  function check(name, condition, detail = "") {
    checks.push({ name, ok: Boolean(condition), detail });
    console.log(
      `${condition ? "PASS" : "FAIL"} ${name}${
        detail ? ` :: ${String(detail).slice(0, 260)}` : ""
      }`
    );
    if (!condition) {
      throw new Error(`Check failed: ${name}${detail ? ` :: ${detail}` : ""}`);
    }
  }

  async function setInput(selector, value) {
    const ok = await evalJs(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)});
      if (!input) return false;
      const proto = input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`Input not found: ${selector}`);
    await sleep(70);
  }

  async function clickSelector(selector) {
    const ok = await evalJs(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Element not found: ${selector}`);
    await sleep(80);
  }

  async function clickButtonExact(label, scopeExpr = "document") {
    const ok = await evalJs(`(() => {
      const root = ${scopeExpr};
      if (!root) return false;
      const btn = [...root.querySelectorAll("button")].find(
        (b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!ok) throw new Error(`Enabled button not found: ${label}`);
    await sleep(90);
  }

  async function dispatchShortcut(key, opts = {}) {
    await evalJs(`window.dispatchEvent(new KeyboardEvent("keydown", {
      key: ${JSON.stringify(key)},
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      ${opts.shiftKey ? "shiftKey: true," : ""}
      ${opts.altKey ? "altKey: true," : ""}
    }));`);
    await sleep(110);
  }

  async function dispatchEscape() {
    await evalJs(
      'window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));'
    );
    await sleep(100);
  }

  async function reload() {
    await send("Page.reload", { ignoreCache: true });
    // Runtime contexts are briefly torn down during navigation; waitFor below
    // retries until the restored shell is responsive again.
    await sleep(700);
    await waitFor("app shell after reload", async () =>
      evalJs('Boolean(document.querySelector("button[aria-label=\\"Switch workspace\\"]"))')
    );
  }

  function close() {
    ws.close();
  }

  return {
    page,
    send,
    evalJs,
    waitFor,
    check,
    checks,
    consoleErrors,
    setInput,
    clickSelector,
    clickButtonExact,
    dispatchShortcut,
    dispatchEscape,
    reload,
    close,
    sleep,
  };
}
