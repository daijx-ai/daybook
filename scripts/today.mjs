#!/usr/bin/env node
// One-command local loop: import passive activity, project an explicitly
// configured receipt ledger, write today's private report, then serve locally.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { beijingDate } from "./beijing-date.mjs";
import { prepareReceiptReport } from "./prepare-receipt-report.mjs";
import { startLocalServer } from "./serve.mjs";

const root = resolve(import.meta.dirname, "..");
const node = process.execPath;

function parseArgs(argv) {
  const options = { prepareOnly: false, skipActivityImport: false, port: 5177, ledgerRoot: null, artifactRoot: root };
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token === "--prepare-only") options.prepareOnly = true;
    else if (token === "--skip-activity-import") options.skipActivityImport = true;
    else if (["--port", "--ledger-root", "--artifact-root"].includes(token)) {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`${token} requires a value`);
      if (token === "--port") {
        options.port = Number(value);
        if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("--port must be an integer from 1 to 65535");
      } else if (token === "--ledger-root") options.ledgerRoot = value;
      else options.artifactRoot = value;
    } else {
      throw new Error(`unknown option: ${token}`);
    }
  }
  return options;
}

function run(script, args = []) {
  const result = spawnSync(node, [resolve(root, script), ...args], {
    cwd: root,
    stdio: "inherit",
    env: process.env
  });
  if (result.status !== 0) process.exit(result.status || 1);
}

function activityCount() {
  try {
    return readFileSync(resolve(root, "data/events.local.jsonl"), "utf8").split(/\r?\n/).filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  if (!options.skipActivityImport) run("scripts/ingest-local.mjs");
  run("scripts/generate-human-report.mjs", [beijingDate(), "--preserve-human"]);
  const receipt = await prepareReceiptReport({ ledgerRoot: options.ledgerRoot, artifactRoot: options.artifactRoot });

  console.log(JSON.stringify({
    mode: "local",
    importedActivityCount: activityCount(),
    relationshipEvidenceFromActivity: "none",
    receiptCount: receipt.receiptCount,
    verifiedRelationCount: receipt.verifiedRelationCount,
    unknownRelationCount: receipt.unknownRelationCount,
    ledger: receipt.ledger,
    synthetic: false,
    externalCallsMade: false
  }, null, 2));

  if (options.prepareOnly) {
    console.log("\ndaybook prepared local activity and receipt projections without starting the server.");
    process.exit(0);
  }

  await startLocalServer({ port: options.port });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
