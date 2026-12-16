import type { Config } from "./config.ts";
import { age, shortCwd } from "./format.ts";
import { inspect, type Row } from "./inspect.ts";
import { terminate } from "./kill.ts";
import { type Entry, load, prune, record, save } from "./ledger.ts";
import { snapshot as scan } from "./scan/index.ts";
import type { Snapshot } from "./types.ts";

export type Agent = "claude" | "codex" | "gemini";
export type HookEvent = "post-tool" | "session-end";

const IN_USE: RegExp[] = [
  /EADDRINUSE/i,
  /address already in use/i,
  /port\s+\d+\s+is\s+(?:already\s+)?in use/i,
  /bind: address already in use/i,
  /Address already in use/,
];

/** Ports named near an "address in use" message. */
export function portsFromOutput(text: string): number[] {
  if (!IN_USE.some((re) => re.test(text))) return [];
  const found = new Set<number>();
  for (const m of text.matchAll(
    /(?:\blisten tcp\d?\s+[^\s:]*:|EADDRINUSE[^\n]{0,60}?:|address already in use[^\n]{0,40}?:|\bport\s+|:::|0\.0\.0\.0:|127\.0\.0\.1:|localhost:|\[::\]:)(\d{2,5})\b/gi,
  )) {
    const port = Number(m[1]);
    if (port >= 1 && port <= 65535) found.add(port);
  }
  return [...found];
}

export function holderMessage(row: Row, root: string): string {
  const who = row.stale
    ? "an earlier agent session"
    : row.agent
      ? `a ${row.agent} session`
      : "another process";
  return `port ${row.port} is held by PID ${row.pid} (${row.command.slice(0, 60)}, cwd ${shortCwd(row.cwd, root)}, started ${age(row.ageMs)} ago by ${who}). ${row.safeToKill ? `Run: agent-port-cleaner free ${row.port}` : `It is not safe to stop automatically (${row.reason}). Use another port or ask the user.`}`;
}

export interface HookInput {
  cwd?: string;
  sessionId: string;
  tool: string;
  response: string;
}

export function parseHookInput(raw: string): HookInput {
  const d = (raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>;
  const resp = d.tool_response;
  return {
    cwd: typeof d.cwd === "string" ? d.cwd : undefined,
    sessionId: typeof d.session_id === "string" ? d.session_id : "default",
    tool: typeof d.tool_name === "string" ? d.tool_name : "",
    response: typeof resp === "string" ? resp : resp === undefined ? "" : JSON.stringify(resp),
  };
}

export interface Deps {
  snapshot: () => Promise<Snapshot>;
  user: string;
  terminate: typeof terminate;
}

export const systemDeps = (): Deps => ({
  snapshot: scan,
  user: process.env.USER ?? process.env.USERNAME ?? "",
  terminate,
});

/** Record listeners that descend from an agent so they can be cleaned up later. */
export function recordAgentListeners(snap: Snapshot, root: string, session: string, user: string): Entry[] {
  const rows = inspect(snap, { user, projectRoot: root, ledger: [] });
  const found = rows
    .filter((r) => r.agent && r.inProject && r.user === user)
    .map((r) => ({
      pid: r.pid,
      start: new Date(r.started).getTime(),
      port: r.port,
      cwd: r.cwd ?? "",
      session,
      agent: r.agent as string,
    }));
  const entries = record(prune(load(), snap.procs), found);
  save(entries);
  return entries;
}

export async function runHook(
  agent: Agent,
  event: HookEvent,
  raw: string,
  root: string,
  config: Config,
  deps: Deps,
): Promise<string | null> {
  const input = parseHookInput(raw);
  const snap = await deps.snapshot();
  if (event === "post-tool") {
    const entries =
      input.tool === "Bash" || input.tool === "run_shell_command"
        ? recordAgentListeners(snap, root, input.sessionId, deps.user)
        : load();
    const ports = portsFromOutput(input.response);
    if (ports.length === 0) return null;
    const rows = inspect(snap, {
      user: deps.user,
      projectRoot: root,
      ledger: entries,
      extraDenylist: config.extraDenylist,
    });
    const lines = ports.flatMap((p) => rows.filter((r) => r.port === p).map((r) => holderMessage(r, root)));
    if (lines.length === 0) return null;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: agent === "gemini" ? "AfterTool" : "PostToolUse",
        additionalContext: lines.join("\n"),
      },
    });
  }
  if (!config.cleanupOnExit) return null;
  const ledger = load();
  const mine = ledger.filter((e) => e.session === input.sessionId);
  const rows = inspect(snap, {
    user: deps.user,
    projectRoot: root,
    ledger,
    extraDenylist: config.extraDenylist,
  });
  const done: string[] = [];
  for (const entry of mine) {
    const row = rows.find((r) => r.pid === entry.pid && r.port === entry.port);
    if (!row?.safeToKill || !row.inProject) continue;
    const out = await deps.terminate(entry.pid, config.graceSeconds * 1000);
    if (out.stopped) done.push(`${entry.port} (PID ${entry.pid})`);
  }
  save(prune(load(), (await deps.snapshot()).procs).filter((e) => e.session !== input.sessionId));
  return done.length
    ? JSON.stringify({ systemMessage: `agent-port-cleaner stopped ${done.join(", ")}` })
    : null;
}
