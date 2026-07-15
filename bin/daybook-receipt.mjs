#!/usr/bin/env node
import { executeCli } from "../src/receipts/cli.mjs";

try {
  const result = await executeCli(process.argv.slice(2));
  if (result.status === "help") console.log(result.text);
  else if (result.status === "version") console.log(result.version);
  else console.log(JSON.stringify(result, null, 2));
  if (result.status === "failed") process.exitCode = 1;
} catch (error) {
  console.error(JSON.stringify({
    status: "failed",
    code: error.code || "UNEXPECTED_ERROR",
    message: error.message,
    externalCallsMade: false
  }, null, 2));
  process.exitCode = 1;
}
