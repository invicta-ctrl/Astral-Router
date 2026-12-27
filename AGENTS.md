# Astral Router Governance (`AGENTS.md`)

**Repository Root:** `D:\Documents\Projects\Astral\router\`  
**Remote:** `https://github.com/invicta-ctrl/Astral-Router`

## Strict 1-Active-Worktree Policy
1. At most **1 active secondary worktree** may exist under `router/worktrees/` at any time.
2. On branch merge or task completion, record the commit SHA in `..\mcps\ARCHIVE-INDEX.md`, run `git worktree remove <path>` and `git worktree prune`, and verify `git worktree list` shows strictly `main`.

## Security & Operational Boundaries
- Never commit `.env*`, `cloudflared*.yml`, tunnel UUIDs, runtime logs, or personal local paths (`ASTRAL_BRIDGE_DIR` and `ASTRAL_EXTRA_ALLOW_ROOTS` provide local overrides).
- Keep `src/memory/register.ts` strictly fail-closed on `READING_OFF`, `WRITING_OFF`, `PERMISSION_DENIED`, and `INSUFFICIENT_TIER`.
- `update.ps1` auto-updates directly from `invicta-ctrl/Astral-Router` `main`.
