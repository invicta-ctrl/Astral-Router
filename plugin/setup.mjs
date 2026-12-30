#!/usr/bin/env bun
// bun plugin/setup.mjs [--check | --apply | --undo] [--antigravity] [--gemini] [--retention]
//   [--home <dir>] [--claude-dir <dir>]... [--gemini-dir <dir>]... [--accounts <path>] [--all-profiles] [--sync-instructions]
// --check (default) only reports. --apply backs up each file it changes as <file>.bak-<time>. --undo reverses --apply.
// --antigravity registers SessionStart, PreInvocation, and Stop hooks in ~/.gemini/config/hooks.json (or discovered Antigravity profiles).
// --gemini registers SessionEnd hook and generous session retention in Gemini settings.json.
// --retention sets cleanupPeriodDays: 36500, Stop/SubagentStop/SessionEnd ingest-detach hooks, and plugin parity in Claude settings.json.
// --all-profiles discovers active Claude, Gemini, and Antigravity profiles from <astralRoot>/ai-sessions/state/accounts.json (or --accounts <path>).
// --sync-instructions writes concise (<=35 lines) CLAUDE.md / GEMINI.md global rule files in configured profile dirs (backing up existing files first).
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const USAGE = 'usage: setup.mjs [--check | --apply | --undo] [--antigravity] [--gemini] [--retention] [--home <dir>] [--claude-dir <dir>]... [--gemini-dir <dir>]... [--accounts <path>] [--all-profiles] [--sync-instructions]';
const rawArgs = process.argv.slice(2);
const flags = new Set();
const claudeDirArgs = [];
const geminiDirArgs = [];
let homeArg;
let accountsArg;

for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === '--home') {
    if (!rawArgs[i + 1] || rawArgs[i + 1].startsWith('--')) throw new Error('--home needs a folder');
    homeArg = rawArgs[++i];
  } else if (a === '--claude-dir') {
    if (!rawArgs[i + 1] || rawArgs[i + 1].startsWith('--')) throw new Error('--claude-dir needs a folder');
    claudeDirArgs.push(rawArgs[++i]);
  } else if (a === '--gemini-dir') {
    if (!rawArgs[i + 1] || rawArgs[i + 1].startsWith('--')) throw new Error('--gemini-dir needs a folder');
    geminiDirArgs.push(rawArgs[++i]);
  } else if (a === '--accounts') {
    if (!rawArgs[i + 1] || rawArgs[i + 1].startsWith('--')) throw new Error('--accounts needs a file path');
    accountsArg = rawArgs[++i];
  } else if (['--check', '--apply', '--undo', '--antigravity', '--gemini', '--retention', '--all-profiles', '--sync-instructions'].includes(a)) {
    flags.add(a);
  } else {
    throw new Error(USAGE);
  }
}
if (flags.has('--apply') && flags.has('--undo')) throw new Error(USAGE);

const home = resolve(homeArg ?? homedir());
const repo = resolve(import.meta.dirname, '..');
const pluginDir = join(repo, 'plugin');
const astralRoot = resolve(repo, '..');
const defaultClaude = (!homeArg && process.env.CLAUDE_CONFIG_DIR) || join(home, '.claude');
const defaultGemini = join(home, '.gemini');
const defaultAgyFile = join(defaultGemini, 'config', 'hooks.json');
const defaultAccountsFile = join(astralRoot, 'ai-sessions', 'state', 'accounts.json');
const homeFile = join(home, '.config', 'astral-router', 'home');
const undoFile = join(home, '.config', 'astral-router', 'undo.json');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const allProfiles = flags.has('--all-profiles') || Boolean(accountsArg);
const applyClaudeParity = flags.has('--retention') || allProfiles || claudeDirArgs.length > 0;
const applyGemini = flags.has('--gemini') || allProfiles || geminiDirArgs.length > 0;
const applyAntigravity = flags.has('--antigravity') || allProfiles;
const syncInstructions = flags.has('--sync-instructions');
const STALE_PLUGIN_RE = /download[\\/]mcpfs[\\/]plugin[\\/]?$/i;

