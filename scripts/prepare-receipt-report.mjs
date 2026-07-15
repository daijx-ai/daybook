#!/usr/bin/env node
import { writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import { REPORT_SCHEMA_VERSION, buildReport, validateReport } from "../src/receipts/report.mjs";

const root = resolve(import.meta.dirname, "..");
const outputPath = resolve(root, "data/receipt-report.local.json");

function optionsFrom(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`--${key} requires a value`);
    options[key] = value;
    index++;
  }
  return options;
}

function emptyReport() {
  return validateReport({
    schemaVersion: REPORT_SCHEMA_VERSION,
    formatVersion: "1.0",
    sourceLedger: "ledger://events.jsonl",
    generatedFromReceiptHash: null,
    receiptCount: 0,
    relationCount: 0,
    graphIssues: [],
    relations: []
  });
}

export async function prepareReceiptReport(options = {}) {
  const artifactRoot = resolve(options.artifactRoot || root);
  const ledgerRoot = options.ledgerRoot
    ? (isAbsolute(options.ledgerRoot) ? resolve(options.ledgerRoot) : resolve(root, options.ledgerRoot))
    : null;
  const report = ledgerRoot ? await buildReport(artifactRoot, { ledgerRoot }) : emptyReport();
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const verified = report.relations.filter((relation) => ["receipt-verified handoff", "explicit declared disagreement"].includes(relation.label)).length;
  const unknown = report.relations.filter((relation) => relation.label === "unknown / unverified").length;
  return {
    status: "prepared",
    output: "data/receipt-report.local.json",
    ledger: ledgerRoot ? "configured shared ledger" : "not configured",
    receiptCount: report.receiptCount,
    verifiedRelationCount: verified,
    unknownRelationCount: unknown,
    externalCallsMade: false
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    const options = optionsFrom(process.argv.slice(2));
    const result = await prepareReceiptReport({
      ledgerRoot: options["ledger-root"],
      artifactRoot: options["artifact-root"]
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ status: "failed", code: error.code || "RECEIPT_PROJECTION_FAILED", message: error.message, externalCallsMade: false }, null, 2));
    process.exitCode = 1;
  }
}
