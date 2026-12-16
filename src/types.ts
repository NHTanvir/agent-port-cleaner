export interface Proc {
  pid: number;
  ppid: number;
  user: string;
  /** Full command line, arguments joined by spaces. */
  command: string;
  /** Working directory; unknown on Windows. */
  cwd?: string;
  /** Start time in milliseconds since the epoch. */
  startMs: number;
}

export interface Listener {
  port: number;
  pid: number;
  address: string;
}

export interface Snapshot {
  procs: Map<number, Proc>;
  listeners: Listener[];
}
