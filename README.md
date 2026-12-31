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
- **Zero-LLM Skill Routing (`route_task`):** Scores installed skill packs and drop-in custom skills in milliseconds with smoothed BM25+ IDF, synergy chains, and conflict suppression. Each skill's score comes from its name and description, weighed against the task: rare words count most, conversation words not at all, and a skill for one language or product is held back unless the task or the project is about it.
- **Drop-In Custom Skills (`custom/`):** Drop any `<skill-name>/SKILL.md` into `custom/` and Astral Router hot-reloads and routes it automatically—no `packs.json` edits required.
- **Its Own Skills (`custom/`):** `finish-a-screen` (the five states of a screen), `installed-web-app` (PWA updates, damaged data, iPhone), `learning-without-llm` (TF-IDF, Hebbian ties, topics) and `lean-agent-brief`.
- **Unified Memory Proxy (`src/memory/register.ts`):** Routes `memory_save` (Scenario A -> `kept` shelf) and `memory_search` straight to [Astral Cortex](https://github.com/invicta-ctrl/Astral-Cortex), enforces fail-closed `READING_OFF` / `WRITING_OFF` / `PERMISSION_DENIED` short-circuits with zero fallback leakage, and fires non-blocking Scenario B session auto-ingest onto the `saved` shelf.
- **Learning From Use (`src/learn.ts`):** Which skills are opened for which kind of task nudges later suggestions, by at most 30% of the best score. The log holds words from the skill catalog and skill names, never the task text. `routing_stats` shows it.
- **Skills That Go Together:** Skills opened in one sitting are tied: each shared half hour moves the tie 15% of the way to 1, and it halves in 45 days. From the third sitting the partner shows under "Also available". It is never picked for it. Ties are worked out from the same log when a route asks (about 6 ms from 3,000 reads), so there is no new table and no background job. The weight of a word follows the catalog by itself, and topics that no skill covers are grouped by the words that came together.
- **The Same Learning for Remote Clients:** A signed-in client on another device, such as a phone, adds to the same log and gets the same suggestions. Its requests are kept apart from other clients', and `route_task` takes an optional `project` name, because a remote client has no folder. Turn it off with `ASTRAL_REMOTE_LEARNING=off`, or turn all learning off with `ASTRAL_LEARNING=off`.
- **Local Env Overrides:** Uses `${ASTRAL_BRIDGE_DIR}` and `${ASTRAL_EXTRA_ALLOW_ROOTS}` so no personal paths are hardcoded in `packs.json`.

## Quickstart
```bash
bun install --frozen-lockfile
bun test src/cortex-and-custom.test.ts
ASTRAL_CORTEX_DISABLED=1 bun test src/memory/memory.test.ts src/proxy/proxy.test.ts
bun run audit-routing   # with the packs installed: how often everyday requests get a skill that fits
```

## Zero-Token Hooks & Manifest-Driven MCP Routing
- `route_task` discovers and recommends bundled MCP servers directly from `packs.json` + `tool-manifest.json` (reconcile with `bun scripts/sync-tools.ts --registry`) — zero manual edits to `src/router.ts`.
- `plugin/hooks/ingest-detach.js` provides `< 50 ms`, zero-token detached `SessionEnd`/`Stop` capture for Claude Code, Gemini CLI, and Antigravity (`bun plugin/setup.mjs --apply --antigravity --gemini --retention`).
- See `..\cortex\docs\SESSION-ADAPTERS.md` for the 3-step recipe to register new MCPs and future agent adapters.

See [SECURITY.md](SECURITY.md) for security boundaries and reporting.
2027.
[![M8ven Score](https://m8ven.ai/badge/mcp/invicta-ctrl-astral-router-8p29m4?v=5e7be0d6fc103f0b35f32a5ec170defa)](https://m8ven.ai/mcp/invicta-ctrl-astral-router-8p29m4?s=readme)