import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Killer {
  alive(pid: number): boolean;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  taskkill(args: string[]): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export const systemKiller: Killer = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  signal: (pid, signal) => process.kill(pid, signal),
  taskkill: async (args) => {
    await run("taskkill", args).catch(() => undefined);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface Outcome {
  stopped: boolean;
  how: "already-gone" | "terminated" | "killed" | "survived";
}

/** Ask politely, wait, then force. Windows uses taskkill /T then /F. */
export async function terminate(
  pid: number,
  graceMs: number,
  platform: NodeJS.Platform = process.platform,
  killer: Killer = systemKiller,
): Promise<Outcome> {
  if (!killer.alive(pid)) return { stopped: true, how: "already-gone" };
  const waitGone = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!killer.alive(pid)) return true;
      await killer.sleep(50);
    }
    return !killer.alive(pid);
  };
  if (platform === "win32") await killer.taskkill(["/PID", String(pid), "/T"]);
  else killer.signal(pid, "SIGTERM");
  if (await waitGone(graceMs)) return { stopped: true, how: "terminated" };
  if (platform === "win32") await killer.taskkill(["/PID", String(pid), "/T", "/F"]);
  else {
    try {
      killer.signal(pid, "SIGKILL");
    } catch {
      // gone between the check and the signal
    }
  }
  return (await waitGone(2000)) ? { stopped: true, how: "killed" } : { stopped: false, how: "survived" };
}
