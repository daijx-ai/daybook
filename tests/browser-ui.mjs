import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { chromium } from "playwright";

import { executeCli } from "../src/receipts/cli.mjs";
import { buildReport } from "../src/receipts/report.mjs";
import { findAvailablePort } from "../scripts/serve.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMP = await mkdtemp(resolve(tmpdir(), "daybook-browser-"));
const HOST = resolve(TEMP, "host");
let server;
let browser;

async function prepareMixedHost() {
  await mkdir(resolve(HOST, "src"), { recursive: true });
  await mkdir(resolve(HOST, "data"), { recursive: true });
  for (const file of ["app.js", "data.js", "projection.js", "styles.css"]) {
    await copyFile(resolve(ROOT, "src", file), resolve(HOST, "src", file));
  }
  await copyFile(resolve(ROOT, "index.html"), resolve(HOST, "index.html"));
  const artifact = "HANDOFF.md";
  await writeFile(resolve(HOST, artifact), "# Synthetic browser acceptance\n\nNo private body.\n", "utf8");
  const parent = await executeCli([
    "handoff", "--from", "codex", "--to", "claude_code", "--project", "browser-acceptance",
    "--artifact", artifact, "--artifact-id", "browser-handoff", "--summary", "Synthetic browser handoff",
    "--operation-id", "op_browser_acceptance_offer"
  ], { cwd: HOST, now: "2026-07-15T12:00:00.000Z" });
  await executeCli([
    "respond", "--agent", "claude_code", "--parent", parent.eventId, "--artifact", artifact,
    "--artifact-id", "browser-handoff", "--stance", "accept", "--summary", "Synthetic artifact verified",
    "--operation-id", "op_browser_acceptance_response"
  ], { cwd: HOST, now: "2026-07-15T12:05:00.000Z" });
  const report = await buildReport(HOST);
  await writeFile(resolve(HOST, "data/receipt-report.local.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const activity = {
    schemaVersion: "1.0",
    eventId: "browser-passive-activity",
    idempotencyKey: "codex:2026-07-15:browser-passive-activity",
    traceId: "trace-browser-passive-activity",
    date: "2026-07-15",
    sourceAgent: "codex",
    sourceInstance: "activity-import",
    workspace: "browser-acceptance",
    dataMode: "local-activity",
    relationshipEvidence: "none",
    eventType: "task_update",
    occurredAt: "2026-07-15T20:00:00+08:00",
    observedAt: "2026-07-15T20:00:05+08:00",
    state: "observed",
    payload: { title: "browser-acceptance", summary: "Synthetic local activity", project: "browser-acceptance", status: "unknown", stance: "" },
    privacy: { containsSecret: false, redactionStatus: "clean" },
    sourceIds: []
  };
  const parallelActivity = {
    ...activity,
    eventId: "browser-passive-parallel",
    idempotencyKey: "claude_code:2026-07-15:browser-passive-parallel",
    traceId: "trace-browser-passive-parallel",
    sourceAgent: "claude_code",
    occurredAt: "2026-07-15T20:03:00+08:00",
    observedAt: "2026-07-15T20:03:05+08:00",
    payload: { ...activity.payload, summary: "Independent synthetic local activity" }
  };
  await writeFile(resolve(HOST, "data/events.local.jsonl"), `${JSON.stringify(activity)}\n${JSON.stringify(parallelActivity)}\n`, "utf8");
}

async function verifyPage(page, url, expectedMode) {
  const external = [];
  await page.route("**/*", async (route) => {
    const requestUrl = new URL(route.request().url());
    const local = requestUrl.protocol === "file:" || ["127.0.0.1", "localhost", "[::1]"].includes(requestUrl.hostname);
    if (!local) {
      external.push(requestUrl.href);
      await route.abort();
      return;
    }
    await route.continue();
  });
  await page.goto(url, { waitUntil: "networkidle" });
  await page.getByText(expectedMode).first().waitFor();
  assert.deepEqual(external, [], "browser must not request an external network resource");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `page must not overflow horizontally: ${overflow}px`);
}

async function waitForServer(port) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const ready = await new Promise((resolveReady) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.once("connect", () => {
        socket.destroy();
        resolveReady(true);
      });
      socket.once("error", () => resolveReady(false));
    });
    if (ready) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error(`local browser fixture server did not start on ${port}`);
}

try {
  await prepareMixedHost();
  browser = await chromium.launch({ headless: true });

  const publicDesktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await verifyPage(publicDesktop, pathToFileURL(resolve(ROOT, "standalone.html")).href, "DEMO · SYNTHETIC");
  assert.equal(await publicDesktop.getByText("LOCAL ACTIVITY + RECEIPTS").count(), 0);
  await publicDesktop.close();

  const port = await findAvailablePort(6377);
  server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: HOST, stdio: "ignore" });
  await waitForServer(port);
  const localUrl = `http://127.0.0.1:${port}/`;

  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    await verifyPage(page, localUrl, "LOCAL ACTIVITY + RECEIPTS");
    await page.getByText("RECEIPT VERIFIED").first().waitFor();
    await page.getByText("receipt-verified handoff").first().waitFor();
    await page.getByText("Shared project activity · relationship unknown").first().waitFor();
    const text = await page.locator("body").innerText();
    assert.match(text, /Agent identity\s+declared/);
    assert.match(text, /Authenticated\s+no/);
    assert.doesNotMatch(text, new RegExp(TEMP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    await page.close();
  }

  console.log(JSON.stringify({
    status: "passed",
    publicMode: "DEMO · SYNTHETIC",
    localMode: "LOCAL ACTIVITY + RECEIPTS",
    viewports: ["1440x1000", "390x844"],
    externalRequests: 0,
    absolutePathLeaks: 0
  }, null, 2));
} finally {
  if (server && server.exitCode === null) server.kill("SIGTERM");
  if (browser) await browser.close();
  await rm(TEMP, { recursive: true, force: true });
}
