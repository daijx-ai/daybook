import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

import { observeArtifact } from "./artifacts.mjs";
import { OPERATION_ID_RE } from "./contract.mjs";
import { assertSafeSummary } from "./privacy.mjs";
import { fail } from "./errors.mjs";
import { appendReceipt, auditLedger, defaultLedgerRoot, findParent, initLedger, readReceipts, recoverLedger } from "./store.mjs";
import { writeReport } from "./report.mjs";


export const CLI_VERSION = "2.1.0";

function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const token = rest[index];
    if (!token.startsWith("--")) fail("CLI_ARGUMENT", `unexpected positional argument: ${token}`);
    const raw = token.slice(2);
    const equal = raw.indexOf("=");
    const key = equal >= 0 ? raw.slice(0, equal) : raw;
    let value = equal >= 0 ? raw.slice(equal + 1) : true;
    if (equal < 0 && rest[index + 1] && !rest[index + 1].startsWith("--")) value = rest[++index];
    if (options[key] === undefined) options[key] = value;
    else if (Array.isArray(options[key])) options[key].push(value);
    else options[key] = [options[key], value];
  }
  return { command, options };
}

function required(options, key) {
  const value = options[key];
  if (value === undefined || value === true || String(value).trim() === "") fail("CLI_REQUIRED", `--${key} is required`);
  return String(value);
}

function listOption(options, key) {
  if (options[key] === undefined) return [];
  return (Array.isArray(options[key]) ? options[key] : [options[key]]).map(String);
}

function resolveFrom(base, value) {
  return isAbsolute(value) ? resolve(value) : resolve(base, value);
}

