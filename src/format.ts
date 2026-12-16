import { homedir } from "node:os";
import { relative } from "node:path";
import type { Row } from "./inspect.ts";

export function age(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function shortCwd(cwd: string | null, root: string): string {
  if (!cwd) return "?";
  const rel = relative(root, cwd);
  if (rel === "") return ".";
  if (!rel.startsWith("..")) return `./${rel}`;
  const home = homedir();
  return cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
}

export function table(rows: Row[], root: string): string {
  const head = ["PORT", "PID", "COMMAND", "CWD", "AGE", "OWNER", "AGENT", "SAFE"];
  const body = rows.map((r) => [
    String(r.port),
    String(r.pid),
    clip(r.command, 40),
    clip(shortCwd(r.cwd, root), 28),
    age(r.ageMs),
    r.user,
    r.agent ? (r.stale ? `${r.agent} (stale)` : r.agent) : "-",
    r.safeToKill ? "yes" : "no",
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => (b[i] as string).length)));
  return [head, ...body]
    .map((r) =>
      r
        .map((c, i) => c.padEnd(widths[i] as number))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

/** The `who --json` shape. */
export function whoJson(r: Row): Record<string, unknown> {
  return {
    port: r.port,
    pid: r.pid,
    user: r.user,
    command: r.command,
    cwd: r.cwd,
    started: r.started,
    agentSession: r.agentSession,
    stale: r.stale,
    safeToKill: r.safeToKill,
    reason: r.reason,
  };
}
