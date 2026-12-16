import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { portsFromOutput } from "../src/hook.ts";
import { type Killer, terminate } from "../src/kill.ts";
import { type Entry, sameProcess } from "../src/ledger.ts";
import { assess } from "../src/safety.ts";
import { agentAncestor, agentOf } from "../src/tree.ts";
import type { Proc } from "../src/types.ts";
import {
  agentWithServer,
  alive,
  cli,
  orphanServer,
  server,
  system,
  tmp,
  user,
  waitGone,
  write,
} from "./helpers.ts";

const proc = (over: Partial<Proc>): Proc => ({
  pid: 500,
  ppid: 1,
  user: "me",
  command: "node vite",
  cwd: "/repo/web",
  startMs: 0,
  ...over,
});
const ctx = (procs: Proc[], over = {}) => ({
  user: "me",
  projectRoot: "/repo",
  procs: new Map(procs.map((p) => [p.pid, p])),
  selfPid: 9999,
  ...over,
});

describe("safety", () => {
  it("allows a same-user process inside the project", () => {
    expect(assess(proc({}), ctx([proc({})]), false)).toEqual({ safe: true, reason: null, forceable: false });
  });
  it("refuses another user's process, even with --force", () => {
    const v = assess(proc({ user: "root" }), ctx([]), true);
    expect(v).toMatchObject({ safe: false, forceable: false });
    expect(v.reason).toContain("owned by root, not me");
  });
  it("refuses processes outside the project, or with an unknown directory, unless forced", () => {
    expect(assess(proc({ cwd: "/home/other" }), ctx([]), false)).toMatchObject({
      safe: false,
      forceable: true,
    });
    expect(assess(proc({ cwd: "/repository-two" }), ctx([]), false).safe).toBe(false);
    expect(assess(proc({ cwd: undefined }), ctx([]), false).reason).toContain("unknown");
    expect(assess(proc({ cwd: "/home/other" }), ctx([]), true).safe).toBe(true);
  });
  it("the denylist needs --force; extra entries are honoured", () => {
    for (const name of [
      "postgres",
      "/usr/lib/postgresql/16/bin/postgres -D /data",
      "mysqld",
      "redis-server *:6379",
      "sshd: me",
    ]) {
      expect({ name, safe: assess(proc({ command: name }), ctx([]), false).safe }).toEqual({
        name,
        safe: false,
      });
    }
    expect(assess(proc({ command: "postgres" }), ctx([]), true).safe).toBe(true);
    expect(
      assess(proc({ command: "myservice" }), ctx([], { extraDenylist: ["MyService"] }), false).safe,
    ).toBe(false);
  });
  it("never PID 1, and never this command or its parents", () => {
    expect(assess(proc({ pid: 1 }), ctx([]), true)).toMatchObject({ safe: false, forceable: false });
    const parent = proc({ pid: 700, ppid: 1 });
    const me = proc({ pid: 9999, ppid: 700 });
    expect(assess(parent, ctx([parent, me]), true).reason).toContain("parents");
  });
});

describe("agents and the process tree", () => {
  it("recognises agents by executable or package path", () => {
    expect(agentOf(proc({ command: "/usr/local/bin/claude --resume" }))).toBe("claude");
    expect(agentOf(proc({ command: "node /usr/lib/node_modules/@openai/codex/bin/codex.js" }))).toBe("codex");
    expect(agentOf(proc({ command: "C:\\Users\\me\\AppData\\gemini.cmd" }))).toBe("gemini");
    expect(agentOf(proc({ command: "node vite" }))).toBeNull();
  });
  it("finds the nearest agent ancestor and survives cycles", () => {
    const procs = new Map(
      [
        proc({ pid: 3, ppid: 2, command: "node vite" }),
        proc({ pid: 2, ppid: 1, command: "bash" }),
        proc({ pid: 1, ppid: 1, command: "claude" }),
      ].map((p) => [p.pid, p]),
    );
    expect(agentAncestor(procs, 3)).toEqual({ pid: 1, agent: "claude" });
    (procs.get(1) as Proc).command = "init";
    expect(agentAncestor(procs, 3)).toBeNull();
  });
});