function gitCommonLedger(artifactRoot) {
  const result = spawnSync("git", ["-C", artifactRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.status !== 0) fail("GIT_COMMON_DIR_UNAVAILABLE", "--git-common-ledger requires an explicit Git worktree");
  return resolve(String(result.stdout).trim(), "daybook-receipts");
}

function locations(options, context) {
  const base = resolve(context.cwd || process.cwd());
  const artifactRoot = resolveFrom(base, String(options["artifact-root"] || options.root || context.artifactRoot || base));
  if (options["ledger-root"] && options["git-common-ledger"]) fail("CLI_ARGUMENT", "use either --ledger-root or --git-common-ledger, not both");
  let ledgerRoot;
  if (context.ledgerRoot) ledgerRoot = resolve(context.ledgerRoot);
  else if (options["ledger-root"]) ledgerRoot = resolveFrom(base, String(options["ledger-root"]));
  else if (options["git-common-ledger"]) ledgerRoot = gitCommonLedger(artifactRoot);
  else ledgerRoot = defaultLedgerRoot(artifactRoot);
  const artifactRootId = String(options["artifact-root-id"] || context.artifactRootId || "default");
  return { artifactRoot, ledgerRoot, artifactRootId };
}

function operationId(options) {
  const value = options["operation-id"] ? String(options["operation-id"]) : `op_${randomUUID().replaceAll("-", "")}`;
  if (!OPERATION_ID_RE.test(value)) fail("OPERATION_ID_INVALID", "operationId must match op_ plus 8-64 safe characters");
  return value;
}

async function observeArtifacts(location, options, observedAt) {
  const inputs = listOption(options, "artifact");
  const ids = listOption(options, "artifact-id");
  if (ids.length && ids.length !== inputs.length) fail("ARTIFACT_ID_COUNT", "provide one --artifact-id for each --artifact");
  return Promise.all(inputs.map((input, index) => observeArtifact(location.artifactRoot, input, observedAt, {
    artifactId: ids[index],
    artifactRootId: location.artifactRootId
  })));
}

function unknownResult() {
  return { status: "unknown", exitCode: null };
}

async function recordActivity(location, options, now) {
  const op = operationId(options);
  const input = {
    operationId: op,
    sourceAgent: required(options, "agent"),
    targetAgent: null,
    project: required(options, "project"),
    eventType: "activity",
    artifactRefs: await observeArtifacts(location, options, now),
    parentEventId: null,
    relationType: "unknown",
    stance: "unknown",
    summary: assertSafeSummary(required(options, "summary")),
    result: unknownResult(),
    occurredAt: options["occurred-at"] ? String(options["occurred-at"]) : now
  };
  return appendReceipt(location.ledgerRoot, input, { recordedAt: now, artifactRoot: location.artifactRoot, artifactRootId: location.artifactRootId });
}

async function recordHandoff(location, options, now) {
  const op = operationId(options);
  const artifacts = await observeArtifacts(location, options, now);
  if (!artifacts.length) fail("ARTIFACT_REQUIRED", "handoff requires at least one explicit artifact");
  const input = {
    operationId: op,
    sourceAgent: required(options, "from"),
    targetAgent: required(options, "to"),
    project: required(options, "project"),
    eventType: "handoff_offer",
    artifactRefs: artifacts,
    parentEventId: null,
    relationType: "handoff",
    stance: "unknown",
    summary: assertSafeSummary(required(options, "summary")),
    result: unknownResult(),
    occurredAt: options["occurred-at"] ? String(options["occurred-at"]) : now
  };
  return appendReceipt(location.ledgerRoot, input, { recordedAt: now, artifactRoot: location.artifactRoot, artifactRootId: location.artifactRootId });
}

async function recordResponse(location, options, now) {
  const op = operationId(options);
  const agent = required(options, "agent");
  const receipts = await readReceipts(location.ledgerRoot);
  const projectFilter = options.project ? String(options.project) : null;
  const parent = findParent(receipts, required(options, "parent"), agent, projectFilter);
  if (projectFilter && projectFilter !== parent.project) fail("PROJECT_MISMATCH", "response project must exactly match the parent project");
  const stance = required(options, "stance");
  if (!new Set(["accept", "disagree", "unknown"]).has(stance)) fail("CLI_STANCE", "--stance must be accept, disagree, or unknown");
  const artifacts = await observeArtifacts(location, options, now);
  if (stance === "accept" && !artifacts.length) fail("ARTIFACT_REQUIRED", "accept response requires the referenced artifact");
  const input = {
    operationId: op,
    sourceAgent: agent,
    targetAgent: parent.sourceAgent,
    project: parent.project,
    eventType: "handoff_response",
    artifactRefs: artifacts,
    parentEventId: parent.eventId,
    relationType: "response",
    stance,
    summary: assertSafeSummary(required(options, "summary")),
    result: unknownResult(),
    occurredAt: options["occurred-at"] ? String(options["occurred-at"]) : now
  };
  return appendReceipt(location.ledgerRoot, input, { recordedAt: now, artifactRoot: location.artifactRoot, artifactRootId: location.artifactRootId });
}

function helpText() {
  return [
    `Daybook Receipt CLI ${CLI_VERSION}`,
    "",
    "Commands:",
    "  init [--ledger-root PATH | --git-common-ledger]",
    "  record --agent A --project P [--artifact REL --artifact-id ID] --summary TEXT [--operation-id OP]",
    "  handoff --from A --to B --project P --artifact REL [--artifact-id ID] --summary TEXT [--operation-id OP]",
    "  respond --agent B --parent EVENT_ID|last --artifact REL [--artifact-id ID] --stance accept|disagree|unknown --summary TEXT [--operation-id OP] [--report]",
    "  report [--ledger-root PATH | --git-common-ledger]",
    "  audit [--ledger-root PATH | --git-common-ledger]",
    "  recover [--ledger-root PATH | --git-common-ledger]",
    "  version | --version",
    "",
    "Location options:",
    "  --artifact-root PATH       explicit authorized artifact root (default: cwd)",
    "  --artifact-root-id SLUG    safe local registry identity (default: default)",
    "  --ledger-root PATH         explicit shared ledger directory",
    "  --git-common-ledger        explicit Git common-dir/daybook-receipts ledger",
    "",
    "Artifact paths are project-relative; hidden/sensitive names and all symlinks are rejected before opening.",
    "Agent identity is declared, never authenticated. No command scans sessions or HOME."
  ].join("\n");
}

export async function executeCli(argv, context = {}) {
  const { command, options } = parseArgs(argv);
  const now = context.now || new Date().toISOString();

  if (command === "help" || command === "--help") return { status: "help", text: helpText() };
  if (command === "version" || command === "--version") return { status: "version", version: CLI_VERSION };

  const location = locations(options, context);
  if (command === "init") {
    await initLedger(location.ledgerRoot);
    return { status: "initialized", ledger: "ledger://events.jsonl", artifactRootId: location.artifactRootId, externalCallsMade: false };
  }
  if (command === "audit") return auditLedger(location.ledgerRoot);
  if (command === "recover") return recoverLedger(location.ledgerRoot, { operationId: operationId(options), ...(context.recoveryOptions || {}) });
  if (command === "report") {
    const output = await writeReport(location.artifactRoot, { ledgerRoot: location.ledgerRoot });
    return {
      status: "reported",
      receiptCount: output.report.receiptCount,
      relationCount: output.report.relationCount,
      labels: output.report.relations.map((relation) => relation.label),
      json: "ledger://report.json",
      markdown: "ledger://report.md",
      externalCallsMade: false
    };
  }

  let appended;
  if (command === "record") appended = await recordActivity(location, options, now);
  else if (command === "handoff") appended = await recordHandoff(location, options, now);
  else if (command === "respond") appended = await recordResponse(location, options, now);
  else fail("CLI_COMMAND", `unknown command: ${command}`);

  const result = {
    status: appended.duplicate ? "duplicate" : "recorded",
    operationId: appended.receipt.operationId,
    eventId: appended.receipt.eventId,
    sourceLocator: appended.receipt.sourceLocator,
    sourceHash: appended.receipt.sourceHash,
    result: appended.receipt.result.status,
    duplicate: appended.duplicate,
    externalCallsMade: false
  };
  if (options.report === true || options.report === "true") {
    const output = await writeReport(location.artifactRoot, { ledgerRoot: location.ledgerRoot });
    result.report = {
      json: "ledger://report.json",
      markdown: "ledger://report.md",
      labels: output.report.relations.map((relation) => relation.label)
    };
  }
  return result;
}

export function cliHelp() {
  return helpText();
}
