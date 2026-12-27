# Astral Router

Fast, deterministic zero-LLM skill router, drop-in `custom/` skills loader, and unified MCP proxy for the **Astral Ecosystem**.

## How Astral Router Fits Into the Astral Ecosystem

```text
   +---------------------------------------------------------------+
   |  Astral MCPs (invicta-ctrl/Astral-MCPs)                       |
   |  - Indexed catalog, registry manifest & launch/health control |
   +--------+------------------------+--------------------+--------+
            |                        |                    |
            v                        v                    v
   +-----------------+    +---------------------+   +--------------------+
   | Astral Router   |--->| Astral Cortex       |   | Astral Bridge      |
   | (this repo:     |    | (3-way ledger, FTS5)|   | (PRIVATE PC mesh)  |
   |  skills + proxy)|    +----------+----------+   +--------------------+
   +-----------------+               | governed by Astral-Contracts (v1.2.0)
                                     v
                          +---------------------+
                          | Memoria (PWA/Worker |
                          | + 3D Neural Spine)  |
                          +---------------------+
```

## What It Does
- **Zero-LLM Skill Routing (`route_task`):** Scores installed skill packs and drop-in custom skills in milliseconds with smoothed BM25+ IDF, synergy chains, and conflict suppression.
- **Drop-In Custom Skills (`custom/`):** Drop any `<skill-name>/SKILL.md` into `custom/` and Astral Router hot-reloads and routes it automatically—no `packs.json` edits required.
- **Unified Memory Proxy (`src/memory/register.ts`):** Routes `memory_save` (Scenario A -> `kept` shelf) and `memory_search` straight to [Astral Cortex](https://github.com/invicta-ctrl/Astral-Cortex), enforces fail-closed `READING_OFF` / `WRITING_OFF` / `PERMISSION_DENIED` short-circuits with zero fallback leakage, and fires non-blocking Scenario B session auto-ingest onto the `saved` shelf.
- **Local Env Overrides:** Uses `${ASTRAL_BRIDGE_DIR}` and `${ASTRAL_EXTRA_ALLOW_ROOTS}` so no personal paths are hardcoded in `packs.json`.

## Quickstart
```bash
bun install --frozen-lockfile
bun test src/cortex-and-custom.test.ts
ASTRAL_CORTEX_DISABLED=1 bun test src/memory/memory.test.ts src/proxy/proxy.test.ts
```

See [SECURITY.md](SECURITY.md) for security boundaries and reporting.
