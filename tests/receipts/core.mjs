import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFile, chmod, mkdir, readFile, readdir, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_ARTIFACT_BYTES, observeArtifact } from "../../src/receipts/artifacts.mjs";
import { executeCli } from "../../src/receipts/cli.mjs";
import { buildReceipt, validateReceipt } from "../../src/receipts/contract.mjs";
import { buildReport, renderMarkdown, validateReport, writeReport } from "../../src/receipts/report.mjs";
import { appendReceipt, auditLedger, auditParentGraph, defaultLedgerRoot, ledgerPaths, readReceipts, recoverLedger } from "../../src/receipts/store.mjs";


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = resolve(ROOT, ".tmp-tests");
const BIN = resolve(ROOT, "bin/daybook-receipt.mjs");
const T0 = "2026-07-15T07:55:00.000Z";
const T1 = "2026-07-15T08:00:00.000Z";
const T2 = "2026-07-15T08:05:00.000Z";
const T3 = "2026-07-16T08:05:00.000Z";
const tests = [];
const metrics = { falseHandoffs: 0, falseDisagreements: 0 };

function test(name, fn) {
  tests.push({ name, fn });
}

async function workspace(name) {
  const path = resolve(TMP, name);
  await mkdir(path, { recursive: true });
  return path;
}

async function artifact(root, name, content = "synthetic\n", encoding = "utf8") {
  const path = resolve(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, encoding);
  return path;
}

async function cli(root, args, now = T1, context = {}) {
  return executeCli(args, { cwd: root, now, ...context });
}

async function rejectCode(promise, code) {
  await assert.rejects(promise, (error) => error.code === code);
}

async function verifiedCase(name = "case-a", options = {}) {
  const root = await workspace(name);
  await artifact(root, "HANDOFF_A.md", "# Synthetic handoff\n\nStable bytes.\n");
  const parent = await cli(root, [
    "handoff", "--from", "codex", "--to", "claude_code", "--project", "receipt-demo",
    "--artifact", "HANDOFF_A.md", "--artifact-id", "deliverables/parser",
    "--summary", "Synthetic parser handoff", "--operation-id", "op_case_parent_0001"
  ], T1);
  const child = await cli(root, [
    "respond", "--agent", "claude_code", "--parent", parent.eventId,
    "--artifact", "HANDOFF_A.md", "--artifact-id", "deliverables/parser",
    "--stance", "accept", "--summary", "Artifact hash verified", "--operation-id", "op_case_child_0001"
  ], T2);
  const report = await buildReport(root, options);
  return { root, parent, child, report };
}

function activityInput(operationId, summary = "Synthetic activity", occurredAt = T1) {
  return {
    operationId,
    sourceAgent: "codex",
    targetAgent: null,
    project: "recovery-demo",
    eventType: "activity",
    artifactRefs: [],
    parentEventId: null,
    relationType: "unknown",
    stance: "unknown",
    summary,
    result: { status: "unknown", exitCode: null },
    occurredAt
  };
}

function graphNode(id, parentEventId, index = 0, overrides = {}) {
  const sourceAgent = index % 2 === 0 ? "codex" : "claude_code";
  const targetAgent = sourceAgent === "codex" ? "claude_code" : "codex";
  const when = new Date(Date.parse(T1) + index * 60_000).toISOString();
  return { eventId: id, parentEventId, sourceAgent, targetAgent, project: "graph-demo", occurredAt: when, recordedAt: when, ...overrides };
}

function spawnCli(cwd, args) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => done({ status, stdout, stderr, json: JSON.parse(status === 0 ? stdout : stderr) }));
  });
}

test("receipt and report schemas declare formal v2 versions and required fields", async () => {
  const receiptSchema = JSON.parse(await readFile(resolve(ROOT, "schema/daybook-receipt.schema.json"), "utf8"));
  const reportSchema = JSON.parse(await readFile(resolve(ROOT, "schema/daybook-report.schema.json"), "utf8"));
  assert.equal(receiptSchema.properties.schemaVersion.const, "2.1.0");
  assert.ok(receiptSchema.required.includes("operationId"));
  assert.equal(reportSchema.properties.schemaVersion.const, "2.1.0-report");
  assert.deepEqual(reportSchema.$defs.relation.properties.label.enum, ["receipt-verified handoff", "explicit declared disagreement", "shared activity", "unknown / unverified"]);
});

test("runtime receipt and report validation accept generated Case A", async () => {
  const { root, report } = await verifiedCase("schema-runtime");
  (await readReceipts(defaultLedgerRoot(root))).forEach(validateReceipt);
  assert.equal(validateReport(report), report);
});

