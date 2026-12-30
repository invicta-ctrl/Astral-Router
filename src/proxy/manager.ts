// Child MCP servers over stdio: started on first call, shared, stopped when idle.
// Nothing from a child ever reaches our stdout.
import { dlopen } from "bun:ffi";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export type ServerDef = {
  command: string; args: string[]; description: string; env?: Record<string, string>; idleMinutes?: number; idleTtlMs?: number;
};

export type ManagerOptions = {
  /** Default idle TTL in ms when a server omits idleTtlMs / idleMinutes. Defaults to 300_000 (5 min). */
  idleTtlMs?: number;
  /** Graceful close timeout before force-killing child tree. Defaults to 5_000 ms. */
  closeTimeoutMs?: number;
  /** Periodic idle reaper sweep interval in ms. */
  reapIntervalMs?: number;
};

const START_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TTL_MS = 300_000;
const ROOT = resolve(import.meta.dir, "..", "..");

const INHERIT = [
  "PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "USERNAME",
  "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];
const SECRET = /^ASTRAL_ROUTER_|TOKEN|SECRET|PASSW|CREDENTIAL|API_?KEY|PRIVATE_?KEY/i;

export function childEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const name of INHERIT) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  Object.assign(env, extra);
  for (const name of Object.keys(env)) if (SECRET.test(name)) delete env[name];
  return env;
}

/** No shell: npx.cmd is replaced by node running npx-cli.js, and other batch files are refused. */
function commandLine({ command, args }: ServerDef): [string, string[]] {
  if (command === "npx") {
    const node = Bun.which("node");
    if (!node) throw new Error("node is not on PATH");
    return [node, [join(dirname(node), "node_modules", "npm", "bin", "npx-cli.js"), ...args]];
  }
  const path = Bun.which(command) ?? command;
  if (/\.(cmd|bat)$/i.test(path)) throw new Error(`batch files are not run; use node with the script path`);
  return [path, args];
}

const kernel32 = process.platform === "win32"
  ? dlopen("kernel32.dll", {
      CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
      SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
      OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
      AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
      CloseHandle: { args: ["ptr"], returns: "i32" },
    }).symbols
  : null;

/**
 * Puts the child in a Windows job object (or uses POSIX SIGKILL cleanup on non-Windows).
 * Closing the job, or this process dying however it dies, ends everything the child started.
 */
function contain(pid: number) {
  if (!kernel32) {
    let open = true;
    return () => {
      if (open) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
      }
      open = false;
    };
  }
  const job = kernel32.CreateJobObjectW(null, null);
  const limits = new Uint32Array(36); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, 144 bytes
  limits[4] = 0x2000; // LimitFlags = KILL_ON_JOB_CLOSE
  const child = kernel32.OpenProcess(0x0101, 0, pid); // TERMINATE | SET_QUOTA
  const ok = job && child && kernel32.SetInformationJobObject(job, 9, limits, limits.byteLength) &&
    kernel32.AssignProcessToJobObject(job, child);
  if (child) kernel32.CloseHandle(child);
  if (!ok) {
    if (job) kernel32.CloseHandle(job);
    throw new Error("could not put the process in a Windows job, so it was ended");
  }
  let open = true;
  return () => {
    if (open) kernel32.CloseHandle(job);
    open = false;
  };
}

/** A start that stop() interrupted: the caller is told, but it is not the server's error. */
class Cancelled extends Error {}

type Child = {
  ready: Promise<Client>;
  stop: () => Promise<void>;
  killSync: () => void;
  pid?: number;
  busy: number;
  lastUsedAt: number;
  timer?: Timer;
};

type ActiveEntry = { closeAll: () => Promise<void>; killSync: () => void };
const activeManagers = new Set<ActiveEntry>();
let hooksInstalled = false;

function installProcessHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const triggerCloseAll = () => {
    for (const entry of [...activeManagers]) void entry.closeAll();
  };
  const triggerKillSync = () => {
    for (const entry of [...activeManagers]) entry.killSync();
  };
  process.stdin.once("end", triggerCloseAll);
  process.stdin.once("close", triggerCloseAll);
  process.once("beforeExit", triggerCloseAll);
  process.once("exit", triggerKillSync);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const onSignal = () => {
      const entries = [...activeManagers];
      const solo = process.listenerCount(signal) === 1;
      const done = Promise.allSettled(entries.map((e) => e.closeAll()));
      if (!solo) return;
      void done.finally(() => {
        process.removeListener(signal, onSignal);
        try {
          process.kill(process.pid, signal);
        } catch {
          process.exit(signal === "SIGINT" ? 130 : 143);
        }
      });
    };
    process.on(signal, onSignal);
  }
}

