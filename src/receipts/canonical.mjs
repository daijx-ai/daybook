import { createHash } from "node:crypto";


export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export function sha256Text(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function receiptHash(receipt) {
  const { eventId: _eventId, sourceHash: _sourceHash, ...body } = receipt;
  return `sha256:${sha256Text(stableStringify(body))}`;
}

export function idempotencyKey(input) {
  const normalizedArtifacts = (input.artifactRefs || []).map(({ artifactId, artifactRootId, relativePath, sha256, sizeBytes }) => ({ artifactId, artifactRootId, relativePath, sha256, sizeBytes }));
  const material = {
    operationId: input.operationId,
    sourceAgent: input.sourceAgent,
    targetAgent: input.targetAgent,
    project: input.project,
    eventType: input.eventType,
    parentEventId: input.parentEventId,
    relationType: input.relationType,
    stance: input.stance,
    summary: input.summary,
    result: input.result,
    artifactRefs: normalizedArtifacts
  };
  return `idem_${sha256Text(stableStringify(material)).slice(0, 24)}`;
}
