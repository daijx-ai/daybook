import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { fail } from "./errors.mjs";
import { assertSafeArtifactName } from "./privacy.mjs";


export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
export const ARTIFACT_ROOT_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;

function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function normalizeArtifactPath(input) {
  const raw = String(input || "").trim();
  if (!raw) fail("ARTIFACT_PATH_REQUIRED", "artifact path is required");
  if (raw.includes("\0") || isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw)) {
    fail("PATH_ESCAPE", "artifact path must be project-relative");
  }
  const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "");
  const parts = normalized.split("/");
  if (!normalized || parts.some((part) => !part || part === "..")) fail("PATH_ESCAPE", "artifact path contains an unsafe segment");
  assertSafeArtifactName(normalized);
  return normalized;
}

export function normalizeArtifactId(input, fallbackPath) {
  const value = String(input || fallbackPath || "").trim().replaceAll("\\", "/");
  if (!ARTIFACT_ID_RE.test(value) || value.split("/").some((part) => !part || part === "..")) {
    fail("ARTIFACT_ID_INVALID", "artifactId must be a safe non-private slug/path");
  }
  return value;
}

function validateRootId(value) {
  const rootId = String(value || "default");
  if (!ARTIFACT_ROOT_ID_RE.test(rootId)) fail("ARTIFACT_ROOT_ID_INVALID", "artifact root id must be a safe slug");
  return rootId;
}

async function hashHandle(handle) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return `sha256:${hash.digest("hex")}`;
}

export async function observeArtifact(artifactRoot, inputPath, observedAt = new Date().toISOString(), options = {}) {
  const relativePath = normalizeArtifactPath(inputPath);
  const artifactRootId = validateRootId(options.artifactRootId || "default");
  const artifactId = normalizeArtifactId(options.artifactId, relativePath);
  const root = await realpath(artifactRoot);
  const lexical = resolve(root, relativePath);
  if (!isInside(root, lexical)) fail("PATH_ESCAPE", "artifact path escapes the artifact root");

  let linkInfo;
  try {
    linkInfo = await lstat(lexical);
  } catch {
    fail("ARTIFACT_MISSING", "artifact does not exist");
  }
  if (linkInfo.isSymbolicLink()) fail("SYMLINK_REJECTED", "artifact symlinks are rejected before opening");

  let handle;
  try {
    handle = await open(lexical, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === "ENOENT") fail("ARTIFACT_MISSING", "artifact does not exist");
    if (error.code === "ELOOP") fail("SYMLINK_REJECTED", "artifact symlinks are rejected before opening");
    throw error;
  }

  try {
    const before = await handle.stat();
    if (!before.isFile()) fail("ARTIFACT_NOT_FILE", "artifact must be a regular file");
    if (before.size > MAX_ARTIFACT_BYTES) fail("ARTIFACT_TOO_LARGE", `artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`);
    const sha256 = await hashHandle(handle);
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
      fail("ARTIFACT_CHANGED_DURING_HASH", "artifact changed while it was being hashed");
    }
    return {
      artifactId,
      artifactRootId,
      path: `artifact://${artifactId}`,
      relativePath,
      sha256,
      sizeBytes: before.size,
      observedAt
    };
  } finally {
    await handle.close();
  }
}

export async function verifyArtifact(artifactRoots, artifactRef) {
  const root = artifactRoots.get(artifactRef.artifactRootId);
  if (!root) {
    return {
      status: "unavailable",
      path: artifactRef.path,
      expectedHash: artifactRef.sha256,
      reason: `artifact root ${artifactRef.artifactRootId} is not registered; handoff unverified`
    };
  }
  try {
    const current = await observeArtifact(root, artifactRef.relativePath, artifactRef.observedAt, {
      artifactId: artifactRef.artifactId,
      artifactRootId: artifactRef.artifactRootId
    });
    if (current.sha256 !== artifactRef.sha256 || current.sizeBytes !== artifactRef.sizeBytes) {
      return {
        status: "stale",
        path: artifactRef.path,
        expectedHash: artifactRef.sha256,
        currentHash: current.sha256,
        reason: "receipt mismatch: artifact bytes changed; evidence stale"
      };
    }
    return { status: "verified", path: artifactRef.path, artifactRootId: artifactRef.artifactRootId, sha256: artifactRef.sha256 };
  } catch (error) {
    if (error.code === "ARTIFACT_MISSING") {
      return { status: "missing", path: artifactRef.path, expectedHash: artifactRef.sha256, reason: "receipt mismatch: artifact missing; evidence stale" };
    }
    return { status: "invalid", path: artifactRef.path, expectedHash: artifactRef.sha256, reason: `${error.code || "ARTIFACT_INVALID"}: handoff unverified` };
  }
}
