# Security Policy

## Reporting a Vulnerability
Please report suspected security issues privately via **GitHub Security Advisories** on `invicta-ctrl/Astral-Router` rather than opening a public issue.

## Security Architecture
- **No Secrets or Tunnel Configs in Git:** `.env*`, `cloudflared*.yml`, and runtime logs/databases stay untracked locally.
- **Fail-Closed Memory Proxy:** When Astral Cortex denies a call with `READING_OFF`, `WRITING_OFF`, `PERMISSION_DENIED`, or `INSUFFICIENT_TIER`, Router short-circuits immediately with zero fallback leakage.
- **Learning From Remote Clients:** A signed-in remote client's `route_task` and `read_skill` calls can change which skills are suggested on this computer too. The effect is capped, never outranks a skill that the task names, and changes no permission. No task text is written to the learning log. `ASTRAL_REMOTE_LEARNING=off` stops both recording from remote clients and using the log for them.
- **Minimal Child Process Environment:** Proxied MCP child processes receive a scrubbed environment free of tokens and secrets.
- **CI Hardening:** All GitHub Actions are pinned to 40-character commit SHAs, run with `contents: read` and `persist-credentials: false`, and are linted with `zizmor`.