describe("ledger", () => {
  const entry: Entry = {
    pid: 4121,
    start: 1_000_000,
    port: 3000,
    cwd: "/repo",
    session: "s",
    agent: "claude",
    recordedAt: "",
  };
  it("detects PID reuse by start time", () => {
    expect(sameProcess(entry, proc({ pid: 4121, startMs: 1_000_900 }))).toBe(true);
    expect(sameProcess(entry, proc({ pid: 4121, startMs: 9_000_000 }))).toBe(false);
    expect(sameProcess(entry, proc({ pid: 4122, startMs: 1_000_000 }))).toBe(false);
    expect(sameProcess(entry, undefined)).toBe(false);
  });
});

describe("kill", () => {
  it("sends SIGTERM and stops a cooperative process", async () => {
    const s = await server(tmp());
    expect(await terminate(s.pid, 2000)).toEqual({ stopped: true, how: "terminated" });
    expect(await waitGone(s.pid)).toBe(true);
  });
  it("escalates to SIGKILL for a process that ignores SIGTERM", async () => {
    const s = await server(tmp(), { ignoreTerm: true });
    const out = await terminate(s.pid, 300);
    expect(out).toEqual({ stopped: true, how: "killed" });
    expect(alive(s.pid)).toBe(false);
  });
  it("reports a process that is already gone", async () => {
    expect(await terminate(2 ** 22 + 1234, 100)).toEqual({ stopped: true, how: "already-gone" });
  });
  it("on Windows runs taskkill /T then /F", async () => {
    const calls: string[][] = [];
    let living = true;
    const killer: Killer = {
      alive: () => living,
      signal: () => {},
      taskkill: async (args) => {
        calls.push(args);
        if (args.includes("/F")) living = false;
      },
      sleep: async () => {},
    };
    let t = 0;
    const realNow = Date.now;
    Date.now = () => (t += 200);
    try {
      expect(await terminate(4121, 100, "win32", killer)).toEqual({ stopped: true, how: "killed" });
    } finally {
      Date.now = realNow;
    }
    expect(calls).toEqual([
      ["/PID", "4121", "/T"],
      ["/PID", "4121", "/T", "/F"],
    ]);
  });
});

describe("free on a real port", () => {
  it("who describes the holder; list --json shows the project process", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "ref: x");
    const s = await server(root);
    const who = await cli(root, "", "who", String(s.port), "--json");
    expect(JSON.parse(who.out[0] as string)).toMatchObject({
      port: s.port,
      pid: s.pid,
      user,
      cwd: root,
      stale: false,
      safeToKill: true,
      reason: null,
    });
    const list = await cli(root, "", "list", "--project", "--json");
    expect(JSON.parse(list.out[0] as string).some((r: { pid: number }) => r.pid === s.pid)).toBe(true);
    expect((await cli(root, "", "list", "--project")).out[0]).toMatch(
      /^PORT\s+PID\s+COMMAND\s+CWD\s+AGE\s+OWNER\s+AGENT\s+SAFE/,
    );
    expect((await cli(root, "", "who", "1")).out[0]).toBe("nothing is listening on port 1");
  });

  it("--dry-run kills nothing; free stops the server and the port is released", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "ref: x");
    const s = await server(root);
    const dry = await cli(root, "", "free", String(s.port), "--dry-run");
    expect(dry.code).toBe(0);
    expect(dry.out[0]).toContain(`would stop PID ${s.pid}`);
    expect(alive(s.pid)).toBe(true);
    const done = await cli(root, "", "free", String(s.port));
    expect(done.code).toBe(0);
    expect(done.out[0]).toMatch(new RegExp(`PID ${s.pid} (terminated|killed)`));
    expect(await waitGone(s.pid)).toBe(true);
    expect((await cli(root, "", "free", String(s.port))).out[0]).toBe(`port ${s.port}: nothing is listening`);
  });

  it("refuses a process outside the project (exit 1) and frees it with --force", async () => {
    const project = tmp();
    write(project, ".git/HEAD", "ref: x");
    const elsewhere = tmp();
    const s = await server(elsewhere);
    const refused = await cli(project, "", "free", String(s.port));
    expect(refused.code).toBe(1);
    expect(refused.err[0]).toContain("outside the project");
    expect(alive(s.pid)).toBe(true);
    expect((await cli(project, "", "free", String(s.port), "--force")).code).toBe(0);
    expect(await waitGone(s.pid)).toBe(true);
  });

  it("a database-like process needs --force", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "ref: x");
    const s = await server(root, { name: "postgres" });
    const refused = await cli(root, "", "free", String(s.port));
    expect(refused.code).toBe(1);
    expect(refused.err[0]).toContain("system service or database");
    expect((await cli(root, "", "free", String(s.port), "--force")).code).toBe(0);
  });

  it("exits 3 when the process will not die, and 2 for bad ports", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "ref: x");
    const s = await server(root);
    const stubborn = { ...system, terminate: async () => ({ stopped: false, how: "survived" as const }) };
    const { main } = await import("../src/cli.ts");
    const out: string[] = [];
    const code = await main(
      ["free", String(s.port)],
      { out: (t) => out.push(t), err: (t) => out.push(t), cwd: root, readStdin: () => "" },
      stubborn,
    );
    expect(code).toBe(3);
    expect((await cli(root, "", "free", "0")).code).toBe(2);
    expect((await cli(root, "", "free")).code).toBe(2);
    expect((await cli(root, "", "free", "abc")).code).toBe(2);
  });
});

