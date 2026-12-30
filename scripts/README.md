---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Router Scripts
## For Humans
- Maintenance, tool-manifest sync (`sync-tools.ts`), and cloud-sync helper scripts for Astral Router.
- Keep machine-specific secrets in gitignored `.env` files, never in scripts.

## For Astral System
- Operational CLI helpers invoked by developers and the consolidated Astral watchdog.
- Run `bun scripts/sync-tools.ts --registry` whenever bundled MCP tool contracts change.