export function createManager(defs: Record<string, ServerDef>, options?: ManagerOptions) {
  const running = new Map<string, Child>();
  const errors = new Map<string, string>();
  const defaultIdleTtlMs = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const closeTimeoutMs = options?.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
  const sweepMs = options?.reapIntervalMs ?? Math.min(30_000, Math.max(50, defaultIdleTtlMs));
  let reaper: Timer | undefined;

  const ttlOf = (name: string): number => {
    const def = defs[name]!;
    if (typeof def.idleTtlMs === "number" && Number.isFinite(def.idleTtlMs) && def.idleTtlMs >= 0) return def.idleTtlMs;
    if (typeof def.idleMinutes === "number" && Number.isFinite(def.idleMinutes) && def.idleMinutes >= 0) return def.idleMinutes * 60_000;
    return defaultIdleTtlMs;
  };

  async function stopAll() {
    await Promise.all([...running.values()].map((child) => child.stop()));
  }

  function killAllSync() {
    for (const child of [...running.values()]) child.killSync();
  }

  const entry: ActiveEntry = { closeAll: stopAll, killSync: killAllSync };

  function stopReaperIfEmpty() {
    if (running.size === 0) {
      if (reaper) {
        clearInterval(reaper);
        reaper = undefined;
      }
      activeManagers.delete(entry);
    }
  }

  async function reapIdle(now = Date.now()): Promise<number> {
    const toStop: Child[] = [];
    for (const [name, child] of running) {
      if (child.busy === 0 && now - child.lastUsedAt >= ttlOf(name)) toStop.push(child);
    }
    if (!toStop.length) return 0;
    await Promise.all(toStop.map((child) => child.stop()));
    return toStop.length;
  }

  function ensureReaper() {
    if (!reaper) {
      reaper = setInterval(() => { void reapIdle().catch(() => {}); }, sweepMs);
      reaper.unref();
    }
  }

  function launch(name: string): Child {
    const def = defs[name]!;
    const [command, args] = commandLine(def);
    const rel = relative(ROOT, process.cwd());
    const transport = new StdioClientTransport({
      command, args, env: childEnv(def.env), stderr: "pipe",
      // never start a child inside this project, whose .env some runtimes load by themselves
      cwd: rel.startsWith("..") || isAbsolute(rel) ? process.cwd() : tmpdir(),
    });
    let tail = "";
    transport.stderr!.on("data", (chunk) => { tail = (tail + chunk).slice(-2000); });
    const client = new Client({ name: "astral-router", version: "1.0.0" });

    let release = () => {};
    let stopped = false;
    let stopPromise: Promise<void> | undefined;
    const start = transport.start.bind(transport);
    transport.start = async () => {
      if (stopped) throw new Cancelled();
      const spawned = start(); // spawns before returning, so nothing can run between spawn and contain
      const pid = transport.pid;
      if (pid) {
        try {
          release = contain(pid);
        } catch (error) {
          spawned.catch(() => {});
          process.kill(pid, "SIGKILL");
          throw error;
        }
        child.pid = pid;
      }
      await spawned;
    };
    const forget = () => {
      clearTimeout(child.timer);
      if (running.get(name) === child) running.delete(name);
      stopReaperIfEmpty();
    };
    client.onclose = () => { forget(); release(); };
    const child: Child = {
      busy: 0,
      lastUsedAt: Date.now(),
      ready: undefined!,
      killSync() {
        stopped = true;
        forget();
        release();
      },
      stop() {
        if (stopPromise) return stopPromise;
        stopped = true;
        forget();
        stopPromise = (async () => {
          // lets the child exit cleanly first, then force-kills via release() if close hangs
          let lateTimer: Timer | undefined;
          const late = new Promise<void>((done) => {
            lateTimer = setTimeout(done, closeTimeoutMs);
            lateTimer.unref();
          });
          await Promise.race([client.close().catch(() => {}), late]);
          clearTimeout(lateTimer);
          release();
        })();
        return stopPromise;
      },
    };
    running.set(name, child);
    activeManagers.add(entry);
    installProcessHooks();
    ensureReaper();
    child.ready = client.connect(transport, { timeout: START_TIMEOUT_MS }).then(() => client, async (error) => {
      const cancelled = stopped;
      await child.stop();
      if (cancelled) throw new Cancelled("stopped while starting");
      throw new Error(`failed to start: ${error.message}${tail.trim() ? `\nstderr: ${tail.trim().slice(-800)}` : ""}`);
    });

    return child;
  }

  /** Runs one request against the server's single instance, starting it if needed. */
  async function use<T>(name: string, request: (client: Client, timeout: { timeout: number }) => Promise<T>) {
    if (!Object.hasOwn(defs, name)) throw new Error(`unknown server "${name}"`);
    let child: Child | undefined;
    try {
      child = running.get(name) ?? launch(name);
      child.busy++;
      child.lastUsedAt = Date.now();
      clearTimeout(child.timer);
      return await request(await child.ready, { timeout: CALL_TIMEOUT_MS });
    } catch (error) {
      let message = `${name}: ${(error as Error).message}`;
      for (const value of Object.values(defs[name]!.env ?? {})) {
        if (value.length > 3) message = message.replaceAll(value, "***");
      }
      if (!(error instanceof Cancelled)) errors.set(name, message);
      throw new Error(message);
    } finally {
      if (child) {
        child.lastUsedAt = Date.now();
        if (--child.busy === 0 && running.get(name) === child) {
          const stop = child.stop;
          child.timer = setTimeout(() => void stop(), ttlOf(name));
          child.timer.unref();
        }
      }
    }
  }

  const status = () => Object.keys(defs).map((name) => {
    const child = running.get(name);
    return {
      name,
      running: !!child,
      pid: child?.pid,
      busy: child?.busy ?? 0,
      idleSeconds: child && !child.busy ? Math.round((Date.now() - child.lastUsedAt) / 1000) : 0,
      lastUsedAt: child?.lastUsedAt,
      lastError: errors.get(name),
    };
  });

  return { use, stopAll, closeAll: stopAll, reapIdle, status };
}

export type Manager = Pick<ReturnType<typeof createManager>, "use" | "stopAll" | "status"> &
  Partial<Pick<ReturnType<typeof createManager>, "closeAll" | "reapIdle">>;