const BEGIN_MARKER = '<!-- BEGIN ASTRAL-ROUTER -->';
const END_MARKER = '<!-- END ASTRAL-ROUTER -->';

const GLOBAL_INSTRUCTIONS = [
  '# Global Agent Rules (Astral System)',
  '',
  '1. **Canonical rules**: Follow the workspace `AGENTS.md` (and `docs/CURRENT.md` or accepted spec) as implementation authority.',
  '2. **One writer per repo**: Never edit a repo concurrently with another writer; verify lock state before writing.',
  '3. **Startup order & Zero-Empty-Route**: Always call `astral-router` (`route_task`) FIRST on every turn -> read compact `ai-sessions/handoffs/<slug>.md` (if present) -> read only targeted files. Every turn receives `>= 1` real indexed skill (NEVER `skills: none`).',
  '4. **Fixed 5-Tier Skill Hierarchy**: Tier 1 mandatory coding/writer skills (`improve-codebase-architecture`, `software-architecture`, `grug-brain-skill`, `contrarian`, `subagent-driven-development`) always apply on coding/architecture/debugging/testing/refactor/orchestration turns and are never suppressed; Tier 2 guarantees category/general floor skills; Tiers 3-5 provide differentiated specialists (`Differentiation:`), synergies, and AAS long-tail fallback.',
  '5. **Handoff rule**: Before stopping, hitting usage limits, or switching sessions, update the project handoff with branch@sha, last verification result, and next exact action.',
  '6. **Telemetry rule**: Emit `[Astral Router | cat: ... | skills: ... | tools: ...]` ONLY on the final/substantive reply AFTER calling `route_task`. Never fabricate the header, guess `cat:`, or emit `skills: none` (omit the banner on pure subagent-relay turns where `route_task` was not called). Never emit `cat: pending` or `skills: none yet`.',
].join('\n');

