# Security Policy

## Reporting a Vulnerability
Please report suspected security issues privately via **GitHub Security Advisories** on `invicta-ctrl/Astral-Router` rather than opening a public issue.

## Security Architecture
- **No Secrets or Tunnel Configs in Git:** `.env*`, `cloudflared*.yml`, and runtime logs/databases stay untracked locally.
- **Fail-Closed Memory Proxy:** When Astral Cortex denies a call with `READING_OFF`, `WRITING_OFF`, `PERMISSION_DENIED`, or `INSUFFICIENT_TIER`, Router short-circuits immediately with zero fallback leakage.
- **Minimal Child Process Environment:** Proxied MCP child processes receive a scrubbed environment free of tokens and secrets.
- **CI Hardening:** All GitHub Actions are pinned to 40-character commit SHAs, run with `contents: read` and `persist-credentials: false`, and are linted with `zizmor`.
