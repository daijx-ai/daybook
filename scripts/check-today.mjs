import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { beijingDate } from "./beijing-date.mjs";
import { findAvailablePort } from "./serve.mjs";

const sourceRoot = resolve(import.meta.dirname, "..");
const fixtures = [];

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "daybook-today-"));
  fixtures.push(root);
  cpSync(join(sourceRoot, "scripts"), join(root, "scripts"), { recursive: true });
  cpSync(join(sourceRoot, "src"), join(root, "src"), { recursive: true });
  cpSync(join(sourceRoot, "bin"), join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  mkdirSync(join(root, "reports", "daily"), { recursive: true });
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home };
}

function prepareOnly(fixture, args = []) {
  return spawnSync(process.execPath, [join(fixture.root, "scripts", "today.mjs"), "--prepare-only", ...args], {
    cwd: fixture.root,
    env: { ...process.env, HOME: fixture.home },
    encoding: "utf8",
    timeout: 10_000
  });
}

function runReceipt(fixture, args) {
  const result = spawnSync(process.execPath, [join(fixture.root, "bin", "daybook-receipt.mjs"), ...args], {
    cwd: fixture.root,
    env: { ...process.env, HOME: fixture.home },
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function addSyntheticCodexActivity(fixture) {
  const dir = join(fixture.home, ".codex", "sessions", "2026", "07", "15");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "synthetic.jsonl"), `${JSON.stringify({
    timestamp: "2026-07-15T12:00:00.000Z",
    cwd: "/synthetic/activity-project",
    role: "user",
    content: "Implement the synthetic activity parser and run tests."
  })}\n`);
}

async function occupiedPortFallback() {
  const blocker = createServer();
  await new Promise((resolveListen) => blocker.listen({ host: "127.0.0.1", port: 0 }, resolveListen));
  const occupied = blocker.address().port;
  try {
    const selected = await findAvailablePort(occupied);
    assert.notEqual(selected, occupied, "server must not take or access an occupied preferred port");
  } finally {
    await new Promise((resolveClose) => blocker.close(resolveClose));
  }
}

try {
  assert.equal(beijingDate(new Date("2026-07-10T15:59:59Z")), "2026-07-10");
  assert.equal(beijingDate(new Date("2026-07-10T16:00:00Z")), "2026-07-11");

  const empty = makeFixture();
  const emptyRun = prepareOnly(empty);
  assert.equal(emptyRun.status, 0, `empty first run should prepare setup data:\n${emptyRun.stderr}`);
  const emptyReportPath = join(empty.root, "data", "daily-human-report.local.json");
  assert.ok(existsSync(emptyReportPath), "empty first run should still write today's report envelope");
  const emptyReport = JSON.parse(readFileSync(emptyReportPath, "utf8"));
  assert.equal(emptyReport.date, beijingDate(), "today loop must use the Asia/Shanghai calendar day");
  const emptyReceipt = JSON.parse(readFileSync(join(empty.root, "data", "receipt-report.local.json"), "utf8"));
  assert.equal(emptyReceipt.receiptCount, 0, "zero-data receipt projection stays empty");

  const passive = makeFixture();
  addSyntheticCodexActivity(passive);
  const passiveRun = prepareOnly(passive);
  assert.equal(passiveRun.status, 0, passiveRun.stderr);
  const passiveEvents = readFileSync(join(passive.root, "data", "events.local.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(passiveEvents.length, 1, "passive-only mode imports one synthetic activity");
  assert.equal(passiveEvents[0].state, "observed");
  assert.equal(passiveEvents[0].payload.status, "unknown");
  assert.equal(passiveEvents[0].relationshipEvidence, "none");

  const receiptOnly = makeFixture();
  const ledger = join(receiptOnly.root, "shared-ledger");
  writeFileSync(join(receiptOnly.root, "HANDOFF.md"), "synthetic receipt-only bytes\n");
  const offer = runReceipt(receiptOnly, [
    "handoff", "--ledger-root", ledger, "--artifact-root", receiptOnly.root,
    "--from", "codex", "--to", "claude_code", "--project", "today-receipt",
    "--artifact", "HANDOFF.md", "--summary", "Synthetic Today handoff",
    "--operation-id", "op_today_receipt_offer"
  ]);
  runReceipt(receiptOnly, [
    "respond", "--ledger-root", ledger, "--artifact-root", receiptOnly.root,
    "--agent", "claude_code", "--parent", offer.eventId, "--artifact", "HANDOFF.md",
    "--stance", "accept", "--summary", "Synthetic Today response verified",
    "--operation-id", "op_today_receipt_response"
  ]);
  const receiptOnlyRun = prepareOnly(receiptOnly, ["--skip-activity-import", "--ledger-root", ledger, "--artifact-root", receiptOnly.root]);
  assert.equal(receiptOnlyRun.status, 0, receiptOnlyRun.stderr);
  const receiptProjection = JSON.parse(readFileSync(join(receiptOnly.root, "data", "receipt-report.local.json"), "utf8"));
  assert.equal(receiptProjection.receiptCount, 2);
  assert.deepEqual(receiptProjection.relations.map((relation) => relation.label), ["receipt-verified handoff"]);

  addSyntheticCodexActivity(receiptOnly);
  const mixedRun = prepareOnly(receiptOnly, ["--ledger-root", ledger, "--artifact-root", receiptOnly.root]);
  assert.equal(mixedRun.status, 0, mixedRun.stderr);
  assert.match(mixedRun.stdout, /"importedActivityCount": 1/);
  assert.match(mixedRun.stdout, /"verifiedRelationCount": 1/);

  const existing = makeFixture();
  const existingReportPath = join(existing.root, "data", "daily-human-report.local.json");
  const existingMarkdownPath = join(existing.root, "reports", "daily", `${beijingDate()}.md`);
  const jsonSentinel = JSON.stringify({
    date: beijingDate(),
    source: "codex-human",
    sentinel: "keep-user-report"
  }) + "\n";
  const markdownSentinel = "# keep-user-report\n\nDo not overwrite this human report.\n";
  writeFileSync(existingReportPath, jsonSentinel);
  writeFileSync(existingMarkdownPath, markdownSentinel);
  const preserveRun = prepareOnly(existing);
  assert.equal(preserveRun.status, 0, `preserve run should succeed:\n${preserveRun.stderr}`);
  assert.equal(readFileSync(existingReportPath, "utf8"), jsonSentinel, "today loop must preserve the human JSON report");
  assert.equal(readFileSync(existingMarkdownPath, "utf8"), markdownSentinel, "today loop must preserve the human Markdown report");

  const pkg = JSON.parse(readFileSync(join(sourceRoot, "package.json"), "utf8"));
  assert.equal(pkg.scripts["report:human"], "node scripts/today.mjs --prepare-only", "report:human must share today's safe path");

  await occupiedPortFallback();

  console.log("check-today: zero, passive-only, receipt-only, mixed, preservation, and occupied-port fallback passed");
} finally {
  for (const fixture of fixtures) {
    if (existsSync(fixture)) rmSync(fixture, { recursive: true, force: true });
  }
}
