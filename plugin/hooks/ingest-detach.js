// Zero-token detached session-ingest hook launcher for Claude Code, Gemini CLI, and Antigravity.
// Reads stdin JSON (<=500ms), debounces rapid Stop+SessionEnd events per transcript (3s default),
// writes payload to a temp file (avoiding Windows stdin pipe races),
// spawns Cortex CLI detached & hidden with --file <tmp> --delete-file, prints {} to stdout, exits 0 in <50ms.
const { spawn } = require('child_process');
const { createHash } = require('crypto');
const { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('fs');
const { homedir, tmpdir } = require('os');
const path = require('path');

const source = (process.argv[2] || 'router').toLowerCase();
const debounceMs = Number(process.env.ASTRAL_HOOK_DEBOUNCE_MS ?? 3000);

function resolveStateDir() {
  return process.env.ASTRAL_AI_SESSIONS_DIR
    ? path.join(process.env.ASTRAL_AI_SESSIONS_DIR, 'state')
    : path.resolve(__dirname, '..', '..', '..', 'ai-sessions', 'state');
}

function logErr(msg) {
  try {
    const stateDir = resolveStateDir();
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(path.join(stateDir, 'ingest-watch.log'), `${new Date().toISOString()} HOOK(${source}) ${msg}\n`);
  } catch {
    // ignore logging failure
  }
}

function resolveCortexCli() {
  if (process.env.ASTRAL_CORTEX_CLI && existsSync(process.env.ASTRAL_CORTEX_CLI)) {
    return process.env.ASTRAL_CORTEX_CLI;
  }
  const sibling = path.resolve(__dirname, '..', '..', '..', 'cortex', 'dist', 'src', 'cli.js');
  if (existsSync(sibling)) return sibling;
  try {
    const routerHome = readFileSync(path.join(homedir(), '.config', 'astral-router', 'home'), 'utf8')
      .replace(/^\uFEFF/, '')
      .trim();
    if (routerHome) {
      const fromHome = path.resolve(routerHome, '..', 'cortex', 'dist', 'src', 'cli.js');
      if (existsSync(fromHome)) return fromHome;
    }
  } catch {
    // ignore
  }
  return null;
}

function shouldDebounce(payload) {
  if (!Number.isFinite(debounceMs) || debounceMs <= 0) return false;
  let keyPart = source;
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed === 'object') {
      const id = parsed.transcript_path || parsed.transcriptPath || parsed.conversationId || parsed.session_id;
      if (typeof id === 'string' && id.trim()) keyPart = `${source}:${id.trim().toLowerCase()}`;
    }
  } catch {
    // non-JSON payload uses source-level key
  }
  const hash = createHash('sha256').update(keyPart).digest('hex').slice(0, 16);
  const stampDir = path.join(resolveStateDir(), 'debounce');
  const stampFile = path.join(stampDir, `${hash}.stamp`);
  try {
    if (existsSync(stampFile)) {
      const age = Date.now() - statSync(stampFile).mtimeMs;
      if (age >= 0 && age < debounceMs) return true;
    }
    mkdirSync(stampDir, { recursive: true });
    writeFileSync(stampFile, `${Date.now()}\n`, 'utf8');
  } catch {
    // never block ingestion if debounce dir is unwritable
  }
  return false;
}

function writeTempPayload(payload) {
  const filename = `hook-${process.pid}-${Date.now()}.json`;
  for (const dir of [resolveStateDir(), tmpdir()]) {
    try {
      mkdirSync(dir, { recursive: true });
      const target = path.join(dir, filename);
      writeFileSync(target, payload || '{}', 'utf8');
      return target;
    } catch {
      // try fallback dir
    }
  }
  return null;
}

function readStdinBounded(timeoutMs = 500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let text = '';
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { text += chunk; });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
    process.stdin.resume();
  });
}

(async () => {
  try {
    const payload = (await readStdinBounded(500)).trim();
    const cli = resolveCortexCli();
    if (cli && !shouldDebounce(payload)) {
      const tmpFile = writeTempPayload(payload);
      if (tmpFile) {
        const child = spawn(
          process.execPath,
          [cli, 'ingest-hook', '--source', source, '--file', tmpFile, '--delete-file'],
          {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        child.unref();
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`ingest-detach: ${msg}\n`);
    logErr(`ERROR ${msg}`);
  }
  process.stdout.write('{}\n', () => process.exit(0));
})();
