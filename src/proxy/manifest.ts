// Lightweight zero-dependency tool-manifest reader with mtime+size caching.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type ManifestTool = {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: Record<string, unknown>;
};

export type Manifest = Record<string, { server: string; version: string; tools: ManifestTool[] }>;

export const MANIFEST = join(import.meta.dir, "..", "..", "tool-manifest.json");

const manifestCache = new Map<string, { mtimeMs: number; size: number; data: Manifest }>();

/** Cached in memory by file mtime+size so unchanged reads do zero JSON.parse while re-syncs reload immediately. */
export function readManifest(file = MANIFEST): Manifest {
  try {
    const st = statSync(file);
    const cached = manifestCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    manifestCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
    return parsed;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      manifestCache.delete(file);
      return {};
    }
    throw new Error(`Cannot read ${file}; run: bun scripts/sync-tools.ts`);
  }
}
