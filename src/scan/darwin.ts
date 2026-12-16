import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Listener, Proc, Snapshot } from "../types.ts";

const run = promisify(execFile);

/** `lsof -F pcn` output: p<pid>, c<command>, n<address:port> lines. */
export function parseLsof(text: string): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) {
      const m = /^n(.*):(\d+)$/.exec(line);
      if (!m) continue;
      const key = `${pid}:${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ port: Number(m[2]), pid, address: m[1] as string });
    }
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps -o pid=,ppid=,lstart=,user=,command=` lines, e.g. `4121 1 Mon Dec 14 10:00:00 2026 me node vite`. */
export function parsePs(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split("\n")) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\S+)\s+(.*)$/.exec(
        line,
      );
    if (!m) continue;
    const month = MONTHS.indexOf(m[3] as string);
    out.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      user: m[9] as string,
      command: m[10] as string,
      startMs: new Date(
        Number(m[8]),
        month,
        Number(m[4]),
        Number(m[5]),
        Number(m[6]),
        Number(m[7]),
      ).getTime(),
    });
  }
  return out;
}

/** `lsof -d cwd -F pn` output: p<pid> then n<path>. */
export function parseCwds(text: string): Map<number, string> {
  const map = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) map.set(pid, line.slice(1));
  }
  return map;
}

export async function snapshotDarwin(): Promise<Snapshot> {
  const lsof = (
    await run("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], { maxBuffer: 64 << 20 }).catch(
      (e: { stdout?: string }) => ({ stdout: e.stdout ?? "" }),
    )
  ).stdout;
  const listeners = parseLsof(lsof);
  const ps = (await run("ps", ["-A", "-o", "pid=,ppid=,lstart=,user=,command="], { maxBuffer: 64 << 20 }))
    .stdout;
  const procs = new Map(parsePs(ps).map((p) => [p.pid, p]));
  const pids = [...new Set(listeners.map((l) => l.pid))];
  if (pids.length > 0) {
    const cwds = parseCwds(
      (
        await run("lsof", ["-a", "-d", "cwd", "-F", "pn", "-p", pids.join(",")]).catch(
          (e: { stdout?: string }) => ({ stdout: e.stdout ?? "" }),
        )
      ).stdout,
    );
    for (const [pid, cwd] of cwds) {
      const p = procs.get(pid);
      if (p) p.cwd = cwd;
    }
  }
  return { procs, listeners };
}
