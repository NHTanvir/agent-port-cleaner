import { type Entry, sameProcess } from "./ledger.ts";
import { assess, insideProject } from "./safety.ts";
import { agentAncestor } from "./tree.ts";
import type { Snapshot } from "./types.ts";

export interface Row {
  port: number;
  pid: number;
  user: string;
  command: string;
  cwd: string | null;
  started: string;
  ageMs: number;
  agent: string | null;
  agentSession: string | null;
  stale: boolean;
  inProject: boolean;
  safeToKill: boolean;
  reason: string | null;
}

export interface InspectContext {
  user: string;
  projectRoot: string;
  ledger: Entry[];
  extraDenylist?: string[];
  force?: boolean;
  now?: number;
  selfPid?: number;
}

/** One row per listening port, joined with its process, agent ancestry, ledger entry and safety verdict. */
export function inspect(snap: Snapshot, ctx: InspectContext): Row[] {
  const now = ctx.now ?? Date.now();
  const rows: Row[] = [];
  for (const l of snap.listeners) {
    const proc = snap.procs.get(l.pid);
    if (!proc) continue;
    const entry = ctx.ledger.find((e) => e.pid === l.pid && e.port === l.port && sameProcess(e, proc));
    const ancestor = agentAncestor(snap.procs, l.pid);
    const verdict = assess(
      proc,
      {
        user: ctx.user,
        projectRoot: ctx.projectRoot,
        procs: snap.procs,
        extraDenylist: ctx.extraDenylist,
        selfPid: ctx.selfPid,
      },
      ctx.force ?? false,
    );
    rows.push({
      port: l.port,
      pid: l.pid,
      user: proc.user,
      command: proc.command,
      cwd: proc.cwd ?? null,
      started: new Date(proc.startMs).toISOString(),
      ageMs: Math.max(0, now - proc.startMs),
      agent: ancestor?.agent ?? entry?.agent ?? null,
      agentSession: entry?.session ?? null,
      stale: entry !== undefined && ancestor === null,
      inProject: insideProject(proc.cwd, ctx.projectRoot),
      safeToKill: verdict.safe,
      reason: verdict.reason,
    });
  }
  return rows.sort((a, b) => a.port - b.port || a.pid - b.pid);
}