test("runtime receipt validation rejects extra fields, forged evidence and hash algorithms", async () => {
  const { root } = await verifiedCase("schema-negative");
  const receipt = (await readReceipts(defaultLedgerRoot(root)))[0];
  assert.throws(() => validateReceipt({ ...receipt, unsupportedClaim: "collaboration" }), (error) => error.code === "SCHEMA_FIELDS");
  assert.throws(() => validateReceipt({ ...receipt, evidenceLevel: { ...receipt.evidenceLevel, identity: "observed" } }), (error) => error.code === "EVIDENCE_MISMATCH");
  assert.throws(() => validateReceipt({ ...receipt, sourceHash: receipt.sourceHash.replace("sha256:", "sha1:") }), (error) => error.code === "SCHEMA_HASH");
});

test("Case A is receipt-verified with declared unauthenticated identity", async () => {
  const { root, parent, child, report } = await verifiedCase("case-a");
  const relation = report.relations[0];
  assert.equal(relation.label, "receipt-verified handoff");
  assert.equal(relation.parentEventId, parent.eventId);
  assert.equal(relation.childEventId, child.eventId);
  assert.equal(relation.verification.identity, "declared");
  assert.equal(relation.verification.identityAuthenticated, false);
  assert.equal(relation.verification.receiptChain, "verified");
  assert.equal(relation.verification.artifactBytes, "verified");
  assert.ok(relation.evidence.artifacts.every((entry) => entry.status === "verified"));
  assert.doesNotMatch(`${JSON.stringify(report)}${await readFile(ledgerPaths(defaultLedgerRoot(root)).events, "utf8")}`, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("Case B is neutral shared activity without directional fields", async () => {
  const root = await workspace("case-b");
  await artifact(root, "codex.txt", "codex bytes\n");
  await artifact(root, "claude.txt", "claude bytes\n");
  await cli(root, ["record", "--agent", "codex", "--project", "parallel-demo", "--artifact", "codex.txt", "--summary", "Independent profiling", "--operation-id", "op_parallel_codex_0001"], T1);
  await cli(root, ["record", "--agent", "claude_code", "--project", "parallel-demo", "--artifact", "claude.txt", "--summary", "Independent review", "--operation-id", "op_parallel_claude_0001"], T2);
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "shared activity");
  for (const key of ["fromAgent", "toAgent", "sourceAgent", "targetAgent"]) assert.equal(Object.hasOwn(relation, key), false);
  assert.deepEqual(relation.participants.map((entry) => entry.agent), ["claude_code", "codex"]);
  metrics.falseHandoffs += relation.label === "receipt-verified handoff" ? 1 : 0;
  metrics.falseDisagreements += relation.label === "explicit declared disagreement" ? 1 : 0;
});

test("Case C requires explicit declared disagreement and states no correctness", async () => {
  const root = await workspace("case-c");
  await artifact(root, "BASE.md", "Use SQLite.\n");
  await artifact(root, "ALT.md", "Use JSONL.\n");
  const parent = await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "decision-demo", "--artifact", "BASE.md", "--artifact-id", "proposal/base", "--summary", "SQLite proposal", "--operation-id", "op_disagree_parent_0001"], T1);
  await cli(root, ["respond", "--agent", "claude_code", "--parent", parent.eventId, "--artifact", "ALT.md", "--artifact-id", "proposal/alternative", "--stance", "disagree", "--summary", "Prefer JSONL to avoid database setup", "--operation-id", "op_disagree_child_0001"], T2);
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "explicit declared disagreement");
  assert.equal(relation.evidenceLevel.relation, "declared");
  assert.equal(relation.verification.identityAuthenticated, false);
  assert.doesNotMatch(renderMarkdown(await buildReport(root)), /proves (which|either|one).*correct/i);
});

test("implicit or unknown stance never creates disagreement", async () => {
  const root = await workspace("case-c-unknown");
  await artifact(root, "BASE.md", "base\n");
  const parent = await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "unknown-demo", "--artifact", "BASE.md", "--summary", "Base proposal", "--operation-id", "op_unknown_parent_0001"], T1);
  await cli(root, ["respond", "--agent", "claude_code", "--parent", parent.eventId, "--stance", "unknown", "--summary", "No explicit stance is available", "--operation-id", "op_unknown_child_0001"], T2);
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  metrics.falseDisagreements += relation.label === "explicit declared disagreement" ? 1 : 0;
});

