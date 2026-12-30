---
system_readme: true
zone: system
shelf: saved
mutation_policy: hitl-proposal
index: false
---
# Router Source
## For Humans
- TypeScript/Bun source for deterministic skill routing, Inter-Agent Bus (`bus.ts`), bandit learning (`learn.ts`), and MCP proxy manager.
- Do not add runtime SQLite databases or local user configs inside `src/`.

## For Astral System
- Enforces fail-closed `READING_OFF`/`WRITING_OFF` hooks, priority-prepended bus alerts, and `idleTtlMs` child reaping.
- Verify changes with `bun run test && bun run test:tools`.
