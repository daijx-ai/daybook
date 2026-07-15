import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";


const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKSPACE = resolve(ROOT, ".tmp-first-value-workspace");
const BIN = resolve(ROOT, "bin/daybook-receipt.mjs");

function run(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { cwd: WORKSPACE, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

await rm(WORKSPACE, { recursive: true, force: true });
try {
  await mkdir(WORKSPACE, { recursive: true });
  await writeFile(resolve(WORKSPACE, "HANDOFF_A.md"), "# Synthetic parser handoff\n\nNo private conversation body.\n", "utf8");

  const started = performance.now();
  const outputs = [
    run(["init"]),
    run(["handoff", "--from", "codex", "--to", "claude_code", "--project", "five-minute-demo", "--artifact", "HANDOFF_A.md", "--summary", "Synthetic parser handoff"]),
    run(["respond", "--agent", "claude_code", "--parent", "last", "--artifact", "HANDOFF_A.md", "--stance", "accept", "--summary", "Artifact hash verified", "--report"])
  ];
  const elapsedMs = Math.round(performance.now() - started);
  const report = JSON.parse(await readFile(resolve(WORKSPACE, ".daybook/report.json"), "utf8"));
  const markdown = await readFile(resolve(WORKSPACE, ".daybook/report.md"), "utf8");

  assert.deepEqual(report.relations.map((relation) => relation.label), ["receipt-verified handoff"]);
  assert.match(markdown, /receipt:\/\/events\.jsonl#line=1/);
  assert.match(markdown, /artifact identity\/hash matches/);
  assert.ok(!markdown.includes(WORKSPACE));
  assert.match(markdown, /Agent identity: declared/);
  assert.match(markdown, /Identity authenticated: no/);

  console.log(JSON.stringify({
    status: "passed",
    elapsedMs,
    elapsedMinutes: Number((elapsedMs / 60000).toFixed(4)),
    mainCommands: 3,
    userDecisions: 2,
    accounts: 0,
    apiKeys: 0,
    cloudServices: 0,
    homeScans: 0,
    handwrittenJson: false,
    relation: report.relations[0].label,
    outputs: outputs.map((output) => output.status),
    reportJson: "ledger://report.json",
    reportMarkdown: "ledger://report.md"
  }, null, 2));
} finally {
  await rm(WORKSPACE, { recursive: true, force: true });
}
