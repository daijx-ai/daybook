import { idempotencyKey, receiptHash } from "./canonical.mjs";
import { fail } from "./errors.mjs";
import { ARTIFACT_ID_RE, ARTIFACT_ROOT_ID_RE, normalizeArtifactPath } from "./artifacts.mjs";
import { assertSafeArtifactName, assertSafeSummary, privacyEnvelope } from "./privacy.mjs";


export const SCHEMA_VERSION = "2.1.0";
export const EVIDENCE_LEVELS = new Set(["observed", "derived", "declared", "inferred", "unknown"]);
export const EVENT_TYPES = new Set(["activity", "handoff_offer", "handoff_response"]);
export const RELATION_TYPES = new Set(["handoff", "response", "unknown"]);
export const STANCES = new Set(["accept", "disagree", "unknown"]);
const AGENT_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EVENT_RE = /^evt_[a-f0-9]{24}$/;
const IDEM_RE = /^idem_[a-f0-9]{24}$/;
export const OPERATION_ID_RE = /^op_[A-Za-z0-9][A-Za-z0-9._-]{7,63}$/;
const HASH_RE = /^sha256:[a-f0-9]{64}$/;
const RECEIPT_KEYS = new Set([
  "schemaVersion", "eventId", "operationId", "idempotencyKey", "occurredAt", "recordedAt", "sourceAgent", "targetAgent",
  "project", "eventType", "evidenceLevel", "sourceKind", "sourceLocator", "sourceHash", "previousReceiptHash",
  "artifactRefs", "parentEventId", "relationType", "stance", "summary", "result", "privacy"
]);
const EVIDENCE_KEYS = new Set(["event", "identity", "occurredAt", "recordedAt", "artifact", "relation", "stance", "summary", "result"]);
const ARTIFACT_KEYS = new Set(["artifactId", "artifactRootId", "path", "relativePath", "sha256", "sizeBytes", "observedAt"]);
const RESULT_KEYS = new Set(["status", "exitCode"]);
const PRIVACY_KEYS = new Set(["chatBodyCaptured", "artifactBodyCaptured", "pathMode", "uploaded"]);

function assertExactKeys(value, allowed, code, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code, `${label} must be an object`);
  const unexpected = Object.keys(value).filter((key) => !allowed.has(key));
  const missing = [...allowed].filter((key) => !Object.hasOwn(value, key));
  if (unexpected.length || missing.length) fail(code, `${label} has missing or unsupported fields`);
}

