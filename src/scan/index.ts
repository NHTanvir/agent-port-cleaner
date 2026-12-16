import type { Snapshot } from "../types.ts";
import { snapshotDarwin } from "./darwin.ts";
import { snapshotLinux } from "./linux.ts";
import { snapshotWin32 } from "./win32.ts";

export async function snapshot(): Promise<Snapshot> {
  if (process.platform === "linux") return snapshotLinux();
  if (process.platform === "darwin") return snapshotDarwin();
  if (process.platform === "win32") return snapshotWin32();
  throw new Error(`unsupported platform ${process.platform}`);
}