describe("agent-aware hooks", () => {
  it("records only agent descendants and session end stops only those, inside the project", async () => {
    const home = tmp();
    process.env.AGENT_PORT_CLEANER_HOME = home;
    try {
      const root = tmp();
      write(root, ".git/HEAD", "ref: x");
      const mine = await agentWithServer(root);
      const bystander = await orphanServer(root);
      const payload = (event: string) =>
        JSON.stringify({
          cwd: root,
          session_id: "sess-1",
          tool_name: "Bash",
          tool_response: "",
          hook_event_name: event,
        });
      await cli(root, payload("PostToolUse"), "hook", "--agent", "claude", "--event", "post-tool");
      const ledger = JSON.parse(readFileSync(join(home, "ledger.json"), "utf8")) as Entry[];
      expect(ledger.map((e) => e.pid)).toEqual([mine.serverPid]);
      expect(ledger[0]).toMatchObject({ port: mine.port, session: "sess-1", agent: "claude" });
      const list = JSON.parse((await cli(root, "", "list", "--json")).out[0] as string);
      expect(list.find((r: { pid: number }) => r.pid === mine.serverPid)).toMatchObject({
        agentSession: "sess-1",
        stale: false,
      });
      const end = await cli(
        root,
        payload("SessionEnd"),
        "hook",
        "--agent",
        "claude",
        "--event",
        "session-end",
      );
      expect(JSON.parse(end.out[0] as string).systemMessage).toContain(
        `${mine.port} (PID ${mine.serverPid})`,
      );
      expect(await waitGone(mine.serverPid)).toBe(true);
      expect(alive(bystander.pid)).toBe(true);
      expect(alive(mine.agent.pid as number)).toBe(true);
    } finally {
      Reflect.deleteProperty(process.env, "AGENT_PORT_CLEANER_HOME");
    }
  });

  it("shows an orphan from a past session as stale", async () => {
    const home = tmp();
    process.env.AGENT_PORT_CLEANER_HOME = home;
    try {
      const root = tmp();
      write(root, ".git/HEAD", "ref: x");
      const mine = await agentWithServer(root);
      await cli(
        root,
        JSON.stringify({ cwd: root, session_id: "old", tool_name: "Bash", tool_response: "" }),
        "hook",
        "--agent",
        "claude",
        "--event",
        "post-tool",
      );
      mine.agent.kill("SIGKILL");
      await waitGone(mine.agent.pid as number);
      await new Promise((r) => setTimeout(r, 200));
      const stale = JSON.parse((await cli(root, "", "list", "--stale", "--json")).out[0] as string);
      expect(stale).toMatchObject([{ pid: mine.serverPid, stale: true, agentSession: "old" }]);
      const who = await cli(root, "", "who", String(mine.port));
      expect(who.out[0]).toContain("[stale agent session]");
    } finally {
      Reflect.deleteProperty(process.env, "AGENT_PORT_CLEANER_HOME");
    }
  });

  it("EADDRINUSE output gets the holder's details injected", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "ref: x");
    const s = await server(root);
    const response = `Error: listen EADDRINUSE: address already in use :::${s.port}\n    at Server.setupListenHandle`;
    const out = await cli(
      root,
      JSON.stringify({
        cwd: root,
        session_id: "x",
        tool_name: "Bash",
        tool_response: { stdout: "", stderr: response },
      }),
      "hook",
      "--agent",
      "claude",
      "--event",
      "post-tool",
    );
    const ctxText = JSON.parse(out.out[0] as string).hookSpecificOutput;
    expect(ctxText.hookEventName).toBe("PostToolUse");
    expect(ctxText.additionalContext).toContain(`port ${s.port} is held by PID ${s.pid}`);
    expect(ctxText.additionalContext).toContain(`Run: agent-port-cleaner free ${s.port}`);
    const gemini = await cli(
      root,
      JSON.stringify({ cwd: root, tool_name: "run_shell_command", tool_response: response }),
      "hook",
      "--agent",
      "gemini",
      "--event",
      "post-tool",
    );
    expect(JSON.parse(gemini.out[0] as string).hookSpecificOutput.hookEventName).toBe("AfterTool");
    const none = await cli(
      root,
      JSON.stringify({ cwd: root, tool_name: "Bash", tool_response: "all good" }),
      "hook",
      "--agent",
      "claude",
      "--event",
      "post-tool",
    );
    expect(none.out).toEqual([]);
  });

  it("recognises 'address in use' from Node, Python, Go, Vite and Next", () => {
    expect(portsFromOutput("Error: listen EADDRINUSE: address already in use :::3000")).toEqual([3000]);
    expect(
      portsFromOutput(
        "OSError: [Errno 98] Address already in use\n  ('0.0.0.0', 8000)\nserving on 0.0.0.0:8000",
      ),
    ).toEqual([8000]);
    expect(portsFromOutput("listen tcp :8080: bind: address already in use")).toEqual([8080]);
    expect(portsFromOutput("Port 5173 is in use, trying another one...")).toEqual([5173]);
    expect(portsFromOutput("⚠ Port 3000 is already in use")).toEqual([3000]);
    expect(portsFromOutput("listening on port 3000")).toEqual([]);
  });

  it("a broken payload never breaks the agent", async () => {
    const r = await cli(tmp(), "{nope", "hook", "--agent", "claude", "--event", "post-tool");
    expect(r.code).toBe(0);
    expect(r.err[0]).toContain("hook:");
  });
});