test("Case D changed bytes revoke receipt verification", async () => {
  const { root } = await verifiedCase("case-d-changed");
  await artifact(root, "HANDOFF_A.md", "changed bytes\n");
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  assert.match(relation.evidence.unknown.join(" "), /artifact bytes changed.*evidence stale/);
  metrics.falseHandoffs += relation.label === "receipt-verified handoff" ? 1 : 0;
});

test("Case D missing artifact revokes receipt verification", async () => {
  const { root } = await verifiedCase("case-d-missing");
  await unlink(resolve(root, "HANDOFF_A.md"));
  const relation = (await buildReport(root)).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  assert.match(relation.evidence.unknown.join(" "), /artifact missing.*evidence stale/);
});

test("stale alternative artifact downgrades declared disagreement", async () => {
  const root = await workspace("disagreement-stale");
  await artifact(root, "BASE.md", "base\n");
  await artifact(root, "ALT.md", "alternative\n");
  const parent = await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "decision-demo", "--artifact", "BASE.md", "--summary", "Base decision", "--operation-id", "op_stale_parent_0001"], T1);
  await cli(root, ["respond", "--agent", "claude_code", "--parent", parent.eventId, "--artifact", "ALT.md", "--stance", "disagree", "--summary", "Alternative is safer for recovery", "--operation-id", "op_stale_child_0001"], T2);
  await artifact(root, "ALT.md", "tampered alternative\n");
  assert.equal((await buildReport(root)).relations[0].label, "unknown / unverified");
});

test("disagreement without an explicit reason is rejected before append", async () => {
  const root = await workspace("disagreement-reason");
  await artifact(root, "BASE.md", "base\n");
  const parent = await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "decision-demo", "--artifact", "BASE.md", "--summary", "Base decision", "--operation-id", "op_reason_parent_0001"], T1);
  await rejectCode(cli(root, ["respond", "--agent", "claude_code", "--parent", parent.eventId, "--stance", "disagree", "--summary", "no", "--operation-id", "op_reason_child_0001"], T2), "DISAGREEMENT_REASON_REQUIRED");
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 1);
});

test("cross-project child chain is unknown with project mismatch", async () => {
  const parent = graphNode("parent", null, 0);
  const child = graphNode("child", "parent", 1, { project: "other-project" });
  assert.ok(auditParentGraph([parent, child]).some((entry) => entry.code === "PROJECT_MISMATCH"));
});

test("response predating offer is unknown by graph audit", async () => {
  const parent = graphNode("parent", null, 1);
  const child = graphNode("child", "parent", 0, { sourceAgent: "claude_code", targetAgent: "codex" });
  assert.ok(auditParentGraph([parent, child]).some((entry) => entry.code === "OCCURRED_AT_REVERSED"));
});

test("recordedAt reversal is audited independently from declared occurredAt", async () => {
  const parent = graphNode("parent", null, 0);
  const child = graphNode("child", "parent", 1, { recordedAt: T0 });
  assert.ok(auditParentGraph([parent, child]).some((entry) => entry.code === "RECORDED_AT_REVERSED"));
});

test("same operationId retry is duplicate without append", async () => {
  const root = await workspace("idem-retry");
  const args = ["record", "--agent", "codex", "--project", "idem-demo", "--summary", "One logical operation", "--operation-id", "op_retry_same_0001"];
  assert.equal((await cli(root, args, T1)).status, "recorded");
  assert.equal((await cli(root, args, T2)).status, "duplicate");
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 1);
});

test("same operationId with changed logical content is conflict", async () => {
  const root = await workspace("idem-conflict");
  await cli(root, ["record", "--agent", "codex", "--project", "idem-demo", "--summary", "First content", "--operation-id", "op_retry_conflict_0001"], T1);
  await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "idem-demo", "--summary", "Changed content", "--operation-id", "op_retry_conflict_0001"], T2), "OPERATION_CONFLICT");
});

test("different operationId values preserve identical same-day events", async () => {
  const root = await workspace("idem-same-day");
  for (const op of ["op_repeat_day_0001", "op_repeat_day_0002"]) {
    assert.equal((await cli(root, ["record", "--agent", "codex", "--project", "repeat-demo", "--summary", "Same declared activity", "--operation-id", op], T1)).status, "recorded");
  }
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 2);
});

test("different operationId values preserve identical events across days", async () => {
  const root = await workspace("idem-next-day");
  await cli(root, ["record", "--agent", "codex", "--project", "repeat-demo", "--summary", "Daily repeated activity", "--operation-id", "op_repeat_next_0001"], T1);
  await cli(root, ["record", "--agent", "codex", "--project", "repeat-demo", "--summary", "Daily repeated activity", "--operation-id", "op_repeat_next_0002"], T3);
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 2);
});

