import { randomUUID } from "node:crypto";
import { open, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ARTIFACT_ROOT_ID_RE } from "./artifacts.mjs";
import { idempotencyKey, sha256Text } from "./canonical.mjs";
import { buildReceipt, validateReceipt } from "./contract.mjs";
import { fail } from "./errors.mjs";


export const MAX_PARENT_DEPTH = 32;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 25;
const LOCK_ATTEMPTS = 200;

export function defaultLedgerRoot(artifactRoot) {
  return resolve(artifactRoot, ".daybook");
}

export function ledgerPaths(ledgerRoot) {
  const stateDir = resolve(ledgerRoot);
  return {
    stateDir,
    events: resolve(stateDir, "events.jsonl"),
    reports: resolve(stateDir, "reports"),
    reportJson: resolve(stateDir, "report.json"),
    reportMarkdown: resolve(stateDir, "report.md"),
    ignore: resolve(stateDir, ".gitignore"),
    lock: resolve(stateDir, "write.lock"),
    journal: resolve(stateDir, "append.journal.json"),
    artifactRoots: resolve(stateDir, "artifact-roots.local.json"),
    recovery: resolve(stateDir, "recovery")
  };
}

async function writeNewFileSynced(path, content) {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicWrite(path, content) {
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeNewFileSynced(temporary, content);
  await rename(temporary, path);
}

export async function initLedger(ledgerRoot) {
  const paths = ledgerPaths(ledgerRoot);
  try {
    const info = await lstat(paths.stateDir);
    if (info.isSymbolicLink()) fail("LEDGER_SYMLINK_REJECTED", "ledger root cannot be a symlink");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await mkdir(paths.stateDir, { recursive: true });
  await mkdir(paths.reports, { recursive: true });
  await mkdir(paths.recovery, { recursive: true });
  try {
    await writeNewFileSynced(paths.events, "");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  try {
    await writeNewFileSynced(paths.ignore, "*\n!.gitignore\n");
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  try {
    await writeNewFileSynced(paths.artifactRoots, `${JSON.stringify({ schemaVersion: "1.0", roots: {} }, null, 2)}\n`);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  return paths;
}

export async function loadArtifactRoots(ledgerRoot) {
  const paths = await initLedger(ledgerRoot);
  let value;
  try {
    value = JSON.parse(await readFile(paths.artifactRoots, "utf8"));
  } catch {
    fail("ARTIFACT_ROOT_REGISTRY_INVALID", "artifact root registry is not valid JSON");
  }
  if (value?.schemaVersion !== "1.0" || !value.roots || typeof value.roots !== "object" || Array.isArray(value.roots)) {
    fail("ARTIFACT_ROOT_REGISTRY_INVALID", "artifact root registry has an invalid schema");
  }
  const roots = new Map();
  for (const [rootId, path] of Object.entries(value.roots)) {
    if (!ARTIFACT_ROOT_ID_RE.test(rootId) || typeof path !== "string") fail("ARTIFACT_ROOT_REGISTRY_INVALID", "artifact root registry contains an invalid entry");
    roots.set(rootId, path);
  }
  return roots;
}

async function registerArtifactRootLocked(ledgerRoot, artifactRootId, artifactRoot) {
  if (!ARTIFACT_ROOT_ID_RE.test(artifactRootId || "")) fail("ARTIFACT_ROOT_ID_INVALID", "artifact root id must be a safe slug");
  const resolvedRoot = await realpath(artifactRoot);
  const paths = ledgerPaths(ledgerRoot);
  const roots = await loadArtifactRoots(ledgerRoot);
  const existing = roots.get(artifactRootId);
  if (existing && existing !== resolvedRoot) fail("ARTIFACT_ROOT_CONFLICT", `artifact root id ${artifactRootId} is already registered to another explicit root`);
  if (!existing) {
    roots.set(artifactRootId, resolvedRoot);
    const object = { schemaVersion: "1.0", roots: Object.fromEntries([...roots.entries()].sort(([a], [b]) => a.localeCompare(b))) };
    await atomicWrite(paths.artifactRoots, `${JSON.stringify(object, null, 2)}\n`);
  }
}

function parseLedgerText(text) {
  if (!text) return [];
  if (!text.endsWith("\n")) fail("LEDGER_TAIL_INCOMPLETE", "events.jsonl has an incomplete final frame; run recover");
  const lines = text.slice(0, -1).split("\n");
  if (lines.length === 1 && !lines[0]) return [];
  const receipts = [];
  const eventIds = new Set();
  const idempotencyKeys = new Set();
  const operationIds = new Set();
  let previous = null;

  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) fail("MALFORMED_RECEIPT", `events.jsonl line ${index + 1} is blank`);
    let receipt;
    try {
      receipt = JSON.parse(lines[index]);
    } catch {
      fail("MALFORMED_RECEIPT", `events.jsonl line ${index + 1} is not valid JSON`);
    }
    try {
      validateReceipt(receipt);
    } catch (error) {
      fail(error.code || "MALFORMED_RECEIPT", `events.jsonl line ${index + 1}: ${error.message}`);
    }
    if (receipt.sourceLocator !== `receipt://events.jsonl#line=${index + 1}`) fail("LOCATOR_MISMATCH", `events.jsonl line ${index + 1} has an invalid source locator`);
    if (receipt.previousReceiptHash !== previous) fail("LEDGER_CHAIN_MISMATCH", `events.jsonl line ${index + 1} breaks the receipt hash chain`);
    if (eventIds.has(receipt.eventId)) fail("DUPLICATE_EVENT", `events.jsonl line ${index + 1} repeats an eventId`);
    if (idempotencyKeys.has(receipt.idempotencyKey)) fail("DUPLICATE_IDEMPOTENCY", `events.jsonl line ${index + 1} repeats an idempotencyKey`);
    if (operationIds.has(receipt.operationId)) fail("DUPLICATE_OPERATION", `events.jsonl line ${index + 1} repeats an operationId`);
    eventIds.add(receipt.eventId);
    idempotencyKeys.add(receipt.idempotencyKey);
    operationIds.add(receipt.operationId);
    previous = receipt.sourceHash;
    receipts.push(receipt);
  }
  return receipts;
}

export async function readReceipts(ledgerRoot) {
  const paths = await initLedger(ledgerRoot);
  return parseLedgerText(await readFile(paths.events, "utf8"));
}

function issue(code, child, reason) {
  return { code, eventId: child.eventId, parentEventId: child.parentEventId || null, reason };
}

export function auditParentGraph(receipts, options = {}) {
  const maxDepth = options.maxDepth || MAX_PARENT_DEPTH;
  const byId = new Map(receipts.map((receipt) => [receipt.eventId, receipt]));
  const indexById = new Map(receipts.map((receipt, index) => [receipt.eventId, index]));
  const issues = [];
  const keys = new Set();
  const add = (entry) => {
    const key = `${entry.code}:${entry.eventId}:${entry.parentEventId}`;
    if (!keys.has(key)) {
      keys.add(key);
      issues.push(entry);
    }
  };

  for (const child of receipts.filter((receipt) => receipt.parentEventId)) {
    if (child.parentEventId === child.eventId) {
      add(issue("SELF_PARENT", child, "self-parent is invalid"));
      continue;
    }
    const parent = byId.get(child.parentEventId);
    if (!parent) {
      add(issue("UNKNOWN_PARENT", child, "parent receipt missing"));
      continue;
    }
    if (indexById.get(parent.eventId) >= indexById.get(child.eventId)) add(issue("FUTURE_PARENT", child, "parent must precede child"));
    if (parent.project !== child.project) add(issue("PROJECT_MISMATCH", child, "project mismatch"));
    if (!parent.targetAgent || !child.sourceAgent || parent.targetAgent !== child.sourceAgent) add(issue("PARENT_TARGET_MISMATCH", child, "parent target does not match child sourceAgent"));
    if (!child.targetAgent || !parent.sourceAgent || child.targetAgent !== parent.sourceAgent) add(issue("CHILD_TARGET_MISMATCH", child, "child target does not match parent sourceAgent"));
    if (new Date(child.occurredAt).getTime() < new Date(parent.occurredAt).getTime()) add(issue("OCCURRED_AT_REVERSED", child, "response predates handoff offer"));
    if (new Date(child.recordedAt).getTime() < new Date(parent.recordedAt).getTime()) add(issue("RECORDED_AT_REVERSED", child, "recordedAt predates parent receipt"));
  }

  for (const start of receipts.filter((receipt) => receipt.parentEventId)) {
    const seen = new Map();
    let current = start;
    let depth = 0;
    while (current?.parentEventId) {
      if (seen.has(current.eventId)) {
        add(issue("PARENT_CYCLE", start, "parent cycle detected"));
        break;
      }
      seen.set(current.eventId, depth);
      depth++;
      if (depth > maxDepth) {
        add(issue("PARENT_DEPTH_EXCEEDED", start, `parent chain exceeds maximum depth ${maxDepth}`));
        break;
      }
      current = byId.get(current.parentEventId);
      if (!current) break;
    }
  }
  return issues;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function preserveLock(paths, metadata, suffix = "stale") {
  const directory = resolve(paths.recovery, "locks");
  await mkdir(directory, { recursive: true });
  const name = `write-lock-${suffix}-${Date.now()}-${metadata?.operationId || "unknown"}-${randomUUID()}.json`;
  try {
    await rename(paths.lock, resolve(directory, name));
    return `recovery://locks/${name}`;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function acquireLock(paths, operationId, options = {}) {
  const staleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  for (let attempt = 0; attempt < (options.lockAttempts || LOCK_ATTEMPTS); attempt++) {
    const metadata = { pid: process.pid, createdAt: new Date().toISOString(), operationId, token: randomUUID() };
    try {
      const handle = await open(paths.lock, "wx");
      await handle.writeFile(`${JSON.stringify(metadata)}\n`, "utf8");
      await handle.sync();
      return { handle, metadata };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let existing = null;
      let createdAt = 0;
      try {
        existing = JSON.parse(await readFile(paths.lock, "utf8"));
        createdAt = new Date(existing.createdAt).getTime();
      } catch {
        createdAt = (await stat(paths.lock)).mtimeMs;
      }
      const age = Date.now() - createdAt;
      if (!processAlive(existing?.pid) && age >= staleMs) {
        await preserveLock(paths, existing, "stale");
        continue;
      }
      await delay(options.lockRetryMs || LOCK_RETRY_MS);
    }
  }
  fail("LEDGER_BUSY", "receipt ledger is locked by an active or not-yet-stale writer");
}

async function releaseLock(paths, lock) {
  await lock.handle.close();
  try {
    const current = JSON.parse(await readFile(paths.lock, "utf8"));
    if (current.token === lock.metadata.token) await unlink(paths.lock);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function writeJournal(paths, receipt) {
  const frame = {
    schemaVersion: "1.0",
    operationId: receipt.operationId,
    eventId: receipt.eventId,
    sourceHash: receipt.sourceHash,
    receiptLine: JSON.stringify(receipt),
    createdAt: new Date().toISOString()
  };
  try {
    await writeNewFileSynced(paths.journal, `${JSON.stringify(frame, null, 2)}\n`);
  } catch (error) {
    if (error.code === "EEXIST") fail("RECOVERY_REQUIRED", "an append journal exists; run recover before writing");
    throw error;
  }
}

async function appendFrame(paths, receipt) {
  const handle = await open(paths.events, "a");
  try {
    await handle.writeFile(`${JSON.stringify(receipt)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function appendReceipt(ledgerRoot, input, options = {}) {
  const paths = await initLedger(ledgerRoot);
  const lock = await acquireLock(paths, input.operationId, options);
  try {
    try {
      await stat(paths.journal);
      fail("RECOVERY_REQUIRED", "an append journal exists; run recover before writing");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const receipts = await readReceipts(ledgerRoot);
    const graphIssues = auditParentGraph(receipts);
    if (graphIssues.length) fail("LEDGER_GRAPH_INVALID", `ledger parent graph is invalid: ${graphIssues[0].reason}`);

    const key = idempotencyKey(input);
    const sameOperation = receipts.find((receipt) => receipt.operationId === input.operationId);
    if (sameOperation) {
      if (sameOperation.idempotencyKey !== key) fail("OPERATION_CONFLICT", "operationId was already used for different logical content");
      return { receipt: sameOperation, duplicate: true, lineNumber: receipts.indexOf(sameOperation) + 1 };
    }

    if (options.artifactRoot && options.artifactRootId) await registerArtifactRootLocked(ledgerRoot, options.artifactRootId, options.artifactRoot);
    const receipt = buildReceipt(input, {
      lineNumber: receipts.length + 1,
      previousReceiptHash: receipts.at(-1)?.sourceHash || null,
      recordedAt: options.recordedAt || new Date().toISOString()
    });
    await writeJournal(paths, receipt);
    if (options.simulateCrashAt === "after-journal") fail("SIMULATED_CRASH", "simulated crash after journal");
    await appendFrame(paths, receipt);
    if (options.simulateCrashAt === "after-append") fail("SIMULATED_CRASH", "simulated crash after append");
    const verified = await readReceipts(ledgerRoot);
    if (verified.at(-1)?.eventId !== receipt.eventId) fail("APPEND_VERIFY_FAILED", "receipt append could not be verified");
    await unlink(paths.journal);
    return { receipt, duplicate: false, lineNumber: verified.length };
  } finally {
    await releaseLock(paths, lock);
  }
}

export function findParent(receipts, parentRef, childAgent, project = null) {
  if (parentRef === "last") {
    const responded = new Set(receipts.filter((receipt) => receipt.parentEventId).map((receipt) => receipt.parentEventId));
    const candidates = receipts.filter((receipt) => receipt.eventType === "handoff_offer" && receipt.targetAgent === childAgent && !responded.has(receipt.eventId) && (!project || receipt.project === project));
    if (!candidates.length) fail("PARENT_NOT_FOUND", "no pending handoff offer targets this agent");
    if (candidates.length > 1) fail("AMBIGUOUS_PARENT", `multiple pending handoff offers match; provide an exact eventId (${candidates.map((item) => item.eventId).join(", ")})`);
    return candidates[0];
  }
  const parent = receipts.find((receipt) => receipt.eventId === parentRef);
  if (!parent) fail("PARENT_NOT_FOUND", "parent eventId is not present in the shared ledger");
  return parent;
}

export async function auditLedger(ledgerRoot) {
  const paths = await initLedger(ledgerRoot);
  const receipts = await readReceipts(ledgerRoot);
  const graphIssues = auditParentGraph(receipts);
  let pendingJournal = false;
  try {
    await stat(paths.journal);
    pendingJournal = true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return {
    status: graphIssues.length || pendingJournal ? "failed" : "passed",
    schemaVersion: "2.1.0",
    receipts: receipts.length,
    lastReceiptHash: receipts.at(-1)?.sourceHash || null,
    lastEventId: receipts.at(-1)?.eventId || null,
    lastOperationId: receipts.at(-1)?.operationId || null,
    appendOnlyChain: true,
    graphValid: graphIssues.length === 0,
    graphIssues,
    pendingJournal,
    externalCallsMade: false
  };
}

function safeStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function backupEvidence(paths, raw, kind) {
  const name = `${kind}-${safeStamp()}-${sha256Text(raw).slice(0, 12)}.jsonl`;
  const target = resolve(paths.recovery, name);
  await writeNewFileSynced(target, raw);
  return { target, locator: `recovery://${name}` };
}

function validPrefixFromRaw(raw) {
  if (!raw) return { prefix: "", tailDamaged: false, middleDamaged: false, reason: null };
  const terminated = raw.endsWith("\n");
  const lines = raw.split("\n");
  if (terminated) lines.pop();
  const completeCount = terminated ? lines.length : Math.max(0, lines.length - 1);
  let prefix = "";
  for (let index = 0; index < completeCount; index++) {
    const candidate = `${prefix}${lines[index]}\n`;
    try {
      parseLedgerText(candidate);
      prefix = candidate;
    } catch (error) {
      const hasLater = index < completeCount - 1 || !terminated;
      return { prefix, tailDamaged: !hasLater, middleDamaged: hasLater, reason: error.message };
    }
  }
  if (!terminated) return { prefix, tailDamaged: true, middleDamaged: false, reason: "events.jsonl has an incomplete final frame" };
  return { prefix, tailDamaged: false, middleDamaged: false, reason: null };
}

async function recoverJournal(paths, receipts) {
  let raw;
  try {
    raw = await readFile(paths.journal, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let frame = null;
  try {
    frame = JSON.parse(raw);
  } catch {
    // Preserve malformed journal without interpreting it.
  }
  const committed = Boolean(frame?.operationId && receipts.some((receipt) => receipt.operationId === frame.operationId && receipt.eventId === frame.eventId));
  const directory = resolve(paths.recovery, "journals");
  await mkdir(directory, { recursive: true });
  const name = `append-journal-${committed ? "committed" : "uncommitted"}-${safeStamp()}-${randomUUID()}.json`;
  await rename(paths.journal, resolve(directory, name));
  return { status: committed ? "committed-before-output" : "not-committed", locator: `recovery://journals/${name}`, operationId: frame?.operationId || null };
}

export async function recoverLedger(ledgerRoot, options = {}) {
  const paths = await initLedger(ledgerRoot);
  const operationId = options.operationId || `op_recover_${randomUUID().replaceAll("-", "")}`;
  const lock = await acquireLock(paths, operationId, options);
  try {
    const raw = await readFile(paths.events, "utf8");
    const recovery = validPrefixFromRaw(raw);
    let backup = null;
    if (recovery.middleDamaged) {
      backup = await backupEvidence(paths, raw, "events-middle-corruption");
      fail("RECOVERY_MIDDLE_CORRUPTION", `middle ledger corruption was preserved at ${backup.locator}; no ledger bytes were changed`);
    }
    if (recovery.tailDamaged) {
      backup = await backupEvidence(paths, raw, "events-tail-corruption");
      await atomicWrite(paths.events, recovery.prefix);
    }
    const receipts = await readReceipts(ledgerRoot);
    const journal = await recoverJournal(paths, receipts);
    const audit = await auditLedger(ledgerRoot);
    return {
      status: audit.status === "passed" ? "recovered" : "attention_required",
      tailRecovered: recovery.tailDamaged,
      backup: backup?.locator || null,
      journal,
      receipts: receipts.length,
      audit,
      externalCallsMade: false
    };
  } finally {
    await releaseLock(paths, lock);
  }
}
