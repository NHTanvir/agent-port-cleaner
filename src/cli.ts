import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, projectRoot } from "./config.ts";
import { diff } from "./diff.ts";
import { table, whoJson } from "./format.ts";
import { type Agent, type Deps, type HookEvent, runHook, systemDeps } from "./hook.ts";
import { inspect } from "./inspect.ts";
import type { terminate } from "./kill.ts";
import { load, prune } from "./ledger.ts";
import type { Snapshot } from "./types.ts";

export interface Io {
  out(text: string): void;
  err(text: string): void;
  cwd: string;
  readStdin(): string;
}

export interface System {
  snapshot: () => Promise<Snapshot>;
  user: string;
  terminate: typeof terminate;
}

export const COMMANDS: [string, string][] = [
  ["list [--project] [--stale] [--json]", "List listening TCP ports with owner, directory, age and agent"],
  ["who <port> [--json]", "Who holds a port, and whether it is safe to stop"],
  [
    "free <port...> [--force] [--dry-run]",
    "Stop the process on a port (SIGTERM, then SIGKILL; project processes only)",
  ],
  ["init --agent <claude|codex|gemini> [--yes]", "Install the EADDRINUSE and session-end hooks (diff first)"],
  ["hook --agent <agent> --event <post-tool|session-end>", "Hook entry point; reads JSON on stdin"],
];

