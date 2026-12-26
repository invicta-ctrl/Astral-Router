#!/usr/bin/env bun
// Copies Ponytail's band, board and mode hooks into plugin/ponytail/ and regenerates plugin.json and hooks.json.
// After an upstream update: bun plugin/sync-ponytail.mjs [--from <ponytail checkout>]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const plugin = import.meta.dirname;
const out = join(plugin, 'ponytail');

const FILES = [
  'LICENSE',
  ...['activate', 'subagent', 'mode-tracker', 'config', 'instructions', 'runtime', 'map', 'band-import'].map(n => `hooks/ponytail-${n}.js`),
  'hooks/ponytail-statusline.sh',
  'hooks/ponytail-statusline.ps1',
  ...['register.tsx', 'types.d.ts', 'board.ts', 'logo.ts', 'metrics.ts', 'ledger.js', 'threads.js', 'rows.mjs', 'navigation.mjs',
    'definition-search.mjs'].map(n => `hooks/band/${n}`),
  // the skills the band's level, Review and Audit buttons run
  ...['ponytail', 'ponytail-review', 'ponytail-audit'].map(n => `skills/${n}/SKILL.md`),
];

// The only edits to upstream files. A plugin may write only its own state and run its skills under its own name,
// so "ponytail" as a plugin name has to become "astral-router". [file, from, to, expected count]
const REWRITES = [
  ['hooks/band/register.tsx', "plugin: 'ponytail'", "plugin: 'astral-router'", 1],
  ['hooks/band/register.tsx', "'ponytail:", "'astral-router:", 3],
  ['hooks/band/types.d.ts', 'ponytail: { band: Band }', "'astral-router': { band: Band }", 1],
  ['hooks/ponytail-mode-tracker.js', "(data.prompt || '').trim().toLowerCase();",
    "(data.prompt || '').trim().toLowerCase().replace(/^([/@$])astral-router:/, '$1ponytail:');", 1],
];

function findSource() {
  const i = process.argv.indexOf('--from');
  if (i > 0) return resolve(process.argv[i + 1]);
  const repo = dirname(plugin);
  const found = readdirSync(repo).filter(n => n.startsWith('DietrichGebert-ponytail-'))
    .flatMap(n => readdirSync(join(repo, n)).map(m => join(repo, n, m)))
    .filter(d => existsSync(join(d, 'hooks', 'claude-codex-hooks.json')));
  if (found.length !== 1) throw new Error(`found ${found.length} Ponytail checkouts in ${repo}: pass --from <dir>`);
  return found[0];
}

const from = findSource();
const json = f => JSON.parse(readFileSync(join(from, f), 'utf8'));
const fail = message => { throw new Error(`upstream changed: ${message}. Update plugin/sync-ponytail.mjs.`); };

// Read and check everything before touching plugin/ponytail.
const text = new Map(FILES.map(f => [f, readFileSync(join(from, f), 'utf8')]));
for (const [file, before, after, count] of REWRITES) {
  const parts = text.get(file).split(before);
  if (parts.length - 1 !== count) fail(`${file} has ${parts.length - 1} of ${JSON.stringify(before)}, expected ${count}`);
  text.set(file, parts.join(after));
}
// Every relative file a copied script names must be copied too.
for (const [file, body] of text) {
  if (!/\.(js|mjs|ts|tsx)$/.test(file)) continue;
  const code = body.replace(/^\s*\/\/.*$/gm, '');
  const named = [
    ...[...code.matchAll(/(?:from |require\(|import\(|new URL\()\s*'(\.\.?\/[^']+)'/g)].map(m => join(dirname(file), m[1])),
    ...[...code.matchAll(/path\.join\(__dirname((?:, '[^']+')+)\)/g)]
      .map(m => join(dirname(file), ...[...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]))),
  ];
  for (const n of named.map(n => n.replaceAll('\\', '/'))) {
    if (!['', '.js', '.ts', '.tsx', '.d.ts'].some(ext => text.has(n + ext))) fail(`${file} needs ${n}, which is not in FILES`);
  }
}

const upstreamHooks = json('hooks/claude-codex-hooks.json').hooks;
for (const group of Object.values(upstreamHooks).flat()) {
  for (const hook of group.hooks) {
    const moved = hook.command.replace(/" hooks\/(ponytail-[\w-]+\.js)$/, '" ponytail/hooks/$1');
    if (moved === hook.command || !text.has(`hooks/${moved.split('ponytail/hooks/')[1]}`)) fail(`unexpected hook command ${hook.command}`);
    hook.command = moved;
  }
}
const ours = (command, timeout) => ({
  hooks: [{ type: 'command', command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/astral.js" ${command}`, timeout }],
});
(upstreamHooks.SessionStart ??= []).push(ours('session-start', 8));
(upstreamHooks.UserPromptSubmit ??= []).push(ours('route', 5));
const modules = json('hooks/claude-band.json').modules.map(m => m.replace(/^\.\//, '../ponytail/hooks/'));

const upstream = json('.claude-plugin/plugin.json');
if (upstream.userConfig.webhookUrl.default !== '') fail('the webhook is no longer off by default');

rmSync(out, { recursive: true, force: true });
for (const [file, body] of text) {
  mkdirSync(dirname(join(out, file)), { recursive: true });
  if (REWRITES.some(r => r[0] === file)) writeFileSync(join(out, file), body);
  else copyFileSync(join(from, file), join(out, file));
}
writeFileSync(join(out, 'SOURCE.md'), `Copied by ../sync-ponytail.mjs from https://github.com/DietrichGebert/ponytail (MIT, see LICENSE).

- Version: ${upstream.version}
- Checkout folder: ${basename(from)}
- Unchanged except the plugin name in: ${[...new Set(REWRITES.map(r => r[0]))].join(', ')}

Do not edit by hand; run the script again.
`);

const save = (file, value) => {
  mkdirSync(dirname(join(plugin, file)), { recursive: true });
  writeFileSync(join(plugin, file), JSON.stringify(value, null, 2) + '\n');
};
save('hooks/hooks.json', { modules, hooks: upstreamHooks });
save('.claude-plugin/plugin.json', {
  name: 'astral-router',
  version: `0.1.0+ponytail.${upstream.version}`,
  description: "Astral Router's session and prompt hooks, plus Ponytail's band, board and mode hooks.",
  author: { name: 'Astral Router' },
  license: 'MIT',
  types: './ponytail/hooks/band/types.d.ts',
  skills: './ponytail/skills/',
  userConfig: upstream.userConfig,
});
console.log(`copied ${text.size} files from Ponytail ${upstream.version} (${basename(from)})`);
