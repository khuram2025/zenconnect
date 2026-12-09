/** Small rotating log in the app's data folder (logs/main.log), for support. */
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

let file: string | null = null;

export function initLog(dir: string) {
  mkdirSync(dir, { recursive: true });
  file = join(dir, "main.log");
  try {
    if (statSync(file).size > 2_000_000) renameSync(file, join(dir, "main.old.log"));
  } catch {
    /* no log yet */
  }
}

export function log(level: "info" | "warn" | "error", msg: string, extra?: unknown) {
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${msg}${extra !== undefined ? ` ${extra instanceof Error ? extra.stack ?? extra.message : JSON.stringify(extra)}` : ""}\n`;
  if (process.env.ZC_LOG_STDOUT || !file) process.stdout.write(line);
  if (file) {
    try {
      appendFileSync(file, line);
    } catch {
      /* disk full or read-only */
    }
  }
}
