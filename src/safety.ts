import { relative, resolve, sep } from "node:path";
import { ancestors } from "./tree.ts";
import type { Proc } from "./types.ts";

export const DENYLIST = [
  "postgres",
  "postmaster",
  "mysqld",
  "mariadbd",
  "mongod",
  "redis-server",
  "memcached",
  "sshd",
  "systemd",
  "launchd",
  "dockerd",
  "containerd",
  "docker-proxy",
  "cupsd",
  "dbus-daemon",
  "nginx",
  "httpd",
  "apache2",
  "svchost",
  "lsass",
  "services",
  "wininit",
  "csrss",
  "kernel_task",
  "ollama",
];

export interface Safety {
  safe: boolean;
  reason: string | null;
  /** True when only --force can override the refusal. */
  forceable: boolean;
}

export interface SafetyContext {
  user: string;
  projectRoot: string;
  procs: Map<number, Proc>;
  extraDenylist?: string[];
  selfPid?: number;
}

const names = (command: string): string[] =>
  (command.match(/"[^"]*"|\S+/g) ?? []).slice(0, 4).map((w) =>
    (w.replace(/^"|"$/g, "").replace(/\\/g, "/").split("/").pop() ?? "")
      .replace(/\.exe$/i, "")
      .replace(/:$/, "")
      .toLowerCase(),
  );

export function insideProject(cwd: string | undefined, root: string): boolean {
  if (!cwd) return false;
  const rel = relative(resolve(root), resolve(cwd));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-z]:/i.test(rel));
}

/** May this process be stopped? Never PID 1, ourselves, our ancestors or another user's process. */
export function assess(proc: Proc, ctx: SafetyContext, force: boolean): Safety {
  const no = (reason: string, forceable: boolean): Safety => ({ safe: false, reason, forceable });
  if (proc.pid <= 1) return no("PID 1 is never stopped", false);
  const self = ctx.selfPid ?? process.pid;
  if (ancestors(ctx.procs, self).has(proc.pid)) return no("it is this command or one of its parents", false);
  if (proc.user !== ctx.user) return no(`owned by ${proc.user}, not ${ctx.user}`, false);
  const deny = [...DENYLIST, ...(ctx.extraDenylist ?? []).map((d) => d.toLowerCase())];
  const hit = names(proc.command).find((n) => deny.includes(n));
  if (hit && !force)
    return no(`${hit} looks like a system service or database (use --force to override)`, true);
  if (!insideProject(proc.cwd, ctx.projectRoot) && !force) {
    return no(
      proc.cwd
        ? `its working directory ${proc.cwd} is outside the project ${ctx.projectRoot}`
        : "its working directory is unknown, so it cannot be tied to this project",
      true,
    );
  }
  return { safe: true, reason: null, forceable: false };
}