describe("init and usage", () => {
  it("previews, writes with a backup, and is idempotent", async () => {
    const root = tmp();
    write(root, ".git/HEAD", "x");
    write(root, ".claude/settings.json", JSON.stringify({ model: "m" }));
    expect((await cli(root, "", "init", "--agent", "claude")).out.at(-1)).toContain("Nothing written");
    await cli(root, "", "init", "--agent", "claude", "--yes");
    const s = JSON.parse(readFileSync(join(root, ".claude/settings.json"), "utf8"));
    expect(s.model).toBe("m");
    expect(s.hooks.PostToolUse[0]).toMatchObject({
      matcher: "Bash",
      hooks: [{ command: "agent-port-cleaner hook --agent claude --event post-tool" }],
    });
    expect(s.hooks.SessionEnd[0].hooks[0].command).toBe(
      "agent-port-cleaner hook --agent claude --event session-end",
    );
    expect(readFileSync(join(root, ".claude/settings.json.bak"), "utf8")).toContain('"model"');
    expect((await cli(root, "", "init", "--agent", "claude", "--yes")).out[0]).toContain("already installed");
    await cli(root, "", "init", "--agent", "gemini", "--yes");
    expect(
      JSON.parse(readFileSync(join(root, ".gemini/settings.json"), "utf8")).hooks.SessionEnd[0].matcher,
    ).toBe("exit");
  });

  it("config is read and validated; usage errors exit 2", async () => {
    const root = tmp();
    write(root, ".agent-port-cleaner.json", JSON.stringify({ graceSeconds: 99 }));
    expect((await cli(root, "", "list")).code).toBe(2);
    write(root, ".agent-port-cleaner.json", "{bad");
    expect((await cli(root, "", "list")).err[0]).toContain("not valid JSON");
    const clean = tmp();
    expect((await cli(clean, "")).code).toBe(2);
    expect((await cli(clean, "", "bogus")).code).toBe(2);
    expect((await cli(clean, "", "who", "x")).code).toBe(2);
    expect((await cli(clean, "", "init")).code).toBe(2);
    expect((await cli(clean, "", "--help")).code).toBe(0);
  });
});
