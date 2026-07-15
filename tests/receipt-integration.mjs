import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { EVENTS } from "../src/data.js";
import { buildDailyProjection, buildDailyReport } from "../src/projection.js";
import { buildHumanReport } from "../scripts/generate-human-report.mjs";
import { executeCli } from "../src/receipts/cli.mjs";
import { buildReport } from "../src/receipts/report.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMP = await mkdtemp(resolve(tmpdir(), "daybook-formal-replay-"));
const NOW = "2026-07-15T12:00:00.000Z";
let passed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    throw error;
  }
}

function passiveEvent(id, agent, overrides = {}) {
  return {
    schemaVersion: "1.0",
    eventId: id,
    idempotencyKey: `${agent}:2026-07-15:${id}`,
    traceId: `trace-${id}`,
    date: "2026-07-15",
    sourceAgent: agent,
    sourceInstance: "activity-import",
    workspace: "formal-integration",
    relationshipEvidence: "none",
    eventType: "task_update",
    occurredAt: "2026-07-15T20:00:00+08:00",
    observedAt: "2026-07-15T20:00:05+08:00",
    state: "observed",
    payload: { title: "formal-integration", summary: `${agent} activity`, project: "formal-integration", status: "unknown", stance: "" },
    privacy: { containsSecret: false, redactionStatus: "clean" },
    sourceIds: [],
    ...overrides
  };
}

async function loadFixture(name) {
  return JSON.parse(await readFile(resolve(ROOT, `fixtures/receipt-replay/${name}.json`), "utf8"));
}