test("invalid operationId is rejected before append", async () => {
  const root = await workspace("idem-invalid");
  await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "idem-demo", "--summary", "Invalid operation", "--operation-id", "private words"], T1), "OPERATION_ID_INVALID");
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 0);
});

test("missing operationId is auto-generated and returned", async () => {
  const root = await workspace("idem-auto");
  const result = await cli(root, ["record", "--agent", "codex", "--project", "idem-demo", "--summary", "Automatic operation identity"], T1);
  assert.match(result.operationId, /^op_[A-Za-z0-9._-]{8,64}$/);
  assert.equal((await auditLedger(defaultLedgerRoot(root))).lastOperationId, result.operationId);
});

test("two processes with same operationId yield one receipt and one duplicate", async () => {
  const root = await workspace("concurrent-same");
  const ledger = resolve(root, "shared-ledger");
  const args = ["record", "--agent", "codex", "--project", "concurrency-demo", "--summary", "Concurrent same operation", "--operation-id", "op_concurrent_same_0001", "--ledger-root", ledger];
  const results = await Promise.all([spawnCli(root, args), spawnCli(root, args)]);
  assert.deepEqual(results.map((entry) => entry.status), [0, 0]);
  assert.deepEqual(results.map((entry) => entry.json.status).sort(), ["duplicate", "recorded"]);
  assert.equal((await readReceipts(ledger)).length, 1);
});

test("two processes with different operationId values append two valid frames", async () => {
  const root = await workspace("concurrent-different");
  const ledger = resolve(root, "shared-ledger");
  const base = ["record", "--agent", "codex", "--project", "concurrency-demo", "--summary", "Concurrent distinct operation", "--ledger-root", ledger];
  const results = await Promise.all([
    spawnCli(root, [...base, "--operation-id", "op_concurrent_diff_0001"]),
    spawnCli(root, [...base, "--operation-id", "op_concurrent_diff_0002"])
  ]);
  assert.deepEqual(results.map((entry) => entry.json.status), ["recorded", "recorded"]);
  assert.equal((await readReceipts(ledger)).length, 2);
  assert.equal((await auditLedger(ledger)).appendOnlyChain, true);
});

test("stale dead-owner lock is preserved then recovered", async () => {
  const root = await workspace("stale-lock");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["init"]);
  await writeFile(ledgerPaths(ledger).lock, `${JSON.stringify({ pid: 999999, createdAt: "2000-01-01T00:00:00.000Z", operationId: "op_stale_lock_0001", token: "synthetic" })}\n`);
  assert.equal((await cli(root, ["record", "--agent", "codex", "--project", "lock-demo", "--summary", "Recover dead writer lock", "--operation-id", "op_after_stale_0001"])).status, "recorded");
  assert.ok((await readdir(resolve(ledgerPaths(ledger).recovery, "locks"))).some((name) => name.startsWith("write-lock-stale-")));
});

test("live owner lock is never blindly removed", async () => {
  const root = await workspace("active-lock");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["init"]);
  await writeFile(ledgerPaths(ledger).lock, `${JSON.stringify({ pid: process.pid, createdAt: "2000-01-01T00:00:00.000Z", operationId: "op_active_lock_0001", token: "synthetic" })}\n`);
  await rejectCode(appendReceipt(ledger, activityInput("op_active_append_0001"), { recordedAt: T1, lockAttempts: 2, lockRetryMs: 1 }), "LEDGER_BUSY");
  assert.ok((await stat(ledgerPaths(ledger).lock)).isFile());
  await unlink(ledgerPaths(ledger).lock);
});

test("crash after journal is recoverable without inventing a receipt", async () => {
  const root = await workspace("crash-after-journal");
  const ledger = defaultLedgerRoot(root);
  await rejectCode(appendReceipt(ledger, activityInput("op_crash_journal_0001"), { recordedAt: T1, simulateCrashAt: "after-journal" }), "SIMULATED_CRASH");
  const recovered = await recoverLedger(ledger, { operationId: "op_recover_journal_0001" });
  assert.equal(recovered.journal.status, "not-committed");
  assert.equal(recovered.receipts, 0);
  assert.equal(recovered.audit.status, "passed");
});