/** Patches ONLY between <!-- BEGIN ASTRAL-ROUTER --> and <!-- END ASTRAL-ROUTER -->, preserving all surrounding user content verbatim. */
function patchMarkedBlock(existing, block) {
  const marked = `${BEGIN_MARKER}\n${block.trim()}\n${END_MARKER}`;
  if (existing === null) return `${marked}\n`;
  // The first END that has a BEGIN before it, with the nearest such BEGIN: a stray marker never pulls user text into the block.
  for (let end = existing.indexOf(END_MARKER); end >= 0; end = existing.indexOf(END_MARKER, end + 1)) {
    const start = end > 0 ? existing.lastIndexOf(BEGIN_MARKER, end - 1) : -1;
    if (start >= 0) return existing.slice(0, start) + marked + existing.slice(end + END_MARKER.length);
  }
  const sep = existing.length === 0 ? '' : existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${sep}${marked}\n`;
}

const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : null);
/** For files whose own text we keep: decoding must not lose a byte. */
const readUtf8 = f => {
  const text = read(f);
  if (text !== null && !readFileSync(f).equals(Buffer.from(text, 'utf8'))) throw new Error(`${f} is not UTF-8, nothing was changed`);
  return text;
};
const sha = text => (text === null ? null : createHash('sha256').update(text).digest('hex'));
const foldPath = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const dedupePaths = list => {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (!p) continue;
    const abs = resolve(p);
    const key = foldPath(abs);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  }
  return out;
};
const parse = (text, file) => {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch (e) { throw new Error(`${file} is not valid JSON, nothing was changed (${e.message})`); }
};

function discoverAccounts(filePath, explicit) {
  const claude = [];
  const gemini = [];
  const antigravity = [];
  const text = read(filePath);
  if (text === null) {
    if (explicit) throw new Error(`accounts file not found: ${filePath}`);
    return { found: false, filePath, claude, gemini, antigravity };
  }
  const data = parse(text, filePath);
  const addEntry = (entry, hintKind) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      if (/claude/i.test(hintKind)) claude.push(entry);
      else if (/agy|antigravity/i.test(hintKind)) antigravity.push(entry.endsWith('.json') ? entry : join(entry, 'config', 'hooks.json'));
      else if (/gemini/i.test(hintKind)) gemini.push(entry);
      return;
    }
    if (typeof entry !== 'object') return;
    if (entry.active === false || entry.enabled === false) return;
    const kind = String(entry.provider ?? entry.kind ?? entry.tool ?? entry.type ?? hintKind ?? '');
    const rawHooks = entry.hooks_file ?? entry.hooksFile;
    const rawDir = entry.config_dir ?? entry.configDir ?? entry.dir ?? entry.path;
    if (/agy|antigravity/i.test(kind)) {
      if (typeof rawHooks === 'string') antigravity.push(rawHooks);
      else if (typeof rawDir === 'string') antigravity.push(rawDir.endsWith('.json') ? rawDir : join(rawDir, 'config', 'hooks.json'));
    } else if (/claude/i.test(kind) && typeof rawDir === 'string') {
      claude.push(rawDir);
    } else if (/gemini/i.test(kind) && typeof rawDir === 'string') {
      gemini.push(rawDir);
    }
  };
  if (data && typeof data === 'object') {
    for (const key of ['claude_dirs', 'claudeDirs']) if (Array.isArray(data[key])) data[key].forEach(d => addEntry(d, 'claude'));
    for (const key of ['gemini_dirs', 'geminiDirs']) if (Array.isArray(data[key])) data[key].forEach(d => addEntry(d, 'gemini'));
    for (const key of ['antigravity_hooks', 'antigravity_dirs', 'antigravityDirs']) if (Array.isArray(data[key])) data[key].forEach(d => addEntry(d, 'antigravity'));
    for (const bucket of ['claude', 'gemini', 'antigravity', 'agy']) {
      const val = data[bucket];
      if (Array.isArray(val)) val.forEach(item => addEntry(item, bucket));
      else if (val && typeof val === 'object') Object.values(val).forEach(item => addEntry(item, bucket));
    }
    for (const listKey of ['profiles', 'accounts']) {
      const val = data[listKey];
      if (Array.isArray(val)) val.forEach(item => addEntry(item, ''));
      else if (val && typeof val === 'object') {
        for (const [k, v] of Object.entries(val)) addEntry(v, k);
      }
    }
  }
  return { found: true, filePath, claude, gemini, antigravity };
}

function resolveProfiles() {
  const accountsPath = accountsArg ? resolve(accountsArg) : defaultAccountsFile;
  const discovered = allProfiles
    ? discoverAccounts(accountsPath, Boolean(accountsArg))
    : { found: false, filePath: accountsPath, claude: [], gemini: [], antigravity: [] };

  const claudeDirs = dedupePaths(
    allProfiles
      ? [defaultClaude, ...discovered.claude, ...claudeDirArgs]
      : (claudeDirArgs.length ? claudeDirArgs : [defaultClaude]),
  );
  const geminiDirs = dedupePaths(
    allProfiles
      ? [defaultGemini, ...discovered.gemini, ...geminiDirArgs]
      : (geminiDirArgs.length ? geminiDirArgs : [defaultGemini]),
  );
  const agyFiles = dedupePaths(
    allProfiles ? [defaultAgyFile, ...discovered.antigravity] : [defaultAgyFile],
  );
  return { discovered, claudeDirs, geminiDirs, agyFiles };
}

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
function removeRoute(text, fileLabel) {
  const removed = [];
  for (let found; (found = findRoute(parse(text, fileLabel)));) {
    const { g, h, group } = found;
    removed.push({ ...group, hooks: [group.hooks[h]] });
    const event = at(spans(text), 'hooks', 'UserPromptSubmit');
    text = group.hooks.length === 1 ? cut(text, event, g) : cut(text, at(event, g, 'hooks'), h);
    parse(text, fileLabel);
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
const quoteIfNeeded = p => (/[\s&()^]/.test(p) ? `"${p}"` : p);
const detachCmd = source => {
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
const detachHookGroup = source => ({
  hooks: [{ type: 'command', command: detachCmd(source), timeout: 2 }],
});
const hasIngestDetach = groups =>
  Array.isArray(groups) && groups.some(g => Array.isArray(g?.hooks) && g.hooks.some(h => /ingest-detach\.js/.test(String(h?.command ?? ''))));

function stripIngestDetach(settings, events) {
  let changed = false;
  if (!settings.hooks || typeof settings.hooks !== 'object') return false;
  for (const ev of events) {
    if (!Array.isArray(settings.hooks[ev])) continue;
    const before = JSON.stringify(settings.hooks[ev]);
    settings.hooks[ev] = settings.hooks[ev]
      .map(g => (g && Array.isArray(g.hooks)
        ? { ...g, hooks: g.hooks.filter(h => !/ingest-detach\.js/.test(String(h?.command ?? ''))) }
        : g))
      .filter(g => !Array.isArray(g?.hooks) || g.hooks.length > 0);
    if (settings.hooks[ev].length === 0) delete settings.hooks[ev];
    if (JSON.stringify(settings.hooks[ev] ?? null) !== before) changed = true;
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return changed;
}

function repointStalePluginPaths(obj) {
  let changed = false;
  const walk = value => {
    if (typeof value === 'string') {
      if (STALE_PLUGIN_RE.test(value.trim())) {
        changed = true;
        return pluginDir;
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = walk(v);
      return out;
    }
    return value;
  };
  return { value: walk(obj), changed };
}

function claudeState(claudeDir) {
  const settingsFile = join(claudeDir, 'settings.json');
  const text = read(settingsFile);
  const settings = text === null ? {} : parse(text, settingsFile);
  const installedFile = join(claudeDir, 'plugins', 'installed_plugins.json');
  const installed = read(installedFile);
  const marketplacesFile = join(claudeDir, 'plugins', 'known_marketplaces.json');
  const marketplaces = read(marketplacesFile);
  const enabled = Object.entries(settings.enabledPlugins ?? {}).filter(([, on]) => on).map(([id]) => id);
  return {
    claudeDir,
    settingsFile,
    installedFile,
    installedText: installed,
    marketplacesFile,
    marketplacesText: marketplaces,
    text,
    settings,
    ponytail: enabled.filter(id => id.startsWith('ponytail@')),
    ponytailInstalled: installed ? Object.keys(parse(installed, installedFile).plugins ?? {}).filter(id => id.startsWith('ponytail@')) : [],
    directHooks: /ponytail-(activate|mode-tracker|subagent)\.js/.test(JSON.stringify(settings.hooks ?? {})),
    ours: enabled.includes('astral-router@astral-router'),
    options: Object.keys(settings.pluginConfigs?.['ponytail@ponytail']?.options ?? {}),
    route: Boolean(findRoute(settings)),
    staleMarketplace: Boolean(marketplaces && repointStalePluginPaths(parse(marketplaces, marketplacesFile)).changed),
    staleInstalled: Boolean(installed && repointStalePluginPaths(parse(installed, installedFile)).changed),
    detachOk: ['Stop', 'SubagentStop', 'SessionEnd'].every(ev => hasIngestDetach(settings.hooks?.[ev])),
  };
}

function check() {
  const { discovered, claudeDirs, geminiDirs, agyFiles } = resolveProfiles();
  const current = read(homeFile)?.trim();
  const lines = [
    `repo: ${repo}${existsSync(join(repo, 'src', 'cli.ts')) ? '' : '  (WARNING: src/cli.ts is missing, our hooks will stay silent)'}`,
    `home file: ${current === undefined ? 'missing, --apply writes it' : current === repo ? 'ok' : `points to ${current}, --apply changes it`}`,
  ];
  if (allProfiles) {
    lines.push(`accounts file: ${discovered.found ? discovered.filePath : `not found (${discovered.filePath}), using defaults`}`);
  }
  for (const dir of claudeDirs) {
    const s = claudeState(dir);
    lines.push(
      `claude [${dir}]:`,
      `  settings: ${s.text === null ? 'not found' : 'present'} | cleanupPeriodDays: ${s.settings.cleanupPeriodDays ?? 'unset'}`,
      `  astral.cmd route hook: ${s.route ? 'present, --apply removes that one entry' : 'absent'}`,
      `  detach hooks (Stop/SubagentStop/SessionEnd): ${s.detachOk ? 'ok' : 'missing'}`,
      `  astral-router plugin: ${s.ours ? 'enabled' : 'not enabled'}${(s.staleMarketplace || s.staleInstalled) ? ' (stale MCPFS plugin path detected)' : ''}`,
      s.ponytail.length ? `  WARNING: ${s.ponytail.join(', ')} enabled (duplicate Ponytail hooks); --apply --retention/--all-profiles disables it.` : '',
      s.directHooks ? `  WARNING: ${s.settingsFile} runs Ponytail scripts directly; remove those hooks or they run twice.` : '',
      s.options.length ? `  ponytail@ponytail options (${s.options.join(', ')}): re-enter with claude plugin configure astral-router@astral-router` : '',
      `  CLAUDE.md: ${read(join(dir, 'CLAUDE.md')) !== null ? 'present' : 'absent'}${syncInstructions ? ' (--apply --sync-instructions writes)' : ''}`,
    );
  }
  for (const dir of geminiDirs) {
    const gemFile = join(dir, 'settings.json');
    const gem = read(gemFile);
    const gemObj = gem !== null ? parse(gem, gemFile) : null;
    const retOk = gemObj?.general?.sessionRetention?.enabled === true && gemObj?.general?.sessionRetention?.maxAge === '36500d';
    lines.push(
      `gemini [${dir}]: SessionEnd=${gemObj && hasIngestDetach(gemObj.hooks?.SessionEnd) ? 'ok' : 'missing'}, retention=${retOk ? '36500d' : 'unset'}, GEMINI.md=${read(join(dir, 'GEMINI.md')) !== null ? 'present' : 'absent'}`,
    );
  }
  for (const agyFile of agyFiles) {
    const agy = read(agyFile);
    const agyObj = agy !== null ? parse(agy, agyFile)['astral-router'] : null;
    lines.push(
      `antigravity [${agyFile}]: ${agyObj ? (agyObj.Stop ? 'registered (SessionStart, PreInvocation, Stop)' : 'registered (missing Stop)') : 'not registered'}`,
    );
  }
  console.log(lines.filter(Boolean).join('\n'));
}

const rawRecord = read(undoFile) ? parse(read(undoFile), undoFile) : {};
const record = {
  files: rawRecord.files ?? {},
  removed: rawRecord.removed ?? [],
  removedByFile: rawRecord.removedByFile ?? {},
  ponytail: rawRecord.ponytail ?? [],
};

// Stages each new text beside its target, checks every target still holds the read the text was computed from,
// runs `before` (backups, undo record), then renames into place.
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
  const { claudeDirs, geminiDirs, agyFiles } = resolveProfiles();
  const changes = [];
  const plan = (file, old, text, kind, meta) => {
    if (old !== text) changes.push({ file, old, text, kind, meta });
  };
  const removedByFile = {};
  const disabledPonytail = [];
  const allRemoved = [];

  for (const dir of claudeDirs) {
    const s = claudeState(dir);
    if (s.text !== null || applyClaudeParity) {
      const base = s.text ?? '{}\n';
      const cleaned = removeRoute(base, s.settingsFile);
      if (cleaned.removed.length) {
        removedByFile[s.settingsFile] = cleaned.removed;
        allRemoved.push(...cleaned.removed);
      }
      let nextText = cleaned.text;
      const meta = { addedEvents: [], enabledPlugin: false, disabledPonytail: [] };
      if (applyClaudeParity) {
        const parsed = parse(nextText, s.settingsFile);
        let mutated = false;
        if (parsed.cleanupPeriodDays !== 36500) {
          parsed.cleanupPeriodDays = 36500;
          mutated = true;
        }
        parsed.hooks = parsed.hooks && typeof parsed.hooks === 'object' ? parsed.hooks : {};
        for (const ev of ['Stop', 'SubagentStop', 'SessionEnd']) {
          parsed.hooks[ev] = Array.isArray(parsed.hooks[ev]) ? parsed.hooks[ev] : [];
          if (!hasIngestDetach(parsed.hooks[ev])) {
            parsed.hooks[ev].push(detachHookGroup('claude'));
            meta.addedEvents.push(ev);
            mutated = true;
          }
        }
        parsed.enabledPlugins = parsed.enabledPlugins && typeof parsed.enabledPlugins === 'object' ? parsed.enabledPlugins : {};
        if (parsed.enabledPlugins['astral-router@astral-router'] !== true) {
          parsed.enabledPlugins['astral-router@astral-router'] = true;
          meta.enabledPlugin = true;
          mutated = true;
        }
        for (const id of Object.keys(parsed.enabledPlugins)) {
          if (id.startsWith('ponytail@') && parsed.enabledPlugins[id]) {
            parsed.enabledPlugins[id] = false;
            meta.disabledPonytail.push(id);
            disabledPonytail.push(id);
            mutated = true;
          }
        }
        if (mutated) nextText = JSON.stringify(parsed, null, 2) + '\n';
      }
      plan(s.settingsFile, s.text, nextText, 'claude-settings', meta);
    }

    if (applyClaudeParity) {
      // Repoint any stale MCPFS plugin paths and ensure astral-router marketplace points to <routerDir>/plugin.
      const mpBase = s.marketplacesText ?? '{}\n';
      const mpParsed = parse(mpBase, s.marketplacesFile);
      const mpWalk = repointStalePluginPaths(mpParsed);
      const nextMp = mpWalk.value && typeof mpWalk.value === 'object' ? mpWalk.value : {};
      let mpChanged = mpWalk.changed;
      const curEntry = nextMp['astral-router'];
      if (!curEntry || curEntry?.source?.path !== pluginDir || curEntry?.installLocation !== pluginDir) {
        nextMp['astral-router'] = {
          ...(curEntry && typeof curEntry === 'object' ? curEntry : {}),
          source: { source: 'directory', path: pluginDir },
          installLocation: pluginDir,
        };
        mpChanged = true;
      }
      if (mpChanged) plan(s.marketplacesFile, s.marketplacesText, JSON.stringify(nextMp, null, 2) + '\n', 'claude-marketplaces');

      if (s.installedText !== null) {
        const instWalk = repointStalePluginPaths(parse(s.installedText, s.installedFile));
        if (instWalk.changed) {
          plan(s.installedFile, s.installedText, JSON.stringify(instWalk.value, null, 2) + '\n', 'claude-installed');
        }
      }
    }

    if (syncInstructions) {
      const mdFile = join(dir, 'CLAUDE.md');
      const oldMd = readUtf8(mdFile);
      plan(mdFile, oldMd, patchMarkedBlock(oldMd, GLOBAL_INSTRUCTIONS), 'instructions');
    }
  }

  if (applyAntigravity) {
    for (const agyFile of agyFiles) {
      const old = read(agyFile);
      const base = old ?? '{}\n';
      const parsedAgy = parse(base, agyFile);
      const desired = agyHooks();
      if (!parsedAgy['astral-router']) {
        const next = add(base, spans(base), `"astral-router":${JSON.stringify(desired)}`);
        parse(next, agyFile);
        plan(agyFile, old, next, 'agy-hooks');
      } else if (!parsedAgy['astral-router'].Stop) {
        parsedAgy['astral-router'] = { ...parsedAgy['astral-router'], Stop: desired.Stop };
        plan(agyFile, old, JSON.stringify(parsedAgy, null, 2) + '\n', 'agy-hooks');
      }
    }
  }

  if (applyGemini) {
    for (const dir of geminiDirs) {
      const gemFile = join(dir, 'settings.json');
      const old = read(gemFile);
      const base = old ?? '{}\n';
      const parsedGem = parse(base, gemFile);
      let mutated = false;
      parsedGem.hooks = parsedGem.hooks && typeof parsedGem.hooks === 'object' ? parsedGem.hooks : {};
      parsedGem.hooks.SessionEnd = Array.isArray(parsedGem.hooks.SessionEnd) ? parsedGem.hooks.SessionEnd : [];
      if (!hasIngestDetach(parsedGem.hooks.SessionEnd)) {
        parsedGem.hooks.SessionEnd.push(detachHookGroup('gemini'));
        mutated = true;
      }
      parsedGem.general = parsedGem.general && typeof parsedGem.general === 'object' ? parsedGem.general : {};
      const curRet = parsedGem.general.sessionRetention;
      if (!curRet || curRet.maxAge !== '36500d' || curRet.enabled !== true) {
        parsedGem.general.sessionRetention = { enabled: true, maxAge: '36500d', maxCount: 10000 };
        mutated = true;
      }
      if (mutated) plan(gemFile, old, JSON.stringify(parsedGem, null, 2) + '\n', 'gemini-settings');
    }
  }

  if (syncInstructions) {
    for (const dir of geminiDirs) {
      const mdFile = join(dir, 'GEMINI.md');
      const oldMd = readUtf8(mdFile);
      plan(mdFile, oldMd, patchMarkedBlock(oldMd, GLOBAL_INSTRUCTIONS), 'instructions');
    }
  }

  plan(homeFile, read(homeFile), repo + '\n', 'home');

  commit(changes, () => {
    for (const { file, old, text, kind, meta } of changes) {
      const backup = old === null ? null : backUp(file, old);
      const prior = record.files[file];
      const intact = !prior || (prior.shas ?? []).includes(sha(old));
      const mergedMeta = (prior?.meta || meta)
        ? {
            addedEvents: [...new Set([...(prior?.meta?.addedEvents ?? []), ...(meta?.addedEvents ?? [])])],
            enabledPlugin: Boolean(prior?.meta?.enabledPlugin || meta?.enabledPlugin),
            disabledPonytail: [...new Set([...(prior?.meta?.disabledPonytail ?? []), ...(meta?.disabledPonytail ?? [])])],
          }
        : undefined;
      record.files[file] = {
        backup: prior ? prior.backup : backup,
        shas: intact ? [sha(old), sha(text)] : [],
        kind: kind ?? prior?.kind,
        ...(mergedMeta ? { meta: mergedMeta } : {}),
      };
    }
    record.removed = [...new Map([...record.removed, ...allRemoved].map(g => [JSON.stringify(g), g])).values()];
    for (const [f, items] of Object.entries(removedByFile)) {
      const prev = record.removedByFile[f] ?? [];
      record.removedByFile[f] = [...new Map([...prev, ...items].map(g => [JSON.stringify(g), g])).values()];
    }
    record.ponytail = [...new Set([...record.ponytail, ...disabledPonytail])];
    mkdirSync(dirname(undoFile), { recursive: true });
    writeFileSync(`${undoFile}.tmp`, JSON.stringify(record, null, 2));
    renameSync(`${undoFile}.tmp`, undoFile);
  });

  for (const c of changes) console.log(`wrote: ${c.file}`);
  // Sync latest hooks into any installed Claude Code plugin cache across every active Claude profile.
  for (const dir of claudeDirs) {
    const cacheRoot = join(dir, 'plugins', 'cache', 'astral-router', 'astral-router');
    if (!existsSync(cacheRoot)) continue;
    for (const ver of readdirSync(cacheRoot)) {
      const targetHooks = join(cacheRoot, ver, 'hooks');
      if (!existsSync(targetHooks)) continue;
      for (const f of ['astral.js', 'ingest-detach.js', 'hooks.json']) {
        const src = join(repo, 'plugin', 'hooks', f);
        const dst = join(targetHooks, f);
        if (existsSync(src)) {
          if (existsSync(dst) && read(dst) !== read(src)) backUp(dst, read(dst));
          copyFileSync(src, dst);
        }
      }
      console.log(`synced plugin cache hooks: ${targetHooks}`);
    }
  }
  console.log(['', 'Now verify/install in each active Claude profile if needed:',
    `  claude plugin marketplace add "${pluginDir}"`,
    ...disabledPonytail.map(id => `  (disabled duplicate ${id})`),
    '  claude plugin install astral-router@astral-router',
    '  claude plugin configure astral-router@astral-router    (optional: board and webhook)',
    'Then restart active editor/CLI sessions.',
  ].join('\n'));
}

function undo() {
  if (!read(undoFile)) return console.log(`nothing to undo: ${undoFile} not found`);
  const changes = [];
  for (const [file, was] of Object.entries(record.files)) {
    const old = read(file);
    if (old === null) continue;
    const kind = was.kind ?? (
      file === homeFile ? 'home'
        : file === join(defaultClaude, 'settings.json') ? 'claude-settings'
          : file === join(defaultGemini, 'settings.json') ? 'gemini-settings'
            : /[/\\]hooks\.json$/i.test(file) ? 'agy-hooks'
              : 'other'
    );
    let text = old, how = 'restored';
    if ((was.shas ?? []).includes(sha(old))) {
      text = was.backup ? readFileSync(was.backup, 'utf8') : null;
    } else if (kind === 'home' || kind === 'instructions' || kind === 'claude-marketplaces' || kind === 'claude-installed') {
      console.log(`left as it is, edited since --apply: ${file}`);
      continue;
    } else {
      how = 'reverted our entry in';
      const settings = parse(old, file);
      if (kind === 'claude-settings') {
        let next = old;
        const removed = record.removedByFile?.[file] ?? (file === join(defaultClaude, 'settings.json') ? record.removed : []);
        if (removed.length && !findRoute(settings)) next = addRoute(next, removed);
        const parsed = parse(next, file);
        let mutated = next !== old;
        const addedEvents = was.meta?.addedEvents ?? [];
        if (addedEvents.length && stripIngestDetach(parsed, addedEvents)) mutated = true;
        if (was.meta?.enabledPlugin && parsed.enabledPlugins?.['astral-router@astral-router'] === true) {
          delete parsed.enabledPlugins['astral-router@astral-router'];
          if (Object.keys(parsed.enabledPlugins).length === 0) delete parsed.enabledPlugins;
          mutated = true;
        }
        for (const id of was.meta?.disabledPonytail ?? []) {
          parsed.enabledPlugins = parsed.enabledPlugins ?? {};
          parsed.enabledPlugins[id] = true;
          mutated = true;
        }
        if (mutated) text = JSON.stringify(parsed, null, 2) + '\n';
      } else if (kind === 'gemini-settings') {
        if (stripIngestDetach(settings, ['SessionEnd'])) {
          text = JSON.stringify(settings, null, 2) + '\n';
        }
      } else if (kind === 'agy-hooks') {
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
  console.log(['', 'Now run if needed:',
    '  claude plugin uninstall astral-router@astral-router',
    '  claude plugin marketplace remove astral-router',
    ...record.ponytail.map(id => `  claude plugin enable ${id}`),
    'Then restart active editor/CLI sessions.',
  ].join('\n'));
}

try {
  if (flags.has('--apply')) apply();
  else if (flags.has('--undo')) undo();
  else check();
} catch (error) {
  console.error(`setup stopped: ${error.message}`);
  process.exitCode = 1;
}
