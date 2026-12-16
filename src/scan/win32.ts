import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Listener, Proc, Snapshot } from "../types.ts";

const run = promisify(execFile);

/** `netstat -ano` LISTENING rows. */
export function parseNetstat(text: string): Listener[] {
  const out: Listener[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
    if (!m) continue;
    const key = `${m[3]}:${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ port: Number(m[2]), pid: Number(m[3]), address: m[1] as string });
  }
  return out;
}

/** `tasklist /fo csv /nh` rows: image name by pid. */
export function parseTasklist(text: string): Map<number, string> {
  const map = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^"([^"]*)","(\d+)"/.exec(line);
    if (m) map.set(Number(m[2]), m[1] as string);
  }
  return map;
}

function cimDate(value: unknown): number {
  const text = typeof value === "string" ? value : ((value as { value?: string } | undefined)?.value ?? "");
  const net = /\/Date\((\d+)\)\//.exec(text);
  if (net) return Number(net[1]);
  const wmi = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(text);
  return wmi
    ? new Date(
        Number(wmi[1]),
        Number(wmi[2]) - 1,
        Number(wmi[3]),
        Number(wmi[4]),
        Number(wmi[5]),
        Number(wmi[6]),
      ).getTime()
    : 0;
}

/** `Get-CimInstance Win32_Process | ConvertTo-Json` output. */
export function parseCim(json: string): Proc[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  const rows = (Array.isArray(data) ? data : [data]) as Record<string, unknown>[];
  return rows.map((r) => ({
    pid: Number(r.ProcessId),
    ppid: Number(r.ParentProcessId),
    user: String(r.User ?? ""),
    command: String(r.CommandLine ?? r.Name ?? ""),
    startMs: cimDate(r.CreationDate),
  }));
}

export async function snapshotWin32(): Promise<Snapshot> {
  const netstat = (await run("netstat", ["-ano", "-p", "TCP"], { maxBuffer: 64 << 20 })).stdout;
  const listeners = parseNetstat(netstat);
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name,CreationDate | ConvertTo-Json -Compress";
  const cim = (
    await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { maxBuffer: 64 << 20 })
  ).stdout;
  const procs = new Map(parseCim(cim).map((p) => [p.pid, p]));
  const me = process.env.USERNAME ?? "";
  for (const p of procs.values()) p.user = me;
  return { procs, listeners };
}