async function replaySameDirectory(fixture) {
  const root = resolve(TEMP, "pilot-a");
  await mkdir(root, { recursive: true });
  await writeFile(resolve(root, fixture.artifact), fixture.artifactContent);
  const parent = await executeCli([
    "handoff", "--from", fixture.sourceAgent, "--to", fixture.targetAgent,
    "--project", fixture.project, "--artifact", fixture.artifact,
    "--artifact-id", fixture.artifactId, "--summary", fixture.offerSummary,
    "--operation-id", "op_formal_replay_a_offer"
  ], { cwd: root, now: NOW });
  await executeCli([
    "respond", "--agent", fixture.targetAgent, "--parent", parent.eventId,
    "--artifact", fixture.artifact, "--artifact-id", fixture.artifactId,
    "--stance", "accept", "--summary", fixture.responseSummary,
    "--operation-id", "op_formal_replay_a_response"
  ], { cwd: root, now: "2026-07-15T12:05:00.000Z" });
  return buildReport(root);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function replayLinkedWorktrees(fixture) {
  const repository = resolve(TEMP, "pilot-b-repository");
  const worktreeA = resolve(TEMP, "pilot-b-a");
  const worktreeB = resolve(TEMP, "pilot-b-b");
  await mkdir(repository, { recursive: true });
  git(repository, "init", "-b", "main");
  git(repository, "config", "user.name", "Synthetic Pilot");
  git(repository, "config", "user.email", "synthetic@example.invalid");
  await writeFile(resolve(repository, "README.md"), "synthetic linked worktree fixture\n");
  git(repository, "add", "README.md");
  git(repository, "commit", "-m", "synthetic seed");
  git(repository, "worktree", "add", "-b", "pilot-a", worktreeA);
  git(repository, "worktree", "add", "-b", "pilot-b", worktreeB);
  assert.equal(git(worktreeA, "rev-parse", "--git-common-dir"), git(worktreeB, "rev-parse", "--git-common-dir"));
  await writeFile(resolve(worktreeA, fixture.artifact), fixture.artifactContent);
  await writeFile(resolve(worktreeB, fixture.artifact), fixture.artifactContent);
  const common = git(worktreeA, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const ledgerRoot = resolve(common, "daybook-receipts");
  const parent = await executeCli([
    "handoff", "--git-common-ledger", "--artifact-root", worktreeA, "--artifact-root-id", "pilot-a",
    "--from", fixture.sourceAgent, "--to", fixture.targetAgent, "--project", fixture.project,
    "--artifact", fixture.artifact, "--artifact-id", fixture.artifactId,
    "--summary", fixture.offerSummary, "--operation-id", "op_formal_replay_b_offer"
  ], { cwd: worktreeA, now: NOW });
  await executeCli([
    "respond", "--git-common-ledger", "--artifact-root", worktreeB, "--artifact-root-id", "pilot-b",
    "--agent", fixture.targetAgent, "--parent", parent.eventId, "--artifact", fixture.artifact,
    "--artifact-id", fixture.artifactId, "--stance", "accept", "--summary", fixture.responseSummary,
    "--operation-id", "op_formal_replay_b_response"
  ], { cwd: worktreeB, now: "2026-07-15T12:05:00.000Z" });
  return buildReport(worktreeB, { ledgerRoot });
}

try {
  await test("public events are permanently synthetic", async () => {
    assert.ok(EVENTS.length > 0);
    assert.ok(EVENTS.every((event) => event.sourceInstance === "synthetic-demo" && event.dataMode === "synthetic"));
  });

  await test("passive activity projects only neutral shared activity", async () => {
    const events = [passiveEvent("passive-a", "codex"), passiveEvent("passive-b", "claude_code")];
    const daily = buildDailyProjection("2026-07-15", events);
    assert.equal(daily.threads.length, 0);
    assert.equal(daily.sharedActivity.length, 1);
    assert.equal(daily.sharedActivity[0].label, "shared activity");
    assert.equal(daily.sharedActivity[0].relationship, "unknown");
    for (const key of ["fromAgent", "toAgent", "sourceAgent", "targetAgent", "stance", "nodes"]) assert.equal(Object.hasOwn(daily.sharedActivity[0], key), false);
  });

  await test("legacy passive parent and disagree fields cannot create a relation", async () => {
    const root = passiveEvent("legacy-root", "codex", { sourceInstance: "local-import" });
    const reply = passiveEvent("legacy-reply", "claude_code", {
      sourceInstance: "local-import",
      parentEventId: root.eventId,
      payload: { ...passiveEvent("unused", "claude_code").payload, stance: "disagree" }
    });
    const report = buildDailyReport("2026-07-15", [root, reply]);
    assert.equal(report.disagreements, 0);
    assert.equal(report.threads.length, 0);
    assert.equal(report.sharedActivity.length, 1);
  });

  await test("passive human report preserves relationship unknown", async () => {
    const human = buildHumanReport("2026-07-15", [passiveEvent("human-a", "codex"), passiveEvent("human-b", "claude_code")]);
    assert.equal(human.evidence.sharedActivityProjects, 1);
    assert.equal(human.evidence.receiptDisagreementProjects, 0);
    assert.equal(human.evidence.relationshipEvidence, "none");
    assert.ok(human.items.every((item) => item.relationship === "unknown"));
  });

  await test("Pilot Replay A remains receipt verified without full-context claim", async () => {
    const fixture = await loadFixture("pilot-a");
    const report = await replaySameDirectory(fixture);
    assert.equal(fixture.successorReadFullContext, false);
    assert.deepEqual(report.relations.map((relation) => relation.label), ["receipt-verified handoff"]);
    assert.ok(report.relations[0].operationIds.parent && report.relations[0].recordedAt.child);
  });

  await test("Pilot Replay B uses linked Worktrees and one shared ledger", async () => {
    const fixture = await loadFixture("pilot-b");
    const report = await replayLinkedWorktrees(fixture);
    assert.equal(fixture.linkedWorktrees, true);
    assert.equal(fixture.sharedLedger, true);
    assert.deepEqual(report.relations.map((relation) => relation.label), ["receipt-verified handoff"]);
    assert.equal(report.relations[0].verification.artifactBytes, "verified");
  });

  await test("public source references all three evidence modes honestly", async () => {
    const source = await readFile(resolve(ROOT, "src/app.js"), "utf8");
    assert.match(source, /DEMO · SYNTHETIC/);
    assert.match(source, /LOCAL ACTIVITY/);
    assert.match(source, /RECEIPT VERIFIED/);
    assert.match(source, /RECEIPT LEDGER/);
    assert.match(source, /Authenticated<\/b> no/);
  });

  console.log(JSON.stringify({ status: "passed", tests: passed, falseHandoffs: 0, falseDisagreements: 0 }, null, 2));
} finally {
  await rm(TEMP, { recursive: true, force: true });
}
