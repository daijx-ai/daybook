import { fail } from "./errors.mjs";


const SUMMARY_SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9]{12,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/,
  /\bbearer\s+[A-Za-z0-9._-]{8,}\b/i,
  /\b(api[_-]?key|password|passwd|access[_-]?token|secret)\b\s*[:=]\s*\S+/i,
  /-----BEGIN[\s\S]*?PRIVATE KEY-----/
];

const SENSITIVE_BASENAMES = [
  /^credentials?(?:\..+)?$/i,
  /^cookies?(?:\..+)?$/i,
  /^keychain(?:\..+)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^application_default_credentials\.json$/i,
  /^accessTokens\.json$/i,
  /^azureProfile\.json$/i,
  /^config\.json$/i
];

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]);
const SENSITIVE_PATHS = [
  /(?:^|\/)\.docker\/config\.json$/i,
  /(?:^|\/)\.config\/gcloud\//i,
  /(?:^|\/)\.azure\//i,
  /(?:^|\/)\.aws\//i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.ssh\//i
];

export function assertSafeSummary(summary) {
  const value = String(summary || "").trim();
  if (!value) fail("SUMMARY_REQUIRED", "summary must be explicit and non-empty");
  if (value.length > 240) fail("SUMMARY_TOO_LONG", "summary must be 240 characters or fewer");
  if (SUMMARY_SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    fail("PRIVACY_REJECTED", "summary contains credential-shaped text; nothing was recorded");
  }
  return value;
}

export function assertSafeArtifactName(relativePath) {
  const normalized = String(relativePath).replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  const basename = segments.at(-1) || "";
  const extension = basename.includes(".") ? `.${basename.split(".").at(-1).toLowerCase()}` : "";
  const hidden = segments.some((segment) => segment.startsWith("."));
  const sensitive = hidden
    || SENSITIVE_BASENAMES.some((pattern) => pattern.test(basename))
    || SENSITIVE_EXTENSIONS.has(extension)
    || SENSITIVE_PATHS.some((pattern) => pattern.test(normalized));
  if (sensitive) {
    fail("PRIVACY_REJECTED", "artifact path targets a sensitive filename; nothing was read or recorded");
  }
}

export function privacyEnvelope() {
  return {
    chatBodyCaptured: false,
    artifactBodyCaptured: false,
    pathMode: "artifact-id+project-relative",
    uploaded: false
  };
}
