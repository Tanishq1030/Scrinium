// Waits until the Scrinium app shell is actually rendered in the CDP page
// target. CI runs this after launching the dev app so the E2E suites connect to
// a warm Vite dev server instead of racing dependency pre-bundling.
import {
  connectToApp,
  sleep,
} from "./harness.mjs";

const port = Number(process.env.SCRINIUM_E2E_PORT ?? 9222);
const urlIncludes = process.env.SCRINIUM_E2E_URL_INCLUDES;
const timeoutMs = Number(process.env.SCRINIUM_E2E_WAIT_MS ?? 180000);
const deadline = Date.now() + timeoutMs;

let lastError = "app shell not rendered yet";
while (Date.now() < deadline) {
  let app;
  let ready = false;
  try {
    app = await connectToApp({ port, urlIncludes });
    ready = await app.evalJs(
      'Boolean(document.querySelector(\'button[aria-label="Switch workspace"]\'))'
    );
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    app?.close();
  }
  if (ready) {
    console.log("Scrinium app shell is ready.");
    process.exit(0);
  }
  await sleep(1000);
}

console.error(
  `Timed out after ${timeoutMs}ms waiting for the Scrinium app shell on CDP port ${port}: ${lastError}`
);
process.exit(1);
