#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function portFrom(argv) {
  const index = argv.indexOf("--port");
  if (index < 0) return 5177;
  const value = Number(argv[index + 1]);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error("--port must be an integer from 1 to 65535");
  return value;
}

function canBind(port) {
  return new Promise((done) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", () => done(false));
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => probe.close(() => done(true)));
  });
}

export async function findAvailablePort(preferred = 5177) {
  for (let port = preferred; port <= Math.min(65535, preferred + 50); port++) {
    if (await canBind(port)) return port;
  }
  throw new Error(`no local port available from ${preferred} to ${Math.min(65535, preferred + 50)}`);
}

export async function startLocalServer(options = {}) {
  const preferred = options.port || 5177;
  const port = await findAvailablePort(preferred);
  const url = `http://127.0.0.1:${port}/`;
  console.log(`daybook ready → ${url}`);
  if (port !== preferred) console.log(`preferred port ${preferred} was occupied; existing service was not accessed or stopped.`);
  console.log("Local data stays git-ignored. Ctrl+C to stop.\n");
  const child = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], {
    cwd: root,
    stdio: "inherit"
  });
  child.on("exit", (code) => process.exit(code || 0));
  process.on("SIGINT", () => {
    child.kill("SIGINT");
    process.exit(0);
  });
  return { child, port, url };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try {
    await startLocalServer({ port: portFrom(process.argv.slice(2)) });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
