import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCwds, parseLsof, parsePs } from "../src/scan/darwin.ts";
import { parseProcNetTcp, parseStat, snapshotLinux } from "../src/scan/linux.ts";
import { parseCim, parseNetstat, parseTasklist } from "../src/scan/win32.ts";
import { tmp } from "./helpers.ts";

const fx = (name: string): string => readFileSync(join("tests/fixtures", name), "utf8");

describe("macOS: lsof and ps", () => {
  it("parses lsof -F output and merges repeated sockets of one pid", () => {
    expect(parseLsof(fx("lsof.txt"))).toEqual([
      { port: 3000, pid: 4121, address: "*" },
      { port: 8000, pid: 5000, address: "127.0.0.1" },
      { port: 5432, pid: 6100, address: "*" },
    ]);
  });
  it("parses ps lstart lines and cwd output", () => {
    const procs = parsePs(fx("ps.txt"));
    expect(procs.map((p) => [p.pid, p.ppid, p.user])).toEqual([
      [1, 0, "root"],
      [4121, 4000, "me"],
      [4000, 1, "me"],
    ]);
    expect(procs[1]?.command).toBe("node /repo/web/node_modules/.bin/vite");
    expect(new Date(procs[1]?.startMs ?? 0).getFullYear()).toBe(2026);
    expect(parseCwds("p4121\nn/repo/web\np5000\nn/tmp\n").get(4121)).toBe("/repo/web");
  });
});

describe("Windows: netstat, tasklist and CIM", () => {
  it("parses LISTENING rows only, once per pid and port", () => {
    expect(parseNetstat(fx("netstat.txt"))).toEqual([
      { port: 135, pid: 1104, address: "0.0.0.0" },
      { port: 3000, pid: 4121, address: "0.0.0.0" },
    ]);
  });
  it("parses tasklist csv and Get-CimInstance JSON (single object or list, two date formats)", () => {
    expect(parseTasklist(fx("tasklist.csv")).get(4121)).toBe("node.exe");
    const procs = parseCim(fx("cim.json"));
    expect(procs[0]).toMatchObject({ pid: 4121, ppid: 4000, startMs: 1796000000000 });
    expect(procs[1]).toMatchObject({ pid: 4000, command: "claude.exe" });
    expect(procs[1]?.startMs).toBeGreaterThan(0);
    expect(parseCim('{"ProcessId":5,"ParentProcessId":1,"Name":"x"}')).toHaveLength(1);
    expect(parseCim("not json")).toEqual([]);
  });
});

describe("Linux: /proc parsing", () => {
  it("reads LISTEN rows from tcp and tcp6 only", () => {
    expect(parseProcNetTcp(fx("proc_net_tcp.txt"))).toEqual([
      { port: 3000, inode: 11111, address: "00000000" },
      { port: 8000, inode: 22222, address: "0100007F" },
    ]);
    expect(parseProcNetTcp(fx("proc_net_tcp6.txt")).map((r) => r.port)).toEqual([3000, 6001]);
  });

  it("parses stat even when the process name has spaces and parentheses", () => {
    const stat =
      "4121 (my (weird) app) S 4000 4121 4121 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 100 18446744073709551615";
    expect(parseStat(stat)).toEqual({ ppid: 4000, startTicks: 98765 });
    expect(parseStat("garbage")).toBeNull();
  });

  it("maps socket inodes to pids through a /proc tree and merges IPv4 and IPv6 listeners per pid", () => {
    const proc = tmp();
    const pidDir = (pid: number, ppid: number, cmd: string, inodes: number[]) => {
      const d = join(proc, String(pid));
      mkdirSync(join(d, "fd"), { recursive: true });
      writeFileSync(
        join(d, "stat"),
        `${pid} (node) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0 0`,
      );
      writeFileSync(join(d, "cmdline"), cmd.split(" ").join("\0"));
      writeFileSync(join(d, "status"), "Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n");
      symlinkSync("/repo/web", join(d, "cwd"));
      for (const [n, i] of inodes.entries()) symlinkSync(`socket:[${i}]`, join(d, "fd", String(n + 3)));
    };
    pidDir(4121, 4000, "node vite --port 3000", [11111]);
    pidDir(5000, 1, "python3 -m http.server 8000", [22222, 44444]);
    pidDir(4000, 1, "claude", []);
    mkdirSync(join(proc, "net"));
    writeFileSync(join(proc, "net", "tcp"), fx("proc_net_tcp.txt"));
    writeFileSync(join(proc, "net", "tcp6"), fx("proc_net_tcp6.txt"));
    writeFileSync(join(proc, "stat"), "cpu 1 2 3\nbtime 1700000000\n");
    const snap = snapshotLinux(proc);
    expect(snap.listeners.sort((a, b) => a.port - b.port)).toEqual([
      { port: 3000, pid: 4121, address: "00000000" },
      { port: 6001, pid: 5000, address: "00000000000000000000000001000000" },
      { port: 8000, pid: 5000, address: "0100007F" },
    ]);
    expect(snap.procs.get(4121)).toMatchObject({
      ppid: 4000,
      command: "node vite --port 3000",
      cwd: "/repo/web",
    });
    expect(snap.procs.get(4121)?.startMs).toBe((1700000000 + 5121 / 100) * 1000);
  });
});