test("crash after append recovers committed receipt and operationId", async () => {
  const root = await workspace("crash-after-append");
  const ledger = defaultLedgerRoot(root);
  await rejectCode(appendReceipt(ledger, activityInput("op_crash_append_0001"), { recordedAt: T1, simulateCrashAt: "after-append" }), "SIMULATED_CRASH");
  assert.equal((await auditLedger(ledger)).pendingJournal, true);
  const recovered = await recoverLedger(ledger, { operationId: "op_recover_append_0001" });
  assert.equal(recovered.journal.status, "committed-before-output");
  assert.equal(recovered.receipts, 1);
  assert.equal(recovered.audit.lastOperationId, "op_crash_append_0001");
});

test("half-line ledger tail is backed up and truncated to last complete receipt", async () => {
  const root = await workspace("half-tail");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["record", "--agent", "codex", "--project", "recovery-demo", "--summary", "Valid receipt before crash", "--operation-id", "op_tail_valid_0001"]);
  await appendFile(ledgerPaths(ledger).events, "{\"partial\":");
  await rejectCode(readReceipts(ledger), "LEDGER_TAIL_INCOMPLETE");
  const recovered = await recoverLedger(ledger, { operationId: "op_recover_tail_0001" });
  assert.equal(recovered.tailRecovered, true);
  assert.match(recovered.backup, /^recovery:\/\/events-tail-corruption-/);
  assert.equal((await readReceipts(ledger)).length, 1);
});

test("middle ledger corruption is preserved and never rewritten", async () => {
  const root = await workspace("middle-corruption");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["record", "--agent", "codex", "--project", "recovery-demo", "--summary", "First valid receipt", "--operation-id", "op_middle_first_0001"]);
  await cli(root, ["record", "--agent", "claude_code", "--project", "recovery-demo", "--summary", "Second valid receipt", "--operation-id", "op_middle_second_0001"], T2);
  const original = await readFile(ledgerPaths(ledger).events, "utf8");
  const [first, second] = original.trimEnd().split("\n");
  const damaged = `${first}\n{bad-json}\n${second}\n`;
  await writeFile(ledgerPaths(ledger).events, damaged);
  await rejectCode(recoverLedger(ledger, { operationId: "op_recover_middle_0001" }), "RECOVERY_MIDDLE_CORRUPTION");
  assert.equal(await readFile(ledgerPaths(ledger).events, "utf8"), damaged);
  assert.ok((await readdir(ledgerPaths(ledger).recovery)).some((name) => name.startsWith("events-middle-corruption-")));
});

test("manual receipt edit is detected by canonical source hash", async () => {
  const root = await workspace("manual-edit");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["record", "--agent", "codex", "--project", "tamper-demo", "--summary", "Original summary", "--operation-id", "op_tamper_record_0001"]);
  const receipt = JSON.parse((await readFile(ledgerPaths(ledger).events, "utf8")).trim());
  receipt.summary = "Edited summary";
  await writeFile(ledgerPaths(ledger).events, `${JSON.stringify(receipt)}\n`);
  await rejectCode(auditLedger(ledger), "RECEIPT_HASH_MISMATCH");
});

test("eventId reuse edit is rejected before it can become a second event", async () => {
  const root = await workspace("event-id-reuse");
  const ledger = defaultLedgerRoot(root);
  await cli(root, ["record", "--agent", "codex", "--project", "tamper-demo", "--summary", "First event", "--operation-id", "op_event_first_0001"], T1);
  await cli(root, ["record", "--agent", "claude_code", "--project", "tamper-demo", "--summary", "Second event", "--operation-id", "op_event_second_0001"], T2);
  const receipts = (await readFile(ledgerPaths(ledger).events, "utf8")).trimEnd().split("\n").map(JSON.parse);
  receipts[1].eventId = receipts[0].eventId;
  await writeFile(ledgerPaths(ledger).events, `${receipts.map(JSON.stringify).join("\n")}\n`);
  await assert.rejects(() => auditLedger(ledger), (error) => ["RECEIPT_HASH_MISMATCH", "EVENT_HASH_MISMATCH", "DUPLICATE_EVENT"].includes(error.code));
});

test("unknown parent is a graph issue", async () => {
  assert.ok(auditParentGraph([graphNode("child", "missing", 1)]).some((entry) => entry.code === "UNKNOWN_PARENT"));
});

test("future parent is a graph issue", async () => {
  const child = graphNode("child", "parent", 1);
  const parent = graphNode("parent", null, 0, { sourceAgent: "claude_code", targetAgent: "codex" });
  assert.ok(auditParentGraph([child, parent]).some((entry) => entry.code === "FUTURE_PARENT"));
});

test("self-parent is rejected", async () => {
  assert.ok(auditParentGraph([graphNode("self", "self", 0)]).some((entry) => entry.code === "SELF_PARENT"));
});

