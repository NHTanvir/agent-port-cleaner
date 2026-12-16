import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Proc } from "./types.ts";

export interface Entry {
  pid: number;
  start: number;
  port: number;
  cwd: string;
  session: string;
  agent: string;
  recordedAt: string;
}

export const ledgerFile = (): string =>
  join(
    process.env.AGENT_PORT_CLEANER_HOME ??
      join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "agent-port-cleaner"),
    "ledger.json",
  );

export function load(): Entry[] {
  try {
    const data = JSON.parse(readFileSync(ledgerFile(), "utf8")) as Entry[];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function save(entries: Entry[]): void {
  const file = ledgerFile();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(entries, null, 2));
  renameSync(temp, file);
}

/** The same process, not a later one that reused the PID: start times must agree within 2 seconds. */
export function sameProcess(entry: Entry, proc: Proc | undefined): boolean {
  return proc !== undefined && proc.pid === entry.pid && Math.abs(proc.startMs - entry.start) < 2000;
}

export function record(entries: Entry[], found: Omit<Entry, "recordedAt">[]): Entry[] {
  const now = new Date().toISOString();
  const kept = entries.filter((e) => !found.some((f) => f.pid === e.pid && f.port === e.port));
  return [...kept, ...found.map((f) => ({ ...f, recordedAt: now }))];
}

/** Entries whose process is gone or was replaced are dropped. */
export function prune(entries: Entry[], procs: Map<number, Proc>): Entry[] {
  return entries.filter((e) => sameProcess(e, procs.get(e.pid)));
}
