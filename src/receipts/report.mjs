import { mkdir, writeFile } from "node:fs/promises";

import { sha256Text, stableStringify } from "./canonical.mjs";
import { verifyArtifact } from "./artifacts.mjs";
import { fail } from "./errors.mjs";
import { auditParentGraph, defaultLedgerRoot, ledgerPaths, loadArtifactRoots, readReceipts } from "./store.mjs";


export const REPORT_SCHEMA_VERSION = "2.1.0-report";
const LABELS = new Set(["receipt-verified handoff", "explicit declared disagreement", "shared activity", "unknown / unverified"]);
const BEIJING_DATE_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
});

function beijingDate(value) {
  const parts = Object.fromEntries(BEIJING_DATE_FORMAT.formatToParts(new Date(value)).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function relationId(material) {
  return `rel_${sha256Text(stableStringify(material)).slice(0, 20)}`;
}

async function verificationByEvent(artifactRoots, receipts) {
  const entries = await Promise.all(receipts.map(async (receipt) => [
    receipt.eventId,
    await Promise.all(receipt.artifactRefs.map((artifact) => verifyArtifact(artifactRoots, artifact)))
  ]));
  return new Map(entries);
}

function allVerified(results) {
  return results.every((result) => result.status === "verified");
}

function unverifiedReasons(...resultSets) {
  return resultSets.flat().filter((result) => result.status !== "verified").map((result) => result.reason || `${result.status}: handoff unverified`);
}

function sharedArtifact(parent, child) {
  return parent.artifactRefs.find((left) => child.artifactRefs.some((right) => right.artifactId === left.artifactId && right.sha256 === left.sha256));
}

function relationEvidence(parent, child, artifactResults, reasons, derived) {
  return {
    observed: [parent?.sourceLocator, child?.sourceLocator].filter(Boolean),
    derived,
    declared: [
      parent ? `sourceAgent=${parent.sourceAgent}` : null,
      parent ? `targetAgent=${parent.targetAgent}` : null,
      child ? `sourceAgent=${child.sourceAgent}` : null,
      child ? `targetAgent=${child.targetAgent}` : null,
      parent ? `relationType=${parent.relationType}` : null,
      child ? `relationType=${child.relationType}` : null,
      child ? `stance=${child.stance}` : null
    ].filter(Boolean),
    unknown: [...new Set(reasons)],
    artifacts: artifactResults
  };
}

function requiredEvidenceReasons(parent, child) {
  const reasons = [];
  if (!parent || !child) return reasons;
  const requiredParent = ["event", "identity", "occurredAt", "recordedAt", "artifact", "relation", "summary"];
  const requiredChild = ["event", "identity", "occurredAt", "recordedAt", "relation", "stance", "summary"];
  if (child.stance === "accept") requiredChild.push("artifact");
  for (const field of requiredParent) if (parent.evidenceLevel[field] === "unknown") reasons.push(`parent required evidence is unknown: ${field}`);
  for (const field of requiredChild) if (child.evidenceLevel[field] === "unknown") reasons.push(`child required evidence is unknown: ${field}`);
  return reasons;
}

function relationFromChild(parent, child, verification, graphIssues) {
  const parentChecks = parent ? (verification.get(parent.eventId) || []) : [];
  const childChecks = verification.get(child.eventId) || [];
  const reasons = graphIssues.filter((entry) => entry.eventId === child.eventId).map((entry) => entry.reason);
  const derived = [];

  if (!parent) reasons.push("parent receipt missing");
  if (parent && parent.project !== child.project) reasons.push("project mismatch");
  if (parent && parent.targetAgent !== child.sourceAgent) reasons.push("parent target does not match child sourceAgent");
  if (parent && child.targetAgent !== parent.sourceAgent) reasons.push("child target does not match parent sourceAgent");
  if (parent && parent.eventType !== "handoff_offer") reasons.push("parent is not a handoff offer");
  if (child.eventType !== "handoff_response") reasons.push("child is not a handoff response");
  if (parent && new Date(child.occurredAt).getTime() < new Date(parent.occurredAt).getTime()) reasons.push("response predates handoff offer");
  if (parent && new Date(child.recordedAt).getTime() < new Date(parent.recordedAt).getTime()) reasons.push("recordedAt predates parent receipt");
  reasons.push(...requiredEvidenceReasons(parent, child));
  reasons.push(...unverifiedReasons(parentChecks, childChecks));

  if (parent) derived.push(`parent chain: ${parent.eventId} -> ${child.eventId}`);
  const common = parent ? sharedArtifact(parent, child) : null;
  if (common) derived.push(`artifact identity/hash matches: ${common.path} @ ${common.sha256}`);

  let label = "unknown / unverified";
  if (reasons.length === 0 && child.stance === "disagree" && child.evidenceLevel.stance === "declared" && child.summary.trim()) {
    label = "explicit declared disagreement";
    derived.push("valid receipt chain plus explicitly declared disagree stance; correctness remains unknown");
  } else if (reasons.length === 0 && child.stance === "accept" && common && allVerified(parentChecks) && allVerified(childChecks)) {
    label = "receipt-verified handoff";
    derived.push("verified receipt chain, symmetric declared Agents, and current matching artifact bytes");
  } else if (reasons.length === 0 && child.stance === "accept" && !common) {
    reasons.push("artifact identity/hash mismatch; handoff unverified");
  } else if (reasons.length === 0 && child.stance === "unknown") {
    reasons.push("response stance is unknown; handoff unverified");
  }

  const artifactResults = [
    ...parentChecks.map((result) => ({ eventId: parent.eventId, ...result })),
    ...childChecks.map((result) => ({ eventId: child.eventId, ...result }))
  ];
  const relationVerified = label === "receipt-verified handoff" || label === "explicit declared disagreement";
  return {
    relationId: relationId({ parent: parent?.eventId || null, child: child.eventId, label }),
    label,
    project: child.project,
    sourceAgent: parent?.sourceAgent || "unknown",
    targetAgent: child.sourceAgent,
    participants: [parent?.sourceAgent, child.sourceAgent].filter(Boolean).map((agent) => ({ agent, identityEvidence: "declared", authenticated: false })),
    parentEventId: parent?.eventId || child.parentEventId,
    childEventId: child.eventId,
    operationIds: { parent: parent?.operationId || null, child: child.operationId },
    occurredAt: { parent: parent?.occurredAt || null, child: child.occurredAt },
    recordedAt: { parent: parent?.recordedAt || null, child: child.recordedAt },
    calendarDate: beijingDate(child.occurredAt),
    summary: child.summary,
    verification: {
      identity: "declared",
      identityAuthenticated: false,
      receiptChain: relationVerified ? "verified" : "unverified",
      artifactBytes: relationVerified && allVerified([...parentChecks, ...childChecks]) ? "verified" : "unknown"
    },
    evidenceLevel: {
      identity: "declared",
      relation: label === "receipt-verified handoff" ? "derived" : label === "explicit declared disagreement" ? "declared" : "unknown",
      parentChain: parent ? "observed/derived" : "unknown",
      occurredAt: "declared",
      recordedAt: "observed",
      stance: child.evidenceLevel.stance,
      summary: child.evidenceLevel.summary
    },
    evidence: relationEvidence(parent, child, artifactResults, reasons, derived)
  };
}

export async function buildReport(artifactRoot, options = {}) {
  const ledgerRoot = options.ledgerRoot || defaultLedgerRoot(artifactRoot);
  const receipts = await readReceipts(ledgerRoot);
  const artifactRoots = await loadArtifactRoots(ledgerRoot);
  const verification = await verificationByEvent(artifactRoots, receipts);
  const graphIssues = auditParentGraph(receipts, options);
  const byId = new Map(receipts.map((receipt) => [receipt.eventId, receipt]));
  const consumed = new Set();
  const relations = [];

  for (const child of receipts.filter((receipt) => receipt.parentEventId)) {
    const parent = byId.get(child.parentEventId);
    relations.push(relationFromChild(parent, child, verification, graphIssues));
    consumed.add(child.eventId);
    if (parent) consumed.add(parent.eventId);
  }

  const candidates = receipts.filter((receipt) => !consumed.has(receipt.eventId));
  const groups = new Map();
  for (const receipt of candidates) {
    const date = beijingDate(receipt.occurredAt);
    const key = `${date}|${receipt.project}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(receipt);
  }

  for (const [key, group] of groups) {
    const participants = [...new Set(group.map((receipt) => receipt.sourceAgent))].sort();
    if (participants.length >= 2) {
      const [date, project] = key.split("|");
      relations.push({
        relationId: relationId({ key, events: group.map((receipt) => receipt.eventId), label: "shared activity" }),
        label: "shared activity",
        project,
        participants: participants.map((agent) => ({ agent, identityEvidence: "declared", authenticated: false })),
        parentEventId: null,
        childEventId: null,
        operationIds: { events: group.map((receipt) => receipt.operationId) },
        occurredAt: { date },
        recordedAt: { events: group.map((receipt) => receipt.recordedAt) },
        calendarDate: date,
        summary: `${participants.length} declared Agent identities recorded activity in the same project and calendar date; no relationship is claimed.`,
        verification: { identity: "declared", identityAuthenticated: false, receiptChain: "not-applicable", artifactBytes: "not-required" },
        evidenceLevel: { identity: "declared", relation: "derived", parentChain: "unknown", occurredAt: "declared", recordedAt: "observed", stance: "unknown", summary: "derived" },
        evidence: {
          observed: group.map((receipt) => receipt.sourceLocator),
          derived: [`same project=${project}`, `same Asia/Shanghai date=${date}`],
          declared: participants.map((agent) => `participant=${agent}`),
          unknown: ["no parentEventId, reciprocal receipt, collaboration, agreement, disagreement, or handoff is proven"],
          artifacts: group.flatMap((receipt) => (verification.get(receipt.eventId) || []).map((result) => ({ eventId: receipt.eventId, ...result })))
        }
      });
      group.forEach((receipt) => consumed.add(receipt.eventId));
    }
  }

  for (const receipt of receipts.filter((entry) => !consumed.has(entry.eventId))) {
    const artifactResults = (verification.get(receipt.eventId) || []).map((result) => ({ eventId: receipt.eventId, ...result }));
    relations.push({
      relationId: relationId({ event: receipt.eventId, label: "unknown / unverified" }),
      label: "unknown / unverified",
      project: receipt.project,
      participants: [{ agent: receipt.sourceAgent, identityEvidence: "declared", authenticated: false }],
      parentEventId: receipt.parentEventId,
      childEventId: null,
      operationIds: { parent: null, child: receipt.operationId },
      occurredAt: { event: receipt.occurredAt },
      recordedAt: { event: receipt.recordedAt },
      calendarDate: beijingDate(receipt.occurredAt),
      summary: receipt.summary,
      verification: { identity: "declared", identityAuthenticated: false, receiptChain: "verified", artifactBytes: allVerified(artifactResults) ? "verified" : "unknown" },
      evidenceLevel: { identity: "declared", relation: "unknown", parentChain: "unknown", occurredAt: "declared", recordedAt: "observed", stance: receipt.evidenceLevel.stance, summary: receipt.evidenceLevel.summary },
      evidence: {
        observed: [receipt.sourceLocator],
        derived: [],
        declared: receipt.relationType === "unknown" ? [`sourceAgent=${receipt.sourceAgent}`] : [`sourceAgent=${receipt.sourceAgent}`, `relationType=${receipt.relationType}`],
        unknown: ["no valid reciprocal receipt chain"],
        artifacts: artifactResults
      }
    });
  }

  for (const relation of relations) {
    if (!LABELS.has(relation.label)) throw new Error(`unsupported relationship label: ${relation.label}`);
    if (relation.label === "shared activity" && (Object.hasOwn(relation, "fromAgent") || Object.hasOwn(relation, "toAgent") || Object.hasOwn(relation, "sourceAgent") || Object.hasOwn(relation, "targetAgent"))) {
      throw new Error("shared activity must use neutral participants");
    }
  }

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    formatVersion: "1.0",
    sourceLedger: "ledger://events.jsonl",
    generatedFromReceiptHash: receipts.at(-1)?.sourceHash || null,
    receiptCount: receipts.length,
    relationCount: relations.length,
    graphIssues,
    relations
  };
  return validateReport(report);
}

export function validateReport(report) {
  const topKeys = ["formatVersion", "generatedFromReceiptHash", "graphIssues", "receiptCount", "relationCount", "relations", "schemaVersion", "sourceLedger"];
  if (!report || typeof report !== "object" || Array.isArray(report) || Object.keys(report).sort().join("|") !== topKeys.join("|")) {
    fail("REPORT_SCHEMA", "report has missing or unsupported top-level fields");
  }
  if (report.schemaVersion !== REPORT_SCHEMA_VERSION || report.formatVersion !== "1.0" || report.sourceLedger !== "ledger://events.jsonl") {
    fail("REPORT_SCHEMA", "report version or source locator is invalid");
  }
  if (!Number.isInteger(report.receiptCount) || report.receiptCount < 0 || !Number.isInteger(report.relationCount) || report.relationCount !== report.relations?.length || !Array.isArray(report.graphIssues)) {
    fail("REPORT_SCHEMA", "report counts or arrays are invalid");
  }
  for (const relation of report.relations) {
    if (!LABELS.has(relation.label) || !Array.isArray(relation.participants) || relation.participants.length === 0) fail("REPORT_SCHEMA", "report relation is invalid");
    if (!relation.operationIds || !relation.recordedAt) fail("REPORT_SCHEMA", "report relation lacks operation or recorded-time evidence");
    if (relation.participants.some((entry) => entry.identityEvidence !== "declared" || entry.authenticated !== false)) fail("REPORT_SCHEMA", "all Agent identities must remain declared and unauthenticated");
    if (Object.hasOwn(relation, "fromAgent") || Object.hasOwn(relation, "toAgent")) fail("REPORT_SCHEMA", "directional legacy Agent fields are forbidden");
    if (relation.label === "shared activity" && (Object.hasOwn(relation, "sourceAgent") || Object.hasOwn(relation, "targetAgent"))) fail("REPORT_SCHEMA", "shared activity must use neutral participants");
    if (relation.label === "receipt-verified handoff" && (relation.verification?.receiptChain !== "verified" || relation.verification?.artifactBytes !== "verified" || relation.verification?.identityAuthenticated !== false)) {
      fail("REPORT_SCHEMA", "receipt-verified handoff lacks required verification evidence");
    }
  }
  return report;
}

function renderArtifacts(artifacts) {
  if (!artifacts.length) return ["- Artifact evidence: none"];
  return artifacts.map((artifact) => `- Artifact evidence: ${artifact.path} — ${artifact.status} — ${artifact.sha256 || artifact.expectedHash || "unknown"}`);
}

export function renderMarkdown(report) {
  const lines = [
    "# Daybook receipt evidence report",
    "",
    `- Report schema: ${report.schemaVersion}`,
    `- Format version: ${report.formatVersion}`,
    `- Receipt count: ${report.receiptCount}`,
    `- Relation count: ${report.relationCount}`,
    `- Source ledger: ${report.sourceLedger}`,
    `- Generated from: ${report.generatedFromReceiptHash || "none"}`
  ];
  if (!report.relations.length) lines.push("", "No receipts yet. Relationship state: unknown / unverified.");
  for (const relation of report.relations) {
    lines.push(
      "",
      `## ${relation.label}`,
      "",
      `- Relation ID: ${relation.relationId}`,
      `- Project: ${relation.project}`,
      `- Participants: ${relation.participants.map((item) => item.agent).join(", ") || "none"}`,
      ...(relation.sourceAgent ? [`- Source Agent: ${relation.sourceAgent}`, `- Target Agent: ${relation.targetAgent}`] : []),
      `- Parent event: ${relation.parentEventId || "none"}`,
      `- Child event: ${relation.childEventId || "none"}`,
      `- Operation IDs: ${Object.values(relation.operationIds).flat().filter(Boolean).join(", ") || "none"}`,
      `- Calendar date (Asia/Shanghai): ${relation.calendarDate}`,
      `- OccurredAt: ${JSON.stringify(relation.occurredAt)}`,
      `- RecordedAt: ${JSON.stringify(relation.recordedAt)}`,
      `- Agent identity: ${relation.verification.identity}`,
      `- Identity authenticated: ${relation.verification.identityAuthenticated ? "yes" : "no"}`,
      `- Receipt chain: ${relation.verification.receiptChain}`,
      `- Artifact bytes: ${relation.verification.artifactBytes}`,
      `- Relation evidence level: ${relation.evidenceLevel.relation}`,
      `- OccurredAt evidence: ${relation.evidenceLevel.occurredAt}`,
      `- RecordedAt evidence: ${relation.evidenceLevel.recordedAt}`,
      `- Stance evidence: ${relation.evidenceLevel.stance}`,
      `- Summary: ${relation.summary}`,
      ...relation.evidence.observed.map((item) => `- Observed: ${item}`),
      ...relation.evidence.derived.map((item) => `- Derived: ${item}`),
      ...relation.evidence.declared.map((item) => `- Declared: ${item}`),
      ...relation.evidence.unknown.map((item) => `- Unknown / failure: ${item}`),
      ...renderArtifacts(relation.evidence.artifacts)
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function writeReport(artifactRoot, options = {}) {
  const ledgerRoot = options.ledgerRoot || defaultLedgerRoot(artifactRoot);
  const report = await buildReport(artifactRoot, { ...options, ledgerRoot });
  const paths = ledgerPaths(ledgerRoot);
  await mkdir(paths.reports, { recursive: true });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const markdown = renderMarkdown(report);
  await writeFile(paths.reportJson, json, "utf8");
  await writeFile(paths.reportMarkdown, markdown, "utf8");
  return { report, json, markdown, paths };
}
