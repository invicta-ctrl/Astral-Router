# Astral Router

An MCP server that gives agents one catalog of skills: it routes a task to the right skill (`route_task`), lists and
reads skills (`fs_list`, `read_skill`), and searches free learning references (`lookup_ref`) and a long tail of extra
skills (`search_longtail`). Apps start it with `bun run D:/Download/MCPFS/server.ts` (stdio). `start-remote.ps1` serves
it over HTTP with sign-in. Server name is `astral-router`.

`packs.json` is the one place that says which skill stacks and child tool servers there are. A skill in a pack's
`preferred` list has a bare name (`systematic-debugging`); every other one is `<pack>/<name>` (`gstack/retro`).
Stack folders sit next to `server.ts`, or in the folder named by `ASTRAL_PACKS`. They are not part of this repository.

## Add a skill

```
bun run add skill --new my-skill      # starter custom/my-skill/SKILL.md, then edit it
bun run add skill D:/path/to/skill    # copy a folder that has a SKILL.md
```

It shows up without a restart. Routing reads the `description` in the SKILL.md front matter, so say what the skill
does and the words you would use to ask for it. `custom/` is not in git: these skills stay on this PC.
`CUSTOM_SKILLS_ROOT` can name one more such folder.

## Add a pack

Put the stack's folder next to the others, then:

```
bun run add pack some-stack-v1.2.0 [name]
```

It finds the folders holding skills and adds an entry to `packs.json`. To give skills bare names, list them in
`preferred`. `exclude` hides folders. Restart to load it.

## Add a tool server

Its tools become available through `list_bundled_tools` and `call_bundled_tool`, in apps on this PC only. The server
starts when a tool is first used and stops after 5 idle minutes.

```
bun run add server chrome-devtools npx -y chrome-devtools-mcp@1.15.0
bun run sync-tools chrome-devtools    # record its tool list
```

Packages must be pinned to an exact version. Add a `description` in `packs.json`.

`bun run add list` shows packs, skill counts and servers. `bun run add check` validates everything.

## Project memory

Apps on this PC also get `project_context`, `memory_save`, `memory_search` and `memory_delete`. Projects are listed
automatically in `data/projects.json` and notes are kept in `data/memory.db`. Neither goes to git or the internet.

## What routing learns

On this PC only (stdio apps and the `route` hook, never over HTTP), Astral Router notes which skills were offered and
which were then opened, so that later routes in the same project favour what was useful.

- **Recorded** in `data/memory.db`: the time, the project's name and technologies, the slugs offered or opened, and the
  task's words that the skill catalog already uses, as stems. Never the prompt or task text. A word that is also a
  catalog word is kept whatever you meant by it. At most 20,000 events, oldest dropped first.
- **Effect**: nothing until a skill was opened twice for similar words; after that it can move up among close
  candidates, and from about three fresh uses take the second place. It never displaces a skill you name in full and
  never shows explicit-only skills. Old use fades (half-life 45 days), and only the
  newest 3,000 opens and 3,000 routes are weighed.
- **To read**: `routing_stats`, `data/learned.json` (useful skills per project and per topic word) and `data/gaps.md`
  (topics where nothing fitted, with the command to add each long-tail skill you opened). A topic whose words appear
  in no skill at all is only counted, because its words are not kept.
- **Off**: set `ASTRAL_LEARNING=off` for the app. **Reset**: `bun run add forget-learning` (memories are kept).

A client that does not run in the project folder can name it with `cwd` in `route_task`.

`plugin/` is an optional Claude Code plugin (Ponytail's bar and board, plus routing hints): see `plugin/README.md`.

## Updates

Push to `main`. With the permanent address, the running HTTP server hears of it (GitHub webhook, and a check at start), and `update.ps1` fetches the
commit, runs the tests and starts it on a spare port. If that fails, the version before it keeps running. Whatever is on
`main` runs on this PC, so the GitHub account is the lock. Apps using stdio pick up the new code when they restart.
`autostart.ps1` starts the server and tunnel at sign-in.

## Secrets

In `.env` next to `server.ts`, read only by the HTTP server: `ASTRAL_ROUTER_TOKEN`, `ASTRAL_ROUTER_GITHUB_CLIENT_ID`,
`ASTRAL_ROUTER_GITHUB_USER_ID`, `ASTRAL_ROUTER_WEBHOOK_SECRET`, `ASTRAL_ROUTER_PUBLIC_HOST`, `ASTRAL_ROUTER_PORT`. Git ignores it
(`.gitignore` is an allowlist), and `.env` files are never served as skill files. Do not put secrets in `packs.json`.
