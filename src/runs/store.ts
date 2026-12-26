import fs from "node:fs";
import path from "node:path";
import type { UsageBlock } from "./health.js";

export const RUN_STATUSES = [
  "queued",
  "running",
  "done",
  "failed",
  "timeout",
  "aborted",
  "stale",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_STATUSES: readonly RunStatus[] = [
  "done",
  "failed",
  "timeout",
  "aborted",
  "stale",
];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

export interface RunRecord {
  id: string;
  name: string;
  status: RunStatus;
  cwd: string;
  branch: string | null;
  agent: string | null;
  model: string;
  model_note: string | null;
  allow_shared_cwd: boolean;
  attempts: number;
  owner_pid: number;
  /** Owning Claude session (see owner.ts). Absent on records written before 1.5.0. */
  owner_id?: string | null;
  owner_label?: string | null;
  pid: number | null;
  pgid: number | null;
  created: number;
  started: number | null;
  finished: number | null;
  last_activity: number;
  exit_code: number | null;
  signal: string | null;
  final_text: string | null;
  final_truncated: boolean;
  last_line: string | null;
  error: string | null;
  prompt_file: string;
  log_file: string;
  /** Pool id when the run is a unit worker of pool mode (owned by its supervisor). */
  pool?: string | null;
  /** Classified failure (see errors.ts). Absent on records written before 1.6.0. */
  error_kind?: string | null;
  /** Raw error text as opencode reported it, before classification. */
  error_raw?: string | null;
  error_excerpt?: string | null;
  /** Hard timeout and idle limit of this run, in ms (1.6.0+). Absent: the settings apply. */
  timeout_ms?: number | null;
  idle_ms?: number | null;
  /** Queued runs expire after this many ms without starting (1.6.0+). */
  queue_ttl_ms?: number | null;
  /** Models that ran this run, in order, when it switched to a fallback model (1.9.0+). */
  attempted_models?: string[];
  /** Set when the run ended because its model was out of usage: provider, reset time, block (1.9.0+). */
  usage_limit?: (UsageBlock & { next_model: string | null }) | null;
  /** Ordered fallback models for this run; a usage or rate-limit failure moves to the next (1.9.0+). */
  fallback_models?: string[];
}

/** Persists one JSON file per run under the runs directory. Writes are atomic (tmp + rename). */
/** Files changed more recently than this are re-read on every call (see readCached). */
const RACY_NS = 2_000_000_000n;

export class RunStore {
  /** Parsed records keyed by run id, valid while the file's inode, size and change times match. */
  private readonly cache = new Map<string, { key: string; record: RunRecord }>();

  constructor(readonly dir: string) {}

  private fileFor(id: string): string {
    if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error(`invalid run id: ${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  save(record: RunRecord): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.fileFor(record.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  get(id: string): RunRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.fileFor(id), "utf8")) as RunRecord;
      return isRunRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Every valid record, newest first. Each file is stat'ed but parsed only when it changed since
   * the last call (writes are tmp + rename, so a changed record always has a new inode). Returned
   * records are copies, so callers may mutate them without touching the cache.
   */
  list(): RunRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      this.cache.clear();
      return [];
    }
    const present = new Set<string>();
    const records: RunRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      present.add(id);
      const record = this.readCached(id);
      if (record) records.push({ ...record });
    }
    for (const id of this.cache.keys()) if (!present.has(id)) this.cache.delete(id);
    return records.sort((a, b) => b.created - a.created);
  }

  /** Single record through the same stat-keyed cache as list(). Returns the cached object: copy before mutating. */
  readCached(id: string): RunRecord | null {
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(this.fileFor(id), { bigint: true });
    } catch {
      this.cache.delete(id);
      return null;
    }
    const key = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const hit = this.cache.get(id);
    if (hit?.key === key) return hit.record;
    // Stat runs before the read: a replacement in between only causes one extra parse next call.
    const record = this.get(id);
    // Racy timestamps: a file changed within the last RACY_NS may be rewritten again inside the same
    // kernel timestamp tick with the same size, so its key cannot prove freshness. Do not cache it.
    const racy = stat.ctimeNs > BigInt(Date.now()) * 1_000_000n - RACY_NS;
    if (record && !racy) this.cache.set(id, { key, record });
    else this.cache.delete(id);
    return record;
  }
}

function isRunRecord(value: unknown): value is RunRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<RunRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.status === "string" &&
    (RUN_STATUSES as readonly string[]).includes(record.status) &&
    typeof record.cwd === "string" &&
    typeof record.created === "number"
  );
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Guard against PID reuse: on Linux the live process must still be an opencode command. */
export function looksLikeOpencode(pid: number): boolean {
  if (!fs.existsSync("/proc")) return isProcessAlive(pid);
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return cmdline.includes("opencode");
  } catch {
    return false;
  }
}

export function killProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Group already gone.
  }
}
