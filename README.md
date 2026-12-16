# agent-port-cleaner: kill the process on a port, and clean up dev servers your AI agent left running

```
npx agent-port-cleaner who 3000 --json     # pid, command, cwd, started, agent session
npx agent-port-cleaner free 3000           # SIGTERM -> SIGKILL, project processes only
npx agent-port-cleaner init --agent claude # PostToolUse + SessionEnd hooks
```

- `list [--project] [--stale] [--json]`, `who <port>`, `free <port...> [--force] [--dry-run]`, `init`, `hook`. Exit codes: 0 freed or nothing to do, 1 refused for safety, 2 usage, 3 still busy.
- Safe by default: only your own processes whose working directory is inside the project; never PID 1, this command or its parents; databases and system services (postgres, mysqld, sshd, ...) need `--force`. SIGTERM, 3 s grace, then SIGKILL (Windows: `taskkill /T` then `/F`).
- Agent-aware: listeners descended from `claude`, `codex` or `gemini` are recorded in a ledger (`pid` + start time, so a reused PID is not mistaken). `SessionEnd` stops only that session's recorded servers. Orphans of past sessions show as stale.
- `PostToolUse` hook: when Bash output contains `EADDRINUSE` / "address already in use", the agent is told which PID holds the port and the command to free it.
- Config: `.agent-port-cleaner.json` `{"cleanupOnExit": true, "extraDenylist": [], "graceSeconds": 3}`.

## Limits

- Tested on Linux with real processes. The macOS (`lsof`, `ps`) and Windows (`netstat`, PowerShell) scanners are tested against sample output only, not on those systems. On Windows the working directory is not available, so `free` needs `--force` there.
- TCP, local processes only; no daemon.

MIT licensed.
