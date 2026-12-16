import { basename } from "node:path";
import type { Proc } from "./types.ts";

export const AGENTS = ["claude", "codex", "gemini"];
const PACKAGES = ["@anthropic-ai/claude-code", "@openai/codex", "@google/gemini-cli"];

const stem = (word: string): string =>
  basename(word.replace(/\\/g, "/"))
    .replace(/\.(?:exe|cmd|js|mjs|cjs)$/i, "")
    .toLowerCase();

/** Which agent a process is, judged by its executable or script name, or null. */
export function agentOf(proc: Proc): string | null {
  const words = proc.command.match(/"[^"]*"|\S+/g)?.map((w) => w.replace(/^"|"$/g, "")) ?? [];
  const head = words.slice(0, 3).map(stem);
  for (const agent of AGENTS) if (head.includes(agent)) return agent;
  const joined = proc.command.replace(/\\/g, "/");
  const index = PACKAGES.findIndex((p) => joined.includes(p));
  return index === -1 ? null : (AGENTS[index] as string);
}

/** The nearest agent ancestor of a process (the process itself counts), or null. */
export function agentAncestor(procs: Map<number, Proc>, pid: number): { pid: number; agent: string } | null {
  const seen = new Set<number>();
  let current = procs.get(pid);
  for (let depth = 0; current && depth < 64 && !seen.has(current.pid); depth++) {
    seen.add(current.pid);
    const agent = agentOf(current);
    if (agent) return { pid: current.pid, agent };
    current = procs.get(current.ppid);
  }
  return null;
}

export function ancestors(procs: Map<number, Proc>, pid: number): Set<number> {
  const out = new Set<number>();
  let current = procs.get(pid);
  while (current && !out.has(current.pid) && out.size < 64) {
    out.add(current.pid);
    current = procs.get(current.ppid);
  }
  return out;
}
