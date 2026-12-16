import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Listener, Proc, Snapshot } from "../types.ts";

export interface TcpRow {
  port: number;
  inode: number;
  address: string;
}

/** LISTEN rows (state 0A) of /proc/net/tcp or tcp6. */
export function parseProcNetTcp(text: string): TcpRow[] {
  const rows: TcpRow[] = [];
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    const [addr, port] = (f[1] as string).split(":");
    rows.push({ port: Number.parseInt(port as string, 16), inode: Number(f[9]), address: addr as string });
  }
  return rows;
}

function readSafe(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Fields after the `(comm)` of /proc/<pid>/stat; the name may contain spaces and parentheses. */
export function parseStat(text: string): { ppid: number; startTicks: number } | null {
  const end = text.lastIndexOf(")");
  if (end === -1) return null;
  const rest = text.slice(end + 2).split(" ");
  const ppid = Number(rest[1]);
  const startTicks = Number(rest[19]);
  return Number.isFinite(ppid) && Number.isFinite(startTicks) ? { ppid, startTicks } : null;
}

function users(root: string): Map<number, string> {
  const map = new Map<number, string>();
  const passwd = readSafe(join(root, "..", "etc", "passwd")) ?? readSafe("/etc/passwd") ?? "";
  for (const line of passwd.split("\n")) {
    const p = line.split(":");
    if (p.length > 2) map.set(Number(p[2]), p[0] as string);
  }
  return map;
}

const CLK_TCK = 100;

/** Processes and listening TCP sockets from a /proc tree (a path other than /proc is used by tests). */
export function snapshotLinux(proc = "/proc"): Snapshot {
  const btime = Number((/^btime\s+(\d+)/m.exec(readSafe(join(proc, "stat")) ?? "") ?? [])[1] ?? 0);
  const names = users(proc);
  const procs = new Map<number, Proc>();
  const inodeOwner = new Map<number, number>();
  for (const entry of readdirSync(proc)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    const dir = join(proc, entry);
    const stat = parseStat(readSafe(join(dir, "stat")) ?? "");
    if (!stat) continue;
    const cmdline = (readSafe(join(dir, "cmdline")) ?? "").split("\0").filter(Boolean).join(" ");
    const comm = (readSafe(join(dir, "comm")) ?? "").trim();
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(join(dir, "cwd"));
    } catch {
      cwd = undefined;
    }
    let uid = 0;
    const status = /^Uid:\s+(\d+)/m.exec(readSafe(join(dir, "status")) ?? "");
    if (status) uid = Number(status[1]);
    else {
      try {
        uid = statSync(dir).uid;
      } catch {
        uid = 0;
      }
    }
    procs.set(pid, {
      pid,
      ppid: stat.ppid,
      user: names.get(uid) ?? String(uid),
      command: cmdline || comm,
      cwd,
      startMs: (btime + stat.startTicks / CLK_TCK) * 1000,
    });
    try {
      for (const fd of readdirSync(join(dir, "fd"))) {
        const target = readlinkSync(join(dir, "fd", fd));
        const m = /^socket:\[(\d+)\]$/.exec(target);
        if (m) inodeOwner.set(Number(m[1]), pid);
      }
    } catch {
      // not ours to read
    }
  }
  const rows = [
    ...parseProcNetTcp(readSafe(join(proc, "net", "tcp")) ?? ""),
    ...parseProcNetTcp(readSafe(join(proc, "net", "tcp6")) ?? ""),
  ];
  const seen = new Set<string>();
  const listeners: Listener[] = [];
  for (const row of rows) {
    const pid = inodeOwner.get(row.inode);
    if (pid === undefined) continue;
    const key = `${pid}:${row.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    listeners.push({ port: row.port, pid, address: row.address });
  }
  return { procs, listeners };
}
