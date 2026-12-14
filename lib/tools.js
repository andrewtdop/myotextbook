// ---- external command-line tools (pandoc, tectonic, poppler, qpdf, ImageMagick) ----
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

// Checked after PATH, because services (pm2, systemd, launchd) often start with a minimal PATH
const EXTRA_DIRS = [
  "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/Library/TeX/texbin",
  path.join(os.homedir(), ".cargo", "bin"), path.join(os.homedir(), ".local", "bin")
];

const found = new Map(); // name -> absolute path (misses aren't cached, so installing a tool needs no restart)

// Absolute path of an executable, or null. Searches in-process: `command -v` is a shell
// builtin and can't be spawned on most Linux systems.
export function findTool(name) {
  if (found.has(name)) return found.get(name);
  const dirs = [...(process.env.PATH || "").split(path.delimiter).filter(Boolean), ...EXTRA_DIRS];
  const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const dir of dirs) {
    for (const n of names) {
      const candidate = path.join(dir, n);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (!fs.statSync(candidate).isFile()) continue;
        found.set(name, candidate);
        return candidate;
      } catch { /* keep looking */ }
    }
  }
  return null;
}

// Run a command without blocking the event loop. Resolves { out, err, code }; rejects on a
// missing binary, a timeout, or an exit code outside okCodes.
export function run(cmd, args, { okCodes = [0], timeoutMs = 120_000, input = null, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(findTool(cmd) || cmd, args, {
      cwd, timeout: timeoutMs, killSignal: "SIGKILL",
      stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"]
    });
    const out = [], err = [];
    child.stdout.on("data", d => out.push(d));
    child.stderr.on("data", d => err.push(d));
    child.on("error", e => reject(new Error(`${path.basename(cmd)} could not be started: ${e.message}`)));
    child.on("close", (code, signal) => {
      const stderr = Buffer.concat(err).toString("utf8");
      if (okCodes.includes(code)) return resolve({ out: Buffer.concat(out).toString("utf8"), err: stderr, code });
      const why = signal ? `stopped after ${Math.round(timeoutMs / 1000)}s` : `exit code ${code}`;
      reject(new Error(`${path.basename(cmd)} failed (${why})\n${stderr.slice(-4000)}`));
    });
    if (input != null) {
      child.stdin.on("error", () => {}); // EPIPE if the tool exits early; "close" reports the failure
      child.stdin.end(input);
    }
  });
}

// Map over items with at most `limit` running at once, keeping result order.
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }));
  return results;
}