test("two-node parent cycle is detected", async () => {
  const a = graphNode("a", "b", 0);
  const b = graphNode("b", "a", 1);
  assert.ok(auditParentGraph([a, b]).some((entry) => entry.code === "PARENT_CYCLE"));
});

test("longer parent cycle is detected", async () => {
  const nodes = [graphNode("a", "c", 0), graphNode("b", "a", 1), graphNode("c", "b", 2)];
  assert.ok(auditParentGraph(nodes).some((entry) => entry.code === "PARENT_CYCLE"));
});

test("valid long parent chain stays within depth limit", async () => {
  const nodes = Array.from({ length: 20 }, (_, index) => graphNode(`n${index}`, index ? `n${index - 1}` : null, index));
  assert.deepEqual(auditParentGraph(nodes), []);
});

test("parent chain beyond configured depth is rejected", async () => {
  const nodes = Array.from({ length: 6 }, (_, index) => graphNode(`n${index}`, index ? `n${index - 1}` : null, index));
  assert.ok(auditParentGraph(nodes, { maxDepth: 3 }).some((entry) => entry.code === "PARENT_DEPTH_EXCEEDED"));
});

test("explicit shared ledger joins two isolated artifact roots", async () => {
  const host = await workspace("two-worktrees");
  const codexRoot = resolve(host, "worktree-codex");
  const claudeRoot = resolve(host, "worktree-claude");
  const ledger = resolve(host, "shared-ledger");
  await artifact(codexRoot, "dist/HANDOFF.md", "identical cross-worktree bytes\n");
  await artifact(claudeRoot, "received/HANDOFF.md", "identical cross-worktree bytes\n");
  const parentProcess = await spawnCli(codexRoot, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "shared-repo", "--artifact", "dist/HANDOFF.md", "--artifact-id", "build/handoff", "--artifact-root-id", "codex-worktree", "--ledger-root", ledger, "--summary", "Cross-worktree offer", "--operation-id", "op_worktree_parent_0001", "--occurred-at", T1]);
  assert.equal(parentProcess.status, 0, parentProcess.stderr);
  const childProcess = await spawnCli(claudeRoot, ["respond", "--agent", "claude_code", "--parent", parentProcess.json.eventId, "--artifact", "received/HANDOFF.md", "--artifact-id", "build/handoff", "--artifact-root-id", "claude-worktree", "--ledger-root", ledger, "--stance", "accept", "--summary", "Cross-worktree bytes verified", "--operation-id", "op_worktree_child_0001", "--occurred-at", T2]);
  assert.equal(childProcess.status, 0, childProcess.stderr);
  const report = await buildReport(codexRoot, { ledgerRoot: ledger });
  assert.equal(report.relations[0].label, "receipt-verified handoff");
  assert.equal((await readReceipts(ledger)).length, 2);
  await assert.rejects(() => stat(resolve(codexRoot, ".daybook")));
  await assert.rejects(() => stat(resolve(claudeRoot, ".daybook")));
  assert.doesNotMatch(JSON.stringify(report), new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("same artifact identity with different worktree bytes is unverified", async () => {
  const host = await workspace("two-worktrees-mismatch");
  const codexRoot = resolve(host, "worktree-codex");
  const claudeRoot = resolve(host, "worktree-claude");
  const ledger = resolve(host, "shared-ledger");
  await artifact(codexRoot, "output.bin", "parent bytes\n");
  await artifact(claudeRoot, "input.bin", "child bytes differ\n");
  const parent = await cli(codexRoot, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "shared-repo", "--artifact", "output.bin", "--artifact-id", "build/binary", "--artifact-root-id", "codex-worktree", "--ledger-root", ledger, "--summary", "Cross-worktree offer", "--operation-id", "op_mismatch_parent_0001"], T1);
  await cli(claudeRoot, ["respond", "--agent", "claude_code", "--parent", parent.eventId, "--artifact", "input.bin", "--artifact-id", "build/binary", "--artifact-root-id", "claude-worktree", "--ledger-root", ledger, "--stance", "accept", "--summary", "Different bytes observed", "--operation-id", "op_mismatch_child_0001"], T2);
  const relation = (await buildReport(codexRoot, { ledgerRoot: ledger })).relations[0];
  assert.equal(relation.label, "unknown / unverified");
  assert.match(relation.evidence.unknown.join(" "), /artifact identity\/hash mismatch/);
});

test("Git linked worktrees resolve one common ledger without a repository commit", async () => {
  const host = await workspace("git-common-worktrees");
  const bare = resolve(host, "shared-repository.git");
  const codexRoot = resolve(host, "worktree-codex");
  const claudeRoot = resolve(host, "worktree-claude");
  for (const args of [["init", "--bare", bare], ["--git-dir", bare, "worktree", "add", "--orphan", "-b", "codex", codexRoot], ["--git-dir", bare, "worktree", "add", "--orphan", "-b", "claude", claudeRoot]]) {
    const result = spawnSync("git", args, { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  await artifact(codexRoot, "handoff.dat", "git-common bytes\n");
  await artifact(claudeRoot, "received.dat", "git-common bytes\n");
  const parent = await spawnCli(codexRoot, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "git-common-demo", "--artifact", "handoff.dat", "--artifact-id", "handoff/common", "--artifact-root-id", "codex-worktree", "--git-common-ledger", "--summary", "Git common offer", "--operation-id", "op_git_common_parent_0001", "--occurred-at", T1]);
  assert.equal(parent.status, 0, parent.stderr);
  const child = await spawnCli(claudeRoot, ["respond", "--agent", "claude_code", "--parent", parent.json.eventId, "--artifact", "received.dat", "--artifact-id", "handoff/common", "--artifact-root-id", "claude-worktree", "--git-common-ledger", "--stance", "accept", "--summary", "Git common bytes verified", "--operation-id", "op_git_common_child_0001", "--occurred-at", T2]);
  assert.equal(child.status, 0, child.stderr);
  const ledger = resolve(bare, "daybook-receipts");
  assert.equal((await buildReport(codexRoot, { ledgerRoot: ledger })).relations[0].label, "receipt-verified handoff");
  assert.equal((await readReceipts(ledger)).length, 2);
});

test("last rejects multiple pending offers instead of choosing silently", async () => {
  const root = await workspace("last-ambiguous");
  await artifact(root, "A.md", "a\n");
  await artifact(root, "B.md", "b\n");
  await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "project-a", "--artifact", "A.md", "--summary", "First pending offer", "--operation-id", "op_last_first_0001"], T1);
  await cli(root, ["handoff", "--from", "codex", "--to", "claude_code", "--project", "project-b", "--artifact", "B.md", "--summary", "Second pending offer", "--operation-id", "op_last_second_0001"], T2);
  await rejectCode(cli(root, ["respond", "--agent", "claude_code", "--parent", "last", "--stance", "unknown", "--summary", "Ambiguous response rejected", "--operation-id", "op_last_child_0001"], T3), "AMBIGUOUS_PARENT");
});

test("sensitive names are rejected before existence or readability checks", async () => {
  const names = [".npmrc", ".netrc", ".pypirc", ".docker/config.json", "client.pem", "CLIENT.KEY", "id_rsa", "credentials", "Cookies", ".env.local", ".config/gcloud/application_default_credentials.json", ".azure/accessTokens.json", ".kube/config", "nested/.AWS/credentials"];
  for (const [index, name] of names.entries()) {
    const root = await workspace(`privacy-name-${index}`);
    if (index % 2) {
      const path = await artifact(root, name, "SYNTHETIC_CANARY\n");
      await chmod(path, 0o000);
    }
    await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "privacy-demo", "--artifact", name, "--summary", "Synthetic privacy rejection"], T1), "PRIVACY_REJECTED");
    assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 0);
  }
});