const OPTIONS = {
  project: { type: "boolean" },
  stale: { type: "boolean" },
  json: { type: "boolean" },
  force: { type: "boolean" },
  "dry-run": { type: "boolean" },
  agent: { type: "string" },
  event: { type: "string" },
  yes: { type: "boolean" },
  root: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

class UsageError extends Error {}

export const help = (): string =>
  [
    "Usage: agent-port-cleaner <command>",
    "",
    ...COMMANDS.map(([u, d]) => `  ${u.padEnd(56)} ${d}`),
    "",
    "Exit codes: 0 freed or nothing to do, 1 refused for safety, 2 usage, 3 still busy after kill",
  ].join("\n");

export const realSystem = (): System => systemDeps();

export async function main(argv: string[], io: Io, system: System = realSystem()): Promise<number> {
  try {
    return await run(argv, io, system);
  } catch (error) {
    io.err(`error: ${(error as Error).message}`);
    return 2;
  }
}

type Json = Record<string, unknown>;
type Group = { hooks?: { command?: string }[] };

export function mergeHooks(existing: string | null, agent: Agent): string {
  let data: Json = {};
  if (existing !== null && existing.trim() !== "") {
    try {
      data = JSON.parse(existing) as Json;
    } catch (error) {
      throw new UsageError(
        `settings file is not plain JSON (${(error as Error).message}); add the hooks by hand`,
      );
    }
  }
  const hooks = (
    typeof data.hooks === "object" && data.hooks !== null && !Array.isArray(data.hooks) ? data.hooks : {}
  ) as Record<string, Group[]>;
  const cmd = (event: HookEvent) => [
    {
      type: "command",
      command: `agent-port-cleaner hook --agent ${agent} --event ${event}`,
      ...(agent === "gemini" ? { name: `port-cleaner-${event}`, timeout: 10000 } : { timeout: 15 }),
    },
  ];
  const add: Record<string, { matcher?: string; hooks: ReturnType<typeof cmd> }> = {
    [agent === "gemini" ? "AfterTool" : "PostToolUse"]: {
      matcher: agent === "gemini" ? "run_shell_command" : "Bash",
      hooks: cmd("post-tool"),
    },
    SessionEnd: { ...(agent === "gemini" ? { matcher: "exit" } : {}), hooks: cmd("session-end") },
  };
  for (const [event, group] of Object.entries(add))
    hooks[event] = [
      ...(hooks[event] ?? []).filter(
        (g) => !(g.hooks ?? []).some((h) => /agent-port-cleaner hook --agent/.test(h.command ?? "")),
      ),
      group,
    ];
  data.hooks = hooks;
  return `${JSON.stringify(data, null, 2)}\n`;
}

async function run(argv: string[], io: Io, system: System): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
    strict: true,
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    io.out(help());
    return command || values.help ? 0 : 2;
  }
  const root = values.root ? resolve(io.cwd, values.root) : projectRoot(io.cwd);
  const config = loadConfig(root);

  if (command === "init") {
    const agent = values.agent as Agent | undefined;
    if (!agent || !["claude", "codex", "gemini"].includes(agent))
      throw new UsageError("init needs --agent claude|codex|gemini");
    const file = join(
      root,
      agent === "claude"
        ? ".claude/settings.json"
        : agent === "gemini"
          ? ".gemini/settings.json"
          : ".codex/hooks.json",
    );
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const after = mergeHooks(before, agent);
    if (before === after) {
      io.out(`${file}: hooks already installed`);
      return 0;
    }
    io.out(diff(before, after, file));
    if (!values.yes) {
      io.out("\nNothing written. Run again with --yes to apply (an existing file is backed up to .bak).");
      return 0;
    }
    mkdirSync(dirname(file), { recursive: true });
    if (before !== null) copyFileSync(file, `${file}.bak`);
    writeFileSync(file, after);
    io.out(`wrote ${file}`);
    return 0;
  }

  if (command === "hook") {
    const agent = values.agent as Agent;
    const event = values.event as HookEvent;
    if (!["claude", "codex", "gemini"].includes(agent) || !["post-tool", "session-end"].includes(event))
      throw new UsageError(
        "usage: agent-port-cleaner hook --agent <claude|codex|gemini> --event <post-tool|session-end>",
      );
    try {
      const raw = io.readStdin();
      let hookRoot = root;
      try {
        const cwd = (JSON.parse(raw || "{}") as { cwd?: string }).cwd;
        if (cwd) hookRoot = projectRoot(cwd);
      } catch {
        // parse errors are reported below
      }
      const deps: Deps = { snapshot: system.snapshot, user: system.user, terminate: system.terminate };
      const out = await runHook(agent, event, raw, hookRoot, loadConfig(hookRoot), deps);
      if (out) io.out(out);
    } catch (error) {
      io.err(`agent-port-cleaner hook: ${(error as Error).message}`);
    }
    return 0;
  }

  const snap = await system.snapshot();
  const rowsFor = (force = false) =>
    inspect(snap, {
      user: system.user,
      projectRoot: root,
      ledger: prune(load(), snap.procs),
      extraDenylist: config.extraDenylist,
      force,
    });

  switch (command) {
    case "list": {
      let rows = rowsFor();
      if (values.project) rows = rows.filter((r) => r.inProject);
      if (values.stale) rows = rows.filter((r) => r.stale);
      if (values.json) io.out(JSON.stringify(rows.map(whoJson)));
      else io.out(rows.length ? table(rows, root) : "no listening TCP ports");
      return 0;
    }
    case "who": {
      const port = portArg(rest[0]);
      const rows = rowsFor().filter((r) => r.port === port);
      if (rows.length === 0) {
        io.out(values.json ? "null" : `nothing is listening on port ${port}`);
        return 0;
      }
      for (const r of rows)
        io.out(
          values.json
            ? JSON.stringify(whoJson(r))
            : `port ${r.port}: PID ${r.pid} ${r.command} (user ${r.user}, cwd ${r.cwd ?? "?"})${r.stale ? " [stale agent session]" : ""}\n  ${r.safeToKill ? `safe to stop: agent-port-cleaner free ${r.port}` : `not safe to stop: ${r.reason}`}`,
        );
      return 0;
    }
    case "free": {
      if (rest.length === 0)
        throw new UsageError("usage: agent-port-cleaner free <port...> [--force] [--dry-run]");
      let code = 0;
      for (const raw of rest) {
        const port = portArg(raw);
        const rows = rowsFor(values.force).filter((r) => r.port === port);
        if (rows.length === 0) {
          io.out(`port ${port}: nothing is listening`);
          continue;
        }
        for (const r of rows) {
          if (!r.safeToKill) {
            io.err(`port ${port}: refusing to stop PID ${r.pid} (${r.command.slice(0, 50)}): ${r.reason}`);
            code = Math.max(code, 1);
            continue;
          }
          if (values["dry-run"]) {
            io.out(
              `port ${port}: would stop PID ${r.pid} (${r.command.slice(0, 50)}): SIGTERM, wait ${config.graceSeconds}s, then SIGKILL`,
            );
            continue;
          }
          const out = await system.terminate(r.pid, config.graceSeconds * 1000);
          io.out(`port ${port}: PID ${r.pid} ${out.stopped ? out.how : "still running"}`);
          if (!out.stopped) code = 3;
        }
        if (!values["dry-run"] && code !== 1) {
          const after = (await system.snapshot()).listeners.filter((l) => l.port === port);
          if (after.length > 0 && code === 0) {
            io.err(`port ${port} is still busy (PID ${after.map((a) => a.pid).join(", ")})`);
            code = 3;
          }
        }
      }
      return code;
    }
    default:
      throw new UsageError(`unknown command "${command}". Run agent-port-cleaner --help`);
  }
}

function portArg(raw: string | undefined): number {
  const port = Number(raw);
  if (!raw || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new UsageError(`"${raw ?? ""}" is not a port number (1-65535)`);
  return port;
}
