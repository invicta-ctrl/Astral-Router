#!/usr/bin/env bun
// bun plugin/setup.mjs [--check | --apply | --undo] [--antigravity] [--gemini] [--retention] [--home <dir>]
// --check (default) only reports. --apply backs up each file it changes as <file>.bak-<time>. --undo reverses --apply.
// --antigravity registers SessionStart, PreInvocation, and Stop hooks in ~/.gemini/config/hooks.json.
// --gemini registers SessionEnd hook and generous session retention in ~/.gemini/settings.json.
// --retention sets cleanupPeriodDays: 36500 (and SessionEnd fallback if plugin not enabled) in ~/.claude/settings.json.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const args = process.argv.slice(2);
const homeArg = args.includes('--home') ? args[args.indexOf('--home') + 1] : undefined;
if (args.includes('--home') && !homeArg) throw new Error('--home needs a folder');
const unknown = args.filter(a => !['--check', '--apply', '--undo', '--antigravity', '--gemini', '--retention', '--home', homeArg].includes(a));
if (unknown.length || (args.includes('--apply') && args.includes('--undo'))) {
  throw new Error('usage: setup.mjs [--check | --apply | --undo] [--antigravity] [--gemini] [--retention] [--home <dir>]');
}
const home = resolve(homeArg ?? homedir());
const repo = resolve(import.meta.dirname, '..');
const claude = (!homeArg && process.env.CLAUDE_CONFIG_DIR) || join(home, '.claude');
const settingsFile = join(claude, 'settings.json');
const homeFile = join(home, '.config', 'astral-router', 'home');
const undoFile = join(home, '.config', 'astral-router', 'undo.json');
const agyFile = join(home, '.gemini', 'config', 'hooks.json');
const geminiSettingsFile = join(home, '.gemini', 'settings.json');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const sha = text => (text === null ? null : createHash('sha256').update(text).digest('hex'));
const parse = (text, file) => {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error(`${file} is not valid JSON, nothing was changed (${e.message})`); }
};

// Positions of every value, so one entry can be cut or added with every other byte left as it was.
function spans(text) {
  const tokens = [...text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g)];
  let i = 0;
  const node = () => {
    const t = tokens[i++];
    if (t[0] !== '{' && t[0] !== '[') return { start: t.index, end: t.index + t[0].length };
    const items = [];
    while (tokens[i][0] !== '}' && tokens[i][0] !== ']') {
      if (tokens[i][0] === ',') { i++; continue; }
      const start = tokens[i].index;
      let key;
      if (t[0] === '{') { key = JSON.parse(tokens[i][0]); i += 2; }
      const value = node();
      items.push({ key, start, end: value.end, value });
    }
    return { start: t.index, end: tokens[i++].index + 1, items };
  };
  return node();
}
const at = (node, ...path) => path.reduce((n, k) => (typeof k === 'number' ? n?.items?.[k] : n?.items?.find(x => x.key === k))?.value, node);
function cut(text, container, i) {
  const item = container.items[i];
  const [from, to] = i + 1 < container.items.length ? [item.start, container.items[i + 1].start]
    : [i ? container.items[i - 1].end : item.start, item.end];
  return text.slice(0, from) + text.slice(to);
}
function add(text, container, source) {
  const last = container.items.at(-1);
  const pos = last ? last.end : container.start + 1;
  return text.slice(0, pos) + (last ? ',' : '') + source + text.slice(pos);
}

