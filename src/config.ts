import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface Config {
  cleanupOnExit: boolean;
  extraDenylist: string[];
  graceSeconds: number;
}

export const CONFIG_FILE = ".agent-port-cleaner.json";

export function projectRoot(from: string): string {
  let dir = resolve(from);
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE)) || existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(from);
    dir = parent;
  }
}

export function loadConfig(root: string): Config {
  const defaults: Config = { cleanupOnExit: true, extraDenylist: [], graceSeconds: 3 };
  const file = join(root, CONFIG_FILE);
  if (!existsSync(file)) return defaults;
  let data: Partial<Config>;
  try {
    data = JSON.parse(readFileSync(file, "utf8")) as Partial<Config>;
  } catch (error) {
    throw new Error(`${CONFIG_FILE}: not valid JSON (${(error as Error).message})`);
  }
  if (
    data.graceSeconds !== undefined &&
    !(typeof data.graceSeconds === "number" && data.graceSeconds >= 0 && data.graceSeconds <= 60)
  )
    throw new Error(`${CONFIG_FILE}: graceSeconds must be a number from 0 to 60`);
  if (
    data.extraDenylist !== undefined &&
    !(Array.isArray(data.extraDenylist) && data.extraDenylist.every((d) => typeof d === "string"))
  )
    throw new Error(`${CONFIG_FILE}: extraDenylist must be an array of strings`);
  return {
    cleanupOnExit: data.cleanupOnExit ?? true,
    extraDenylist: data.extraDenylist ?? defaults.extraDenylist,
    graceSeconds: data.graceSeconds ?? 3,
  };
}