test("credential-shaped summary is rejected without a receipt", async () => {
  const root = await workspace("privacy-summary");
  await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "privacy-demo", "--summary", `Synthetic sk-${"A".repeat(16)}`], T1), "PRIVACY_REJECTED");
  assert.equal((await readReceipts(defaultLedgerRoot(root))).length, 0);
});

test("binary artifact is stream-hashed without body capture", async () => {
  const root = await workspace("binary");
  const body = Buffer.from([0, 255, 1, 2, 3, 10, 0, 128]);
  await artifact(root, "output.bin", body);
  await cli(root, ["record", "--agent", "codex", "--project", "binary-demo", "--artifact", "output.bin", "--summary", "Synthetic binary output", "--operation-id", "op_binary_record_0001"]);
  const receipt = (await readReceipts(defaultLedgerRoot(root)))[0];
  assert.equal(receipt.artifactRefs[0].sizeBytes, body.length);
  const serialized = `${await readFile(ledgerPaths(defaultLedgerRoot(root)).events, "utf8")}${JSON.stringify(await buildReport(root))}`;
  assert.equal(serialized.includes(body.toString("latin1")), false);
  assert.equal(receipt.privacy.artifactBodyCaptured, false);
});

test("symlink artifact is rejected before open", async () => {
  const root = await workspace("symlink");
  const outside = resolve(TMP, "outside-synthetic.txt");
  await writeFile(outside, "outside\n");
  await symlink(outside, resolve(root, "escape.txt"));
  await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "privacy-demo", "--artifact", "escape.txt", "--summary", "Reject symlink escape"], T1), "SYMLINK_REJECTED");
});