const isRoute = h => /astral\.cmd["']?\s+route\b/i.test([h.command, ...(h.args ?? [])].join(' '));
function findRoute(settings) {
  for (const [g, group] of (settings.hooks?.UserPromptSubmit ?? []).entries()) {
    const h = (group.hooks ?? []).findIndex(isRoute);
    if (h >= 0) return { g, h, group };
  }
}
/** Settings text without the astral.cmd route hook, and what was removed. */
function removeRoute(text) {
  const removed = [];
  for (let found; (found = findRoute(parse(text, settingsFile)));) {
    const { g, h, group } = found;
    removed.push({ ...group, hooks: [group.hooks[h]] });
    const event = at(spans(text), 'hooks', 'UserPromptSubmit');
    text = group.hooks.length === 1 ? cut(text, event, g) : cut(text, at(event, g, 'hooks'), h);
    parse(text, settingsFile);
  }
  return { text, removed };
}
function addRoute(text, groups) {
  for (const group of groups) {
    const root = spans(text);
    const event = at(root, 'hooks', 'UserPromptSubmit');
    const source = JSON.stringify(group);
    text = event ? add(text, event, source)
      : at(root, 'hooks') ? add(text, at(root, 'hooks'), `"UserPromptSubmit":[${source}]`)
        : add(text, root, `"hooks":{"UserPromptSubmit":[${source}]}`);
  }
  return text;
}
const quoteIfNeeded = (p) => (/[\s&()^]/.test(p) ? `"${p}"` : p);
const detachCmd = (source) => {
  const script = quoteIfNeeded(join(repo, 'plugin', 'hooks', 'ingest-detach.js').replaceAll('\\', '/'));
  return `node ${script} ${source}`;
};
const agyHooks = () => {
  // Antigravity runs this through cmd /c: quote only when the path needs it.
  const script = quoteIfNeeded(join(repo, 'plugin', 'hooks', 'astral.js').replaceAll('\\', '/'));
  const run = (command, timeout) => [{ type: 'command', command: `node ${script} ${command} antigravity`, timeout }];
  return {
    SessionStart: run('session-start', 8),
    PreInvocation: run('route', 5),
    Stop: [{ type: 'command', command: detachCmd('antigravity'), timeout: 2 }],
  };
};
const geminiSessionEndHook = () => ({
  hooks: [{ type: 'command', command: detachCmd('gemini'), timeout: 2 }],
});
const claudeSessionEndHook = () => ({
  hooks: [{ type: 'command', command: detachCmd('claude'), timeout: 2 }],
});
const hasIngestDetach = (groups) =>
  Array.isArray(groups) && groups.some(g => Array.isArray(g?.hooks) && g.hooks.some(h => /ingest-detach\.js/.test(String(h?.command ?? ''))));

function state() {
  const text = read(settingsFile);
  const settings = text === null ? {} : parse(text, settingsFile);
  const installed = read(join(claude, 'plugins', 'installed_plugins.json'));
  const enabled = Object.entries(settings.enabledPlugins ?? {}).filter(([, on]) => on).map(([id]) => id);
  return {
    text, settings,
    ponytail: enabled.filter(id => id.startsWith('ponytail@')),
    ponytailInstalled: installed ? Object.keys(parse(installed, 'installed_plugins.json').plugins ?? {}).filter(id => id.startsWith('ponytail@')) : [],
    directHooks: /ponytail-(activate|mode-tracker|subagent)\.js/.test(JSON.stringify(settings.hooks ?? {})),
    ours: enabled.includes('astral-router@astral-router'),
    options: Object.keys(settings.pluginConfigs?.['ponytail@ponytail']?.options ?? {}),
    route: Boolean(findRoute(settings)),
  };
}

function check() {
  const s = state();
  const current = read(homeFile)?.trim();
  const agy = read(agyFile);
  const agyObj = agy !== null ? parse(agy, agyFile)['astral-router'] : null;
  const gem = read(geminiSettingsFile);
  const gemObj = gem !== null ? parse(gem, geminiSettingsFile) : null;
  const lines = [
    `repo: ${repo}${existsSync(join(repo, 'src', 'cli.ts')) ? '' : '  (WARNING: src/cli.ts is missing, our hooks will stay silent)'}`,
    `home file: ${current === undefined ? 'missing, --apply writes it' : current === repo ? 'ok' : `points to ${current}, --apply changes it`}`,
    s.text === null ? `${settingsFile}: not found` : `astral.cmd route hook: ${s.route ? 'present, --apply removes that one entry' : 'absent'}`,
    `claude cleanupPeriodDays: ${s.settings.cleanupPeriodDays ?? 'unset (--apply --retention sets 36500)'}`,
    `claude SessionEnd hook: ${s.ours ? 'via astral-router plugin' : hasIngestDetach(s.settings.hooks?.SessionEnd) ? 'registered directly' : 'not registered'}`,
    `astral-router plugin: ${s.ours ? 'enabled' : 'not enabled'}`,
    s.ponytail.length
      ? `WARNING: ${s.ponytail.join(', ')} is enabled. With this plugin every Ponytail hook runs twice. Disable it: ${s.ponytail.map(id => `claude plugin disable ${id}`).join('; ')}`
      : `ponytail plugin: not enabled in user settings${s.ponytailInstalled.length ? ` (installed: ${s.ponytailInstalled.join(', ')})` : ''}`,
    s.directHooks && `WARNING: ${settingsFile} runs Ponytail scripts itself; remove those hooks or they run twice.`,
    s.options.length && `ponytail@ponytail has options set (${s.options.join(', ')}): enter them again with claude plugin configure astral-router@astral-router`,
    `antigravity hooks: ${agyObj ? (agyObj.Stop ? 'registered (SessionStart, PreInvocation, Stop)' : 'registered (missing Stop; --apply --antigravity adds Stop)') : 'not registered (--apply --antigravity adds them)'}`,
    `gemini hooks: ${gemObj && hasIngestDetach(gemObj.hooks?.SessionEnd) ? 'registered (SessionEnd)' : 'not registered (--apply --gemini adds SessionEnd + retention)'}`,
  ];
  console.log(lines.filter(Boolean).join('\n'));
}

const record = read(undoFile) ? parse(read(undoFile), undoFile) : { files: {}, removed: [], ponytail: [] };

// Stages each new text beside its target, checks every target still holds the read the text was computed from,
// runs `before` (backups, undo record), then renames into place. A change is { file, old, text }; null means no file.
function commit(changes, before) {
  const staged = changes.map(c => {
    const target = c.old === null ? c.file : realpathSync(c.file);
    return { ...c, target, tmp: c.text === null ? null : `${target}.tmp-${process.pid}` };
  });
  const verify = c => {
    if (read(c.file) !== c.old) throw new Error(`${c.file} changed while setup was running. It was not written; run setup again.`);
  };
  try {
    for (const c of staged) {
      if (!c.tmp) continue;
      mkdirSync(dirname(c.tmp), { recursive: true });
      writeFileSync(c.tmp, c.text);
    }
    staged.forEach(verify);
    before();
    for (const c of staged) {
      verify(c);
      if (c.tmp) renameSync(c.tmp, c.target);
      else rmSync(c.target);
    }
  } finally {
    for (const c of staged) if (c.tmp) rmSync(c.tmp, { force: true });
  }
}
function backUp(file, text) {
  writeFileSync(`${file}.bak-${stamp}`, text);
  console.log(`backup: ${file}.bak-${stamp}`);
  return `${file}.bak-${stamp}`;
}

function apply() {
  const s = state();
  // Work out every change before writing any, so a bad file stops the run early. settings.json goes first.
  const changes = [];
  const plan = (file, old, text) => { if (old !== text) changes.push({ file, old, text }); };
  let removed = [];
  if (s.text !== null) {
    const settings = removeRoute(s.text);
    removed = settings.removed;
    let nextClaudeText = settings.text;
    if (args.includes('--retention')) {
      const parsedClaude = parse(nextClaudeText, settingsFile);
      let mutated = false;
      if (parsedClaude.cleanupPeriodDays !== 36500) {
        parsedClaude.cleanupPeriodDays = 36500;
        mutated = true;
      }
      if (!s.ours) {
        parsedClaude.hooks = parsedClaude.hooks && typeof parsedClaude.hooks === 'object' ? parsedClaude.hooks : {};
        for (const ev of ['Stop', 'SubagentStop', 'SessionEnd']) {
          parsedClaude.hooks[ev] = Array.isArray(parsedClaude.hooks[ev]) ? parsedClaude.hooks[ev] : [];
          if (!hasIngestDetach(parsedClaude.hooks[ev])) {
            parsedClaude.hooks[ev].push(claudeSessionEndHook());
            mutated = true;
          }
        }
      }
      if (mutated) {
        nextClaudeText = JSON.stringify(parsedClaude, null, 2) + '\n';
      }
    }
    plan(settingsFile, s.text, nextClaudeText);
  }
  if (args.includes('--antigravity')) {
    const old = read(agyFile), base = old ?? '{}\n';
    const parsedAgy = parse(base, agyFile);
    const desired = agyHooks();
    if (!parsedAgy['astral-router']) {
      const next = add(base, spans(base), `"astral-router":${JSON.stringify(desired)}`);
      parse(next, agyFile);
      plan(agyFile, old, next);
    } else if (!parsedAgy['astral-router'].Stop) {
      parsedAgy['astral-router'] = { ...parsedAgy['astral-router'], Stop: desired.Stop };
      const next = JSON.stringify(parsedAgy, null, 2) + '\n';
      plan(agyFile, old, next);
    }
  }
  if (args.includes('--gemini')) {
    const old = read(geminiSettingsFile), base = old ?? '{}\n';
    const parsedGem = parse(base, geminiSettingsFile);
    let mutated = false;
    parsedGem.hooks = parsedGem.hooks && typeof parsedGem.hooks === 'object' ? parsedGem.hooks : {};
    parsedGem.hooks.SessionEnd = Array.isArray(parsedGem.hooks.SessionEnd) ? parsedGem.hooks.SessionEnd : [];
    if (!hasIngestDetach(parsedGem.hooks.SessionEnd)) {
      parsedGem.hooks.SessionEnd.push(geminiSessionEndHook());
      mutated = true;
    }
    parsedGem.general = parsedGem.general && typeof parsedGem.general === 'object' ? parsedGem.general : {};
    const curRet = parsedGem.general.sessionRetention;
    if (!curRet || curRet.maxAge !== '36500d' || curRet.enabled !== true) {
      parsedGem.general.sessionRetention = { enabled: true, maxAge: '36500d', maxCount: 10000 };
      mutated = true;
    }
    if (mutated) {
      plan(geminiSettingsFile, old, JSON.stringify(parsedGem, null, 2) + '\n');
    }
  }
  plan(homeFile, read(homeFile), repo + '\n');
  commit(changes, () => {
    for (const { file, old, text } of changes) {
      const backup = old === null ? null : backUp(file, old);
      // shas: the contents undo may replace with the backup; none once someone else has edited the file.
      const prior = record.files[file];
      const intact = !prior || prior.shas.includes(sha(old));
      record.files[file] = { backup: prior ? prior.backup : backup, shas: intact ? [sha(old), sha(text)] : [] };
    }
    record.removed = [...new Map([...record.removed, ...removed].map(g => [JSON.stringify(g), g])).values()];
    record.ponytail = [...new Set([...record.ponytail, ...s.ponytail])];
    mkdirSync(dirname(undoFile), { recursive: true });
    writeFileSync(`${undoFile}.tmp`, JSON.stringify(record, null, 2));
    renameSync(`${undoFile}.tmp`, undoFile);
  });
  for (const c of changes) console.log(`wrote: ${c.file}`);
  // Sync latest hooks into any installed Claude Code plugin cache so Claude never runs stale cached hooks.
  const cacheRoot = join(home, '.claude', 'plugins', 'cache', 'astral-router', 'astral-router');
  if (existsSync(cacheRoot)) {
    for (const ver of readdirSync(cacheRoot)) {
      const targetHooks = join(cacheRoot, ver, 'hooks');
      if (!existsSync(targetHooks)) continue;
      for (const f of ['astral.js', 'ingest-detach.js', 'hooks.json']) {
        const src = join(repo, 'plugin', 'hooks', f);
        if (existsSync(src)) copyFileSync(src, join(targetHooks, f));
      }
      console.log(`synced plugin cache hooks: ${targetHooks}`);
    }
  }
  console.log(['', 'Now run, in this order:',
    `  claude plugin marketplace add "${join(repo, 'plugin')}"`,
    ...s.ponytail.map(id => `  claude plugin disable ${id}`),
    '  claude plugin install astral-router@astral-router',
    '  claude plugin configure astral-router@astral-router    (optional: board and webhook)',
    'Then restart Claude Code.',
  ].join('\n'));
}

function undo() {
  if (!read(undoFile)) return console.log(`nothing to undo: ${undoFile} not found`);
  const changes = [];
  for (const [file, was] of Object.entries(record.files)) {
    const old = read(file);
    if (old === null) continue;
    let text = old, how = 'restored';
    if (was.shas.includes(sha(old))) text = was.backup ? readFileSync(was.backup, 'utf8') : null;
    else if (file === homeFile) console.log(`left as it is, edited since --apply: ${file}`);
    else {
      how = 'reverted our entry in';
      const settings = parse(old, file);
      if (file === settingsFile) {
        if (!findRoute(settings)) text = addRoute(old, record.removed);
      } else if (file === geminiSettingsFile) {
        if (Array.isArray(settings.hooks?.SessionEnd)) {
          settings.hooks.SessionEnd = settings.hooks.SessionEnd
            .map(g => (g && Array.isArray(g.hooks)
              ? { ...g, hooks: g.hooks.filter(h => !/ingest-detach\.js/.test(String(h?.command ?? ''))) }
              : g))
            .filter(g => !Array.isArray(g?.hooks) || g.hooks.length > 0);
          if (settings.hooks.SessionEnd.length === 0) delete settings.hooks.SessionEnd;
          if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
          text = JSON.stringify(settings, null, 2) + '\n';
        }
      } else {
        const root = spans(old);
        const i = root.items.findIndex(x => x.key === 'astral-router');
        if (i >= 0) text = cut(old, root, i);
      }
      parse(text, file);
    }
    if (text !== old) changes.push({ file, old, text, how: text === null ? 'removed' : how });
  }
  commit(changes, () => changes.forEach(c => backUp(c.file, c.old)));
  for (const c of changes) console.log(`${c.how}: ${c.file}`);
  renameSync(undoFile, `${undoFile}.bak-${stamp}`);
  console.log(['', 'Now run:',
    '  claude plugin uninstall astral-router@astral-router',
    '  claude plugin marketplace remove astral-router',
    ...record.ponytail.map(id => `  claude plugin enable ${id}`),
    'Then restart Claude Code.',
  ].join('\n'));
}

try {
  if (args.includes('--apply')) apply();
  else if (args.includes('--undo')) undo();
  else check();
} catch (error) {
  console.error(`setup stopped: ${error.message}`);
  process.exitCode = 1;
}
