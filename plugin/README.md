# astral-router (Claude Code plugin)

Adds Astral Router's session-start and per-prompt hints to Claude Code, together with
[Ponytail](https://github.com/DietrichGebert/ponytail)'s band, Board, mode hooks and the three skills the band's buttons run.

- **Router hooks** run `src/cli.ts` of the repo named in `~/.config/astral-router/home` (written by `setup.mjs`).
  No file, a crash or a slow run means no output; a prompt is never blocked.
- **No MCP server here.** The server is already registered as `astral-router`.
- **No Caveman hooks.** Caveman's prose hook stays off so it cannot clash with Ponytail.
- **Do not run it together with `ponytail@ponytail`**: every Ponytail hook would run twice.
- Ponytail's commands are now `astral-router:ponytail...`; `/ponytail <level>` still switches the level.
- The webhook is off unless you set it, and Ponytail's saved options must be entered again for this plugin.

## Switch over (from the repo folder)

```
bun plugin/setup.mjs                    # report only
bun plugin/setup.mjs --apply            # add --antigravity for Antigravity's hooks
```

`--apply` backs up what it changes, removes the old `astral.cmd route` hook and prints the `claude plugin`
commands to run. `bun plugin/setup.mjs --undo` reverses it.
Undo is byte-exact only for a file nobody edited in between. An edited `settings.json` or `hooks.json` keeps the
edits and only our entry is reverted; an edited home file is left as it is.

Needs `bun` and `node` on PATH. The Antigravity hooks point into the repo folder, so apply again if it moves.

## Update Ponytail

```
bun plugin/sync-ponytail.mjs --from <ponytail checkout>
```

`ponytail/`, `hooks/hooks.json` and `.claude-plugin/plugin.json` are generated. Edit the script, not those.
