// Runs the router CLI of the repo named in ~/.config/astral-router/home: astral.js session-start|route [antigravity]
// Never fails and never blocks: no home file, no bun, a crash or a timeout all mean no output and exit 0.
const { spawnSync } = require('child_process');
const { existsSync, readFileSync } = require('fs');
const { homedir } = require('os');
const path = require('path');

const [command, host] = process.argv.slice(2);
const agy = host === 'antigravity';
const clean = s => s.replace(/^\uFEFF/, '').trim();
// Antigravity's JSON, read for at most a second even if stdin is never closed.
const stdin = () => new Promise(resolve => {
  let text = '';
  const done = () => { clearTimeout(timer); resolve(text); };
  const timer = setTimeout(done, 1000);
  process.stdin.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', done).on('error', done);
});
let out = '';
(async () => {
try {
  const repo = clean(readFileSync(path.join(homedir(), '.config', 'astral-router', 'home'), 'utf8'));
  const cli = path.join(repo, 'src', 'cli.ts');
  if (path.isAbsolute(repo) && existsSync(cli)) {
    let input; // Claude Code: the CLI reads the hook JSON from our stdin itself
    if (agy) {
      const e = JSON.parse(clean(await stdin()));
      // PreInvocation fires before every model call: only the first of a turn gets a hint.
      if (command !== 'route' || !e.invocationNum) {
        input = JSON.stringify({ cwd: e.workspacePaths?.[0] ?? e.cwd, prompt: e.lastUserInput });
      }
    }
    if (!agy || input) {
      // cwd is the repo, not the project: bun runs a bunfig.toml it finds in its working folder.
      const run = spawnSync('bun', [cli, command], {
        cwd: repo, input, stdio: [agy ? 'pipe' : 'inherit', 'pipe', 'ignore'], encoding: 'utf8',
        timeout: command === 'route' ? 3000 : 5000, windowsHide: true,
      });
      if (run.status === 0) out = run.stdout;
    }
  }
} catch {}
if (agy) {
  const text = out.trim();
  out = JSON.stringify(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {});
}
process.stdout.write(out, () => process.exit(0));
})();