test("oversized artifact is rejected before hash completion", async () => {
  const root = await workspace("oversized");
  const path = await artifact(root, "large.bin", "x");
  await truncate(path, MAX_ARTIFACT_BYTES + 1);
  await rejectCode(cli(root, ["record", "--agent", "codex", "--project", "privacy-demo", "--artifact", "large.bin", "--summary", "Reject oversized file"], T1), "ARTIFACT_TOO_LARGE");
});

test("Windows absolute and parent paths are rejected; safe separators normalize", async () => {
  const root = await workspace("windows-paths");
  await artifact(root, "nested/safe.txt", "safe\n");
  await rejectCode(observeArtifact(root, "C:\\Users\\private\\file.txt"), "PATH_ESCAPE");
  await rejectCode(observeArtifact(root, "..\\outside.txt"), "PATH_ESCAPE");
  const observed = await observeArtifact(root, "nested\\safe.txt", T1);
  assert.equal(observed.relativePath, "nested/safe.txt");
});

test("report and receipts redact absolute roots and private registry stays local", async () => {
  const { root } = await verifiedCase("path-redaction");
  const ledger = defaultLedgerRoot(root);
  const publicText = `${await readFile(ledgerPaths(ledger).events, "utf8")}${(await writeReport(root)).json}${(await writeReport(root)).markdown}`;
  assert.equal(publicText.includes(root), false);
  assert.equal((await readFile(ledgerPaths(ledger).artifactRoots, "utf8")).includes(root), true);
  assert.match(await readFile(ledgerPaths(ledger).ignore, "utf8"), /^\*$/m);
});

test("report JSON and Markdown are deterministic", async () => {
  const { root } = await verifiedCase("deterministic");
  const first = await writeReport(root);
  const second = await writeReport(root);
  assert.equal(first.json, second.json);
  assert.equal(first.markdown, second.markdown);
});

test("zero-data and small-data preserve unknown", async () => {
  const empty = await workspace("zero-data");
  const zero = await buildReport(empty);
  assert.equal(zero.receiptCount, 0);
  assert.equal(zero.relationCount, 0);
  const small = await workspace("small-data");
  await cli(small, ["record", "--agent", "codex", "--project", "small-demo", "--summary", "One receipt only", "--operation-id", "op_small_record_0001"]);
  assert.equal((await buildReport(small)).relations[0].label, "unknown / unverified");
});

test("CLI help and version expose the formal receipt contract", async () => {
  const help = await cli(await workspace("cli-help"), ["--help"]);
  const version = await cli(await workspace("cli-version"), ["--version"]);
  assert.match(help.text, /--ledger-root/);
  assert.match(help.text, /recover/);
  assert.equal(version.version, "2.1.0");
});

test("implementation has zero runtime dependencies and no network or private-log reader", async () => {
  const pkg = JSON.parse(await readFile(resolve(ROOT, "package.json"), "utf8"));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  const sourceNames = (await readdir(resolve(ROOT, "src"))).filter((name) => name.endsWith(".mjs"));
  const source = (await Promise.all(sourceNames.map((name) => readFile(resolve(ROOT, "src", name), "utf8")))).join("\n");
  assert.doesNotMatch(source, /process\.env|homedir\(|\.codex\/sessions|\.claude\/projects|hermes.*\.md|node:http|node:https|\bfetch\(|XMLHttpRequest|WebSocket/i);
});

test("legacy trust and relationship labels are absent from runtime output", async () => {
  const { report } = await verifiedCase("language-audit");
  const output = `${JSON.stringify(report)}${renderMarkdown(report)}`;
  assert.doesNotMatch(output, /proven handoff|proven relation|authenticated Agent|immutable ledger|tamper-proof/i);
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
      failures.push({ name: entry.name, code: error.code || null, message: error.message });
      console.log(`FAIL ${entry.name}: ${error.code || "ERROR"} ${error.message}`);
    }
  }
  console.log(JSON.stringify({ status: failures.length ? "failed" : "passed", tests: tests.length, passed, failed: failures.length, failures, ...metrics, externalCallsMade: false }, null, 2));
  if (failures.length) process.exitCode = 1;
} finally {
  await rm(TMP, { recursive: true, force: true });
}
