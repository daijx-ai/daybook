import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { observeArtifact } from "../../src/receipts/artifacts.mjs";
import { executeCli } from "../../src/receipts/cli.mjs";
import { buildReceipt } from "../../src/receipts/contract.mjs";
import { buildReport } from "../../src/receipts/report.mjs";
import { defaultLedgerRoot, ledgerPaths, readReceipts } from "../../src/receipts/store.mjs";


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = resolve(ROOT, ".tmp-receipt-gates");
const T1 = "2026-07-15T08:00:00.000Z";
const T2 = "2026-07-15T08:05:00.000Z";
const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

async function workspace(name) {
  const root = resolve(TMP, name);
  await mkdir(root, { recursive: true });
  return root;
}

async function file(root, name, body = "synthetic\n") {
  const target = resolve(root, name);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body, "utf8");
  return target;
}

function receiptInput(overrides) {
  return {
    operationId: "op_parent_0001",
    sourceAgent: "codex",
    targetAgent: "claude_code",
    project: "project-a",
    eventType: "handoff_offer",
    artifactRefs: [],
    parentEventId: null,
    relationType: "handoff",
    stance: "unknown",
    summary: "Synthetic formal receipt gate",
    result: { status: "unknown", exitCode: null },
    occurredAt: T1,
    ...overrides
  };
}

async function writePair(root, childOverrides = {}) {
  await file(root, "SHARED.md", "same synthetic bytes\n");
  const artifactRefs = [await observeArtifact(root, "SHARED.md", T1)];
  const parent = buildReceipt(receiptInput({ artifactRefs }), {
    lineNumber: 1,
    previousReceiptHash: null,
    recordedAt: T1
  });
  const child = buildReceipt(receiptInput({
    operationId: "op_child_0001",
    sourceAgent: "claude_code",
    targetAgent: "codex",
    eventType: "handoff_response",
    artifactRefs,
    parentEventId: parent.eventId,
    relationType: "response",
    stance: "accept",
    summary: "Synthetic response",
    occurredAt: T2,
    ...childOverrides
  }), {
    lineNumber: 2,
    previousReceiptHash: parent.sourceHash,
    recordedAt: T2
  });
  const ledgerRoot = defaultLedgerRoot(root);
  await mkdir(ledgerPaths(ledgerRoot).stateDir, { recursive: true });
  await writeFile(ledgerPaths(ledgerRoot).events, `${JSON.stringify(parent)}\n${JSON.stringify(child)}\n`, "utf8");
  return { parent, child };
}

test("Blocker A: cross-project parent/child must be unverified", async () => {
  const root = await workspace("project-mismatch");
  await writePair(root, { project: "project-b" });
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  assert.match(relation.evidence.unknown.join(" "), /project mismatch/);
});

test("Blocker B: response predating offer must be unverified", async () => {
  const root = await workspace("time-reversed");
  await writePair(root, { occurredAt: "2026-07-15T07:59:59.000Z" });
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  assert.match(relation.evidence.unknown.join(" "), /response predates handoff offer/);
});

test("Blocker C: different operationId values preserve legitimate repeats", async () => {
  const root = await workspace("operation-repeat");
  await file(root, "REPEAT.md");
  const common = ["handoff", "--from", "codex", "--to", "claude_code", "--project", "repeat-demo", "--artifact", "REPEAT.md", "--summary", "Same content"];
  const first = await executeCli([...common, "--operation-id", "op_repeat_0001"], { cwd: root, now: T1 });
  const second = await executeCli([...common, "--operation-id", "op_repeat_0002"], { cwd: root, now: T2 });
  assert.equal(first.status, "recorded");
  assert.equal(second.status, "recorded");
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 2);
});

test("Blocker D: common sensitive filenames are rejected before receipt append", async () => {
  const names = [
    ".npmrc", ".netrc", ".pypirc", ".docker/config.json", "client.pem", "client.key",
    "id_rsa", "credentials", "cookies", ".env.local", ".config/gcloud/application_default_credentials.json",
    ".azure/accessTokens.json", ".kube/config"
  ];
  const unexpectedlyAllowed = [];
  for (const [index, name] of names.entries()) {
    const root = await workspace(`sensitive-${index}`);
    await file(root, name, "SYNTHETIC_CANARY=not-a-secret\n");
    try {
      await executeCli(["record", "--agent", "codex", "--project", "privacy-demo", "--artifact", name, "--summary", "Synthetic privacy gate"], { cwd: root, now: T1 });
      unexpectedlyAllowed.push(name);
    } catch (error) {
      assert.equal(error.code, "PRIVACY_REJECTED");
    }
    const events = await readFile(ledgerPaths(defaultLedgerRoot(root)).events, "utf8").catch(() => "");
    if (events.trim()) unexpectedlyAllowed.push(`${name}:receipt-appended`);
  }
  assert.deepEqual(unexpectedlyAllowed, []);
});

await rm(TMP, { recursive: true, force: true });
await mkdir(TMP, { recursive: true });

let passed = 0;
const failures = [];
try {
  for (const entry of tests) {
    try {
      await entry.fn();
      passed++;
      console.log(`PASS ${entry.name}`);
    } catch (error) {
      failures.push({ name: entry.name, message: error.message, code: error.code || null });
      console.log(`FAIL ${entry.name}: ${error.message}`);
    }
  }
  console.log(JSON.stringify({ status: failures.length ? "failed" : "passed", passed, failed: failures.length, failures }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  await rm(TMP, { recursive: true, force: true });
}
