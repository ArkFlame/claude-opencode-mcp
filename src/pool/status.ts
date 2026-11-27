import fs from "node:fs";
import path from "node:path";
import { etaFor, isStale, STALE_LOG_MS } from "./core.js";
import { isSupervisorAlive } from "./launch.js";
import { type PoolState, readPoolState, readUnit, type UnitRecord, unitPaths } from "./state.js";

export interface LaneStatus {
  name: string;
  model: string;
  cap: number;
  effective_cap: number;
  running: number;
  done: number;
  failed: number;
  hits: number;
  avg_seconds: number | null;
  backing_off_until: number | null;
  backing_off_until_iso: string | null;
  backing_off_seconds: number;
  last_limit_evidence: string | null;
}

export interface PoolStatusView {
  pool_id: string;
  pool_dir: string;
  status: PoolState["status"] | "unknown";
  reason: string | null;
  supervisor_alive: boolean;
  supervisor_pid: number | null;
  owner_id: string | null;
  owner_label: string | null;
  counts: { total: number; queued: number; running: number; done: number; failed: number };
  lanes: LaneStatus[];
  stale_workers: Array<{ key: string; lane: string | null; idle_seconds: number }>;
  /** Failed units with their exit code, error kind and log, so no `.exit` diffing is needed. */
  failed_units: Array<{
    unit: string;
    exit_code: number | null;
    error_kind: string | null;
    error: string | null;
    log_path: string;
  }>;
  /** Why the supervisor is holding new launches (e.g. "disk_low"), or null. */
  paused_reason: string | null;
  rate_per_minute: number;
  eta_minutes: number | null;
}

const NON_UNIT_JSON = new Set(["pool.json", "config.json", "control.json"]);

function readUnits(poolDir: string): UnitRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(poolDir);
  } catch {
    return [];
  }
  const units: UnitRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || NON_UNIT_JSON.has(name)) continue;
    const unit = readUnit(poolDir, name.slice(0, -".json".length));
    if (unit && typeof unit.key === "string") units.push(unit);
  }
  return units.sort((a, b) => a.key.localeCompare(b.key));
}

/** Pool idle limit from config.json; the 300 s default applies to pools made before it existed. */
function idleLimitOf(poolDir: string): number {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(poolDir, "config.json"), "utf8")) as {
      idleMs?: unknown;
    };
    return typeof config.idleMs === "number" ? config.idleMs : STALE_LOG_MS;
  } catch {
    return STALE_LOG_MS;
  }
}

function logIdleMs(poolDir: string, key: string, now: number): number | null {
  try {
    return now - fs.statSync(unitPaths(poolDir, key).log).mtimeMs;
  } catch {
    return null;
  }
}

/** Per-lane and pool-wide view computed from the state files only. Read-only. */
export function buildPoolStatus(poolDir: string, now = Date.now()): PoolStatusView {
  const state = readPoolState(poolDir);
  const units = readUnits(poolDir);
  const idleLimit = idleLimitOf(poolDir);
  const alive = isSupervisorAlive(state?.supervisor_pid ?? null);
  const counts = { total: units.length, queued: 0, running: 0, done: 0, failed: 0 };
  for (const unit of units) {
    if (unit.state === "queued") counts.queued += 1;
    else if (unit.state === "running" || unit.state === "killing") counts.running += 1;
    else if (unit.state === "done") counts.done += 1;
    else counts.failed += 1;
  }

  const lanes: LaneStatus[] = (state?.lanes ?? []).map((lane) => {
    const mine = units.filter((unit) => unit.lane === lane.name);
    const finished = mine.filter((unit) => unit.state === "done" && unit.started && unit.finished);
    const seconds = finished.map((unit) => ((unit.finished ?? 0) - (unit.started ?? 0)) / 1000);
    const avg =
      seconds.length > 0 ? seconds.reduce((sum, value) => sum + value, 0) / seconds.length : null;
    return {
      name: lane.name,
      model: lane.model,
      cap: lane.cap,
      effective_cap: lane.effective_cap,
      running: mine.filter((unit) => unit.state === "running" || unit.state === "killing").length,
      done: mine.filter((unit) => unit.state === "done").length,
      failed: mine.filter((unit) => unit.state === "failed").length,
      hits: lane.hits,
      avg_seconds: avg === null ? null : Math.round(avg),
      backing_off_until: lane.backoff_until > now ? lane.backoff_until : null,
      backing_off_until_iso:
        lane.backoff_until > now ? new Date(lane.backoff_until).toISOString() : null,
      backing_off_seconds: Math.max(0, Math.ceil((lane.backoff_until - now) / 1000)),
      last_limit_evidence: lane.last_limit_evidence ?? null,
    };
  });

  const stale: PoolStatusView["stale_workers"] = [];
  for (const unit of units) {
    if (unit.state !== "running") continue;
    const idle = logIdleMs(poolDir, unit.key, now);
    if (idle !== null && isStale(now - idle, now, idleLimit)) {
      stale.push({ key: unit.key, lane: unit.lane, idle_seconds: Math.round(idle / 1000) });
    }
  }

  const failedUnits: PoolStatusView["failed_units"] = units
    .filter((unit) => unit.state === "failed")
    .map((unit) => ({
      unit: unit.key,
      exit_code: unit.exitCode,
      error_kind: unit.errorKind ?? null,
      error: unit.error,
      log_path: unitPaths(poolDir, unit.key).log,
    }));

  const finishTimes = units
    .filter((unit) => unit.state === "done" && unit.finished !== null)
    .map((unit) => unit.finished as number);
  const open = counts.queued + counts.running;
  const eta = etaFor(open, finishTimes, now);

  return {
    pool_id: state?.id ?? path.basename(poolDir),
    pool_dir: poolDir,
    status: state?.status ?? "unknown",
    reason: state?.reason ?? null,
    supervisor_alive: alive,
    supervisor_pid: state?.supervisor_pid ?? null,
    owner_id: state?.owner_id ?? null,
    owner_label: state?.owner_label ?? null,
    counts,
    lanes,
    stale_workers: stale,
    failed_units: failedUnits,
    paused_reason: state?.paused_reason ?? null,
    rate_per_minute: Number(eta.perMinute.toFixed(3)),
    eta_minutes: eta.etaMinutes === null ? null : Math.round(eta.etaMinutes),
  };
}

export function compactPoolStatus(status: PoolStatusView) {
  return {
    pool_id: status.pool_id,
    status: status.status,
    counts: status.counts,
    lanes: status.lanes.map(
      (lane) =>
        `${lane.name} ${lane.model} running=${lane.running}/${lane.effective_cap} done=${lane.done} failed=${lane.failed} hits=${lane.hits} backing_off_until=${lane.backing_off_until_iso ?? "-"} remaining=${lane.backing_off_seconds}s evidence=${JSON.stringify(lane.last_limit_evidence)}`,
    ),
  };
}
