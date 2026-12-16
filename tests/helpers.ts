import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import { type Io, main } from "../src/cli.ts";
import { terminate } from "../src/kill.ts";
import { snapshot } from "../src/scan/index.ts";

const dirs: string[] = [];
const orphans: number[] = [];
const children: ChildProcess[] = [];

afterAll(() => {
  for (const c of children.splice(0)) {
    try {
      c.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "apc-")));
  dirs.push(d);
  return d;
}

export function write(root: string, path: string, content: string): string {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
  return join(root, path);
}

export const user = userInfo().username;
export const system = { snapshot, user, terminate };

const SERVER = (ignoreTerm: boolean) => `
const s = require('net').createServer();
${ignoreTerm ? "process.on('SIGTERM', () => {});" : ""}
s.listen(0, '127.0.0.1', () => console.log('PORT ' + s.address().port));
setInterval(() => {}, 1000);
`;

function readPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let buf = "";
    child.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      const m = /PORT (\d+)/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.on("exit", () => reject(new Error(`exited before listening: ${buf}`)));
    setTimeout(() => reject(new Error("timeout waiting for port")), 8000).unref();
  });
}

export interface Server {
  pid: number;
  port: number;
  child: ChildProcess;
}

/** A node process listening on a free port. `name` makes the command line look like that program. */
export async function server(
  cwd: string,
  opts: { name?: string; ignoreTerm?: boolean } = {},
): Promise<Server> {
  const args = opts.name
    ? [writeScript(opts.name, SERVER(opts.ignoreTerm ?? false))]
    : ["-e", SERVER(opts.ignoreTerm ?? false)];
  const child = spawn(process.execPath, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return { pid: child.pid as number, port: await readPort(child), child };
}

function writeScript(name: string, body: string): string {
  const dir = tmp();
  const file = join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

/** A fake `claude` process that starts a server in `cwd` as its child. Returns the agent and its server. */
export async function agentWithServer(
  cwd: string,
): Promise<{ agent: ChildProcess; port: number; serverPid: number }> {
  const script = writeScript(
    "claude",
    `
const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', ${JSON.stringify(SERVER(false))}], { cwd: process.argv[2], stdio: ['ignore', 'pipe', 'inherit'] });
c.stdout.on('data', (d) => process.stdout.write(d.toString().replace('PORT', 'CHILD ' + c.pid + ' PORT')));
setInterval(() => {}, 1000);
`,
  );
  const agent = spawn(process.execPath, [script, cwd], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(agent);
  const { port, serverPid } = await new Promise<{ port: number; serverPid: number }>((resolve, reject) => {
    let buf = "";
    agent.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      const m = /CHILD (\d+) PORT (\d+)/.exec(buf);
      if (m) resolve({ serverPid: Number(m[1]), port: Number(m[2]) });
    });
    setTimeout(() => reject(new Error("timeout")), 8000).unref();
  });
  orphans.push(serverPid);
  return { agent, port, serverPid };
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function waitGone(pid: number, ms = 4000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

export async function cli(root: string, stdin: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (t) => out.push(t), err: (t) => err.push(t), cwd: root, readStdin: () => stdin };
  return { code: await main(args, io, system), out, err };
}

afterAll(() => {
  for (const pid of orphans.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
});

/** A server whose parent has exited, so it has no agent ancestor even when the tests run under an agent. */
export async function orphanServer(cwd: string): Promise<{ pid: number; port: number }> {
  const launcher = `
const { spawn } = require('child_process');
const c = spawn(process.execPath, ['-e', ${JSON.stringify(SERVER(false))}], { cwd: process.argv[1], detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
c.stdout.once('data', (d) => { console.log('PID ' + c.pid + ' ' + d.toString().trim()); c.stdout.destroy(); c.unref(); process.exit(0); });
`;
  const l = spawn(process.execPath, ["-e", launcher, cwd], { stdio: ["ignore", "pipe", "inherit"] });
  const text = await new Promise<string>((resolve, reject) => {
    let buf = "";
    l.stdout?.on("data", (c: Buffer) => {
      buf += c.toString();
      if (/PID \d+ PORT \d+/.test(buf)) resolve(buf);
    });
    setTimeout(() => reject(new Error("orphan timeout")), 8000).unref();
  });
  const m = /PID (\d+) PORT (\d+)/.exec(text) as RegExpExecArray;
  orphans.push(Number(m[1]));
  await new Promise((r) => setTimeout(r, 150));
  return { pid: Number(m[1]), port: Number(m[2]) };
}