function validDate(value) {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function evidenceFor(input) {
  return {
    event: "observed",
    identity: "declared",
    occurredAt: "declared",
    recordedAt: "observed",
    artifact: input.artifactRefs.length ? "observed" : "unknown",
    relation: input.relationType === "unknown" ? "unknown" : "declared",
    stance: input.stance === "unknown" ? "unknown" : "declared",
    summary: "declared",
    result: input.result.status === "unknown" ? "unknown" : "declared"
  };
}

export function buildReceipt(input, context) {
  const receipt = {
    schemaVersion: SCHEMA_VERSION,
    eventId: "",
    operationId: input.operationId,
    idempotencyKey: idempotencyKey(input),
    occurredAt: input.occurredAt,
    recordedAt: context.recordedAt,
    sourceAgent: input.sourceAgent,
    targetAgent: input.targetAgent,
    project: input.project,
    eventType: input.eventType,
    evidenceLevel: evidenceFor(input),
    sourceKind: "cli",
    sourceLocator: `receipt://events.jsonl#line=${context.lineNumber}`,
    sourceHash: "",
    previousReceiptHash: context.previousReceiptHash,
    artifactRefs: input.artifactRefs,
    parentEventId: input.parentEventId,
    relationType: input.relationType,
    stance: input.stance,
    summary: input.summary,
    result: input.result,
    privacy: privacyEnvelope()
  };
  receipt.sourceHash = receiptHash(receipt);
  receipt.eventId = `evt_${receipt.sourceHash.slice("sha256:".length, "sha256:".length + 24)}`;
  validateReceipt(receipt);
  return receipt;
}

export function validateReceipt(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) fail("MALFORMED_RECEIPT", "receipt must be an object");
  assertExactKeys(receipt, RECEIPT_KEYS, "SCHEMA_FIELDS", "receipt");
  if (receipt.schemaVersion !== SCHEMA_VERSION) fail("SCHEMA_VERSION", "unsupported receipt schemaVersion");
  if (!EVENT_RE.test(receipt.eventId || "")) fail("SCHEMA_EVENT_ID", "invalid eventId");
  if (!OPERATION_ID_RE.test(receipt.operationId || "")) fail("OPERATION_ID_INVALID", "invalid operationId");
  if (!IDEM_RE.test(receipt.idempotencyKey || "")) fail("SCHEMA_IDEMPOTENCY", "invalid idempotencyKey");
  if (!validDate(receipt.occurredAt) || !validDate(receipt.recordedAt)) fail("SCHEMA_TIME", "invalid receipt timestamp");
  if (!AGENT_RE.test(receipt.sourceAgent || "")) fail("SCHEMA_AGENT", "invalid sourceAgent");
  if (receipt.targetAgent !== null && !AGENT_RE.test(receipt.targetAgent || "")) fail("SCHEMA_TARGET", "invalid targetAgent");
  if (!PROJECT_RE.test(receipt.project || "")) fail("SCHEMA_PROJECT", "invalid project");
  if (!EVENT_TYPES.has(receipt.eventType)) fail("SCHEMA_EVENT_TYPE", "invalid eventType");
  if (receipt.sourceKind !== "cli") fail("SCHEMA_SOURCE_KIND", "invalid sourceKind");
  if (!RELATION_TYPES.has(receipt.relationType)) fail("SCHEMA_RELATION", "invalid relationType");
  if (!STANCES.has(receipt.stance)) fail("SCHEMA_STANCE", "invalid stance");
  if (receipt.parentEventId !== null && !EVENT_RE.test(receipt.parentEventId || "")) fail("SCHEMA_PARENT", "invalid parentEventId");
  if (!/^receipt:\/\/events\.jsonl#line=[1-9][0-9]*$/.test(receipt.sourceLocator || "")) fail("SCHEMA_LOCATOR", "invalid sourceLocator");
  if (!HASH_RE.test(receipt.sourceHash || "")) fail("SCHEMA_HASH", "invalid sourceHash");
  if (receipt.previousReceiptHash !== null && !HASH_RE.test(receipt.previousReceiptHash || "")) fail("SCHEMA_PREVIOUS_HASH", "invalid previousReceiptHash");
  if (!Array.isArray(receipt.artifactRefs) || receipt.artifactRefs.length > 8) fail("SCHEMA_ARTIFACTS", "invalid artifactRefs");
  for (const artifact of receipt.artifactRefs) {
    assertExactKeys(artifact, ARTIFACT_KEYS, "SCHEMA_ARTIFACT", "artifact reference");
    if (!artifact || typeof artifact !== "object" || !ARTIFACT_ID_RE.test(artifact.artifactId || "") || !ARTIFACT_ROOT_ID_RE.test(artifact.artifactRootId || "") || artifact.path !== `artifact://${artifact.artifactId}` || !HASH_RE.test(artifact.sha256 || "") || !Number.isInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || artifact.sizeBytes > 67108864 || !validDate(artifact.observedAt)) {
      fail("SCHEMA_ARTIFACT", "invalid artifact reference");
    }
    if (normalizeArtifactPath(artifact.relativePath) !== artifact.relativePath) fail("SCHEMA_ARTIFACT", "artifact relativePath is not canonical");
    assertSafeArtifactName(artifact.relativePath);
  }
  assertExactKeys(receipt.evidenceLevel, EVIDENCE_KEYS, "SCHEMA_EVIDENCE", "evidenceLevel");
  if ([...EVIDENCE_KEYS].some((key) => !EVIDENCE_LEVELS.has(receipt.evidenceLevel[key]))) {
    fail("SCHEMA_EVIDENCE", "invalid evidenceLevel");
  }
  const expectedEvidence = evidenceFor(receipt);
  if ([...EVIDENCE_KEYS].some((key) => receipt.evidenceLevel[key] !== expectedEvidence[key])) fail("EVIDENCE_MISMATCH", "evidenceLevel does not match receipt facts");
  assertSafeSummary(receipt.summary);
  assertExactKeys(receipt.result, RESULT_KEYS, "SCHEMA_RESULT", "result");
  if (!receipt.result || !["success", "failure", "unknown"].includes(receipt.result.status) || !(receipt.result.exitCode === null || Number.isInteger(receipt.result.exitCode))) fail("SCHEMA_RESULT", "invalid result");
  assertExactKeys(receipt.privacy, PRIVACY_KEYS, "SCHEMA_PRIVACY", "privacy");
  if (!receipt.privacy || receipt.privacy.chatBodyCaptured !== false || receipt.privacy.artifactBodyCaptured !== false || receipt.privacy.pathMode !== "artifact-id+project-relative" || receipt.privacy.uploaded !== false) fail("SCHEMA_PRIVACY", "invalid privacy envelope");

  if (receipt.eventType === "activity" && (receipt.targetAgent !== null || receipt.parentEventId !== null || receipt.relationType !== "unknown" || receipt.stance !== "unknown")) {
    fail("CONTRACT_ACTIVITY", "activity cannot claim a relation");
  }
  if (receipt.eventType === "handoff_offer" && (!receipt.targetAgent || receipt.parentEventId !== null || receipt.relationType !== "handoff" || receipt.stance !== "unknown" || receipt.artifactRefs.length === 0)) {
    fail("CONTRACT_HANDOFF", "handoff offer requires target and artifact, without parent or default stance");
  }
  if (receipt.eventType === "handoff_response" && (!receipt.targetAgent || !receipt.parentEventId || receipt.relationType !== "response" || !["accept", "disagree", "unknown"].includes(receipt.stance))) {
    fail("CONTRACT_RESPONSE", "handoff response requires target, parent, and explicit response relation");
  }
  if (receipt.eventType === "handoff_response" && receipt.stance === "disagree" && receipt.summary.trim().length < 8) {
    fail("DISAGREEMENT_REASON_REQUIRED", "disagreement requires an explicit reason summary");
  }
  if (receiptHash(receipt) !== receipt.sourceHash) fail("RECEIPT_HASH_MISMATCH", "receipt hash does not match canonical content");
  if (`evt_${receipt.sourceHash.slice(7, 31)}` !== receipt.eventId) fail("EVENT_HASH_MISMATCH", "eventId does not match receipt hash");
  return receipt;
}
