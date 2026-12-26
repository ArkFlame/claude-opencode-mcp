import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eventsFileForPool, readEventsFrom } from "../../src/events/log.js";
import { KILL_GRACE_MS } from "../../src/pool/core.js";
import {
  type PoolConfig,
  poolDirFor,
  readControl,
  readPoolState,
  readUnit,
  stopFileFor,
  unitPaths,
  unitRecordId,
  writeControl,
  writeUnit,
} from "../../src/pool/state.js";
import { buildPoolStatus } from "../../src/pool/status.js";
import { PoolSupervisor, type SupervisorOps } from "../../src/pool/supervisor.js";
import { scanUnits } from "../../src/pool/units.js";
import { ModelState } from "../../src/runs/health.js";
import { type RunRecord, RunStore } from "../../src/runs/store.js";

const dirs: string[] = [];
const MARKER = "STILL OPEN";
const POOL_ID = "abcdef0123";
const START = 1_000_000;

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Spawn {
  pid: number;
  key: string;
  args: string[];
  exitFile: string;
  logFile: string;
}

/** Fake process layer: pids live in a set, the clock is manual, signals are recorded. */
class FakeOps implements SupervisorOps {
  clock = START;
  nextPid = 100;
  readonly alive = new Set<number>();
  readonly spawns: Spawn[] = [];
  readonly signals: Array<{ pgid: number; signal: string }> = [];
  /** Free space probe; undefined disables the disk preflight. */
  freeMb: ((target: string) => number | null) | undefined = undefined;

  now(): number {
    return this.clock;
  }

  spawn(request: { args: string[]; exitFile: string; logFile: string }) {
    const pid = this.nextPid;
    this.nextPid += 1;
    this.alive.add(pid);
    const key = path.basename(request.exitFile, ".exit");
    this.spawns.push({
      pid,
      key,
      args: request.args,
      exitFile: request.exitFile,
      logFile: request.logFile,
    });
    return { pid, pgid: pid };
  }

  isAlive(pid: number): boolean {
    return this.alive.has(pid);
  }

  signal(pgid: number, signal: NodeJS.Signals): void {
    this.signals.push({ pgid, signal });
    if (signal === "SIGKILL") this.alive.delete(pgid);
  }

  /** The worker ends: its exit file and log are written and its pid is gone. */
  end(key: string, exitCode: number, log = "done\nStatus: PASS\n"): void {
    const spawn = this.spawns
      .filter((entry) => entry.key === key && this.alive.has(entry.pid))
      .at(-1);
    if (!spawn) throw new Error(`no live worker for ${key}`);
    fs.writeFileSync(spawn.logFile, log);
    fs.writeFileSync(spawn.exitFile, `${exitCode}\n`);
    this.alive.delete(spawn.pid);
  }

  liveKeys(): string[] {
    return this.spawns.filter((entry) => this.alive.has(entry.pid)).map((entry) => entry.key);
  }
}

function setup(units: Record<string, string>, overrides: Partial<PoolConfig> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cop-pool-"));
  dirs.push(root);
  const unitsDir = path.join(root, "units");
  fs.mkdirSync(unitsDir);
  for (const [name, text] of Object.entries(units))
    fs.writeFileSync(path.join(unitsDir, name), text);
  const runsDir = path.join(root, "runs");
  const config: PoolConfig = {
    id: POOL_ID,
    unitsGlob: path.join(unitsDir, "*.md"),
    marker: MARKER,
    cwd: root,
    binary: "opencode",
    lanes: [{ name: "fast", model: "p/fast", cap: 2 }],
    perFileCap: 2,
    timeoutMs: 60_000,
    forbid: ["git", "cargo"],
    briefTemplate: "Work on {{UNIT_NAME}}.",
    runsDir,
    poolDir: poolDirFor(runsDir, POOL_ID),
    createdAt: START,
    ...overrides,
  };
  return { root, config, unitsDir };
}

function boot(units: Record<string, string>, overrides: Partial<PoolConfig> = {}) {
  const env = setup(units, overrides);
  const ops = new FakeOps();
  const supervisor = new PoolSupervisor(env.config, ops, 4242);
  supervisor.load(scanUnits(env.config.unitsGlob));
  return { ...env, ops, supervisor };
}

const OPEN = `# Unit\n${MARKER}\n`;

describe("pool scheduling", () => {
  it("runs at most the lane cap and skips closed units", () => {
    const { ops, supervisor } = boot({
      "a.md": OPEN,
      "b.md": OPEN,
      "c.md": OPEN,
      "closed.md": "# Unit\nDone\n",
    });
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
    expect(supervisor.unit("closed")).toBeUndefined();
  });

  it("does not start two units that name the same exclusive .rs file", () => {
    const { ops, supervisor } = boot(
      {
        "a.md": `${OPEN}touch door.rs`,
        "b.md": `${OPEN}touch door.rs`,
        "c.md": `${OPEN}touch gate.rs`,
      },
      { lanes: [{ name: "fast", model: "p/fast", cap: 5 }] },
    );
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "c"]);
    ops.end("a", 0);
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "c", "b"]);
  });

  it("caps units naming one generic file by per_file_cap", () => {
    const { ops, supervisor } = boot(
      { "a.md": `${OPEN}mod.rs`, "b.md": `${OPEN}mod.rs`, "c.md": `${OPEN}mod.rs` },
      { lanes: [{ name: "fast", model: "p/fast", cap: 5 }], perFileCap: 2 },
    );
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
  });

  it("treats a unit with exit code 0 as finished and never relaunches it", () => {
    const env = setup({ "a.md": OPEN, "b.md": OPEN });
    fs.mkdirSync(env.config.poolDir, { recursive: true });
    fs.writeFileSync(unitPaths(env.config.poolDir, "a").exit, "0\n");
    const ops = new FakeOps();
    const supervisor = new PoolSupervisor(env.config, ops, 4242);
    supervisor.load(scanUnits(env.config.unitsGlob));
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["b"]);
    expect(supervisor.unit("a")?.state).toBe("done");
  });

  it("finishes the pool once every unit is done", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 0);
    expect(supervisor.tick()).toBe(false);
    expect(supervisor.poolStatus()).toBe("done");
    expect(readPoolState(config.poolDir)?.status).toBe("done");
  });
});

describe("provider limits", () => {
  it("keeps non-limit errors out of lane penalties and exposes their evidence", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 1, "tool error: const limit = 429; timeout path");
    supervisor.tick();
    expect(readPoolState(config.poolDir)?.lanes[0]).toMatchObject({
      hits: 0,
      effective_cap: 2,
      backoff_until: 0,
    });
    const health = new ModelState(path.dirname(config.runsDir)).ledger()["p/fast"];
    expect(health).toMatchObject({ total_failures: 1, last_failure_kind: "other" });
    const record = new RunStore(config.runsDir).get(unitRecordId(config.id, "a"));
    expect(record?.error_kind).toBe("other");
    expect(record?.error_excerpt).toContain("const limit = 429");
  });

  it("skips a cooling model across lanes while a healthy model is available", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN },
      {
        lanes: [
          { name: "first", model: "p/a", cap: 1 },
          { name: "same-model", model: "p/a", cap: 1 },
          { name: "healthy", model: "p/b", cap: 1 },
        ],
      },
    );
    const models = new ModelState(path.dirname(config.runsDir));
    models.record("p/a", false, "HTTP 429", START);
    supervisor.tick();
    expect(ops.spawns[0]?.args).toContain("p/b");
    ops.end("a", 0);
    supervisor.tick();
    expect(models.ledger()["p/b"]).toMatchObject({ consecutive_failures: 0, cooldown_until: null });
  });

  it("honors persisted global and per-model caps across lanes", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN, "b.md": OPEN, "c.md": OPEN },
      {
        lanes: [
          { name: "first", model: "p/a", cap: 3 },
          { name: "second", model: "p/a", cap: 3 },
        ],
      },
    );
    const models = new ModelState(path.dirname(config.runsDir));
    models.setPrefs({ global_max_parallel: 2, max_parallel: { "p/a": 1 } });
    supervisor.tick();
    expect(ops.spawns).toHaveLength(1);
    models.setPrefs({ max_parallel: { "p/a": 3 } });
    supervisor.tick();
    expect(ops.spawns).toHaveLength(2);
    models.setPrefs({ global_max_parallel: 3 });
    const store = new RunStore(config.runsDir);
    const record = store.get(unitRecordId(config.id, "a"));
    expect(record).not.toBeNull();
    if (!record) throw new Error("missing mirrored run");
    const external = {
      ...record,
      id: "external-run",
      pool: null,
      pid: process.pid,
      pgid: process.pid,
    };
    store.save(external);
    supervisor.tick();
    expect(ops.spawns).toHaveLength(2);
    store.save({ ...external, status: "done" });
    supervisor.tick();
    expect(ops.spawns).toHaveLength(3);
  });

  it("requeues a limited unit, shrinks its lane and backs off before relaunching", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN, "b.md": OPEN },
      {
        lanes: [{ name: "fast", model: "p/fast", cap: 2 }],
      },
    );
    supervisor.tick();
    ops.end("a", 1, "Error: HTTP 429 Too Many Requests, rate limit exceeded\n");
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("queued");
    expect(supervisor.unit("a")?.limitHits).toBe(1);
    const lane = readPoolState(config.poolDir)?.lanes[0];
    expect(lane?.effective_cap).toBe(1);
    expect(lane?.backoff_until).toBe(START + 60_000);
    expect(lane?.last_limit_evidence).toContain("HTTP 429");
    const view = buildPoolStatus(config.poolDir, START);
    expect(view.lanes[0]?.backing_off_until_iso).toBe(new Date(START + 60_000).toISOString());
    expect(view.lanes[0]?.backing_off_seconds).toBe(60);
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);

    ops.clock = START + 119_000;
    supervisor.tick();
    expect(ops.spawns.length).toBe(2);

    ops.end("b", 0);
    ops.clock = START + 120_000;
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b", "a"]);
  });

  it("stops the whole pool after six consecutive limit hits", () => {
    const units = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`u${i}.md`, OPEN]));
    const { ops, supervisor, config } = boot(units, {
      lanes: [{ name: "fast", model: "p/fast", cap: 8 }],
    });
    supervisor.tick();
    for (const key of ops.liveKeys()) ops.end(key, 1, "rate limit exceeded\n");
    supervisor.tick();
    expect(supervisor.poolStatus()).toBe("limit-stopped");
    expect(readPoolState(config.poolDir)?.consecutive_hits).toBeGreaterThanOrEqual(6);
    expect(supervisor.tick()).toBe(false);
  });

  it("does not treat a limit word in a finished run as a limit", () => {
    const { ops, supervisor } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 0, "discussed the timeout path\nStatus: PASS\n");
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("done");
  });
});

describe("hard timeout and aborts", () => {
  it("kills a timed-out worker group, requeues once, then fails the unit", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    const first = ops.spawns[0];
    expect(first).toBeDefined();
    ops.clock += config.timeoutMs + 1;
    supervisor.tick();
    expect(ops.signals).toContainEqual({ pgid: first?.pid, signal: "SIGTERM" });
    expect(supervisor.unit("a")?.state).toBe("killing");

    ops.alive.delete(first?.pid ?? -1);
    supervisor.tick();
    expect(supervisor.unit("a")?.attempts).toBe(2);
    expect(ops.spawns.length).toBe(2);

    ops.clock += config.timeoutMs + 1;
    supervisor.tick();
    const second = ops.spawns[1];
    ops.alive.delete(second?.pid ?? -1);
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("failed");
    expect(supervisor.unit("a")?.error).toBe("hard timeout");
    expect(ops.spawns.length).toBe(2);
  });

  it("escalates to SIGKILL when a killed worker survives the grace period", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    const pid = ops.spawns[0]?.pid ?? 0;
    ops.clock += config.timeoutMs + 1;
    supervisor.tick();
    ops.clock += KILL_GRACE_MS + 1;
    supervisor.tick();
    expect(ops.signals).toContainEqual({ pgid: pid, signal: "SIGKILL" });
  });

  it("aborts a single unit through its abort marker without relaunching it", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN, "b.md": OPEN },
      { lanes: [{ name: "fast", model: "p/fast", cap: 1 }] },
    );
    supervisor.tick();
    fs.writeFileSync(unitPaths(config.poolDir, "a").abort, "abort\n");
    supervisor.tick();
    ops.alive.clear();
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("failed");
    expect(supervisor.unit("a")?.error).toBe("aborted");
    expect(fs.existsSync(unitPaths(config.poolDir, "a").abort)).toBe(false);
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
  });

  it("stops every worker and marks the units aborted when the stop file appears", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN, "b.md": OPEN });
    supervisor.tick();
    fs.writeFileSync(stopFileFor(config.poolDir), "stop\n");
    expect(supervisor.tick()).toBe(false);
    expect(supervisor.poolStatus()).toBe("stopped");
    expect(ops.signals.map((entry) => entry.signal)).toEqual(["SIGTERM", "SIGTERM"]);
    expect(supervisor.unit("a")?.error).toBe("aborted");
    expect(readUnit(config.poolDir, "b")?.state).toBe("failed");
  });
});

describe("restart adoption", () => {
  it("adopts a live worker from an earlier supervisor instead of spawning a second one", () => {
    const env = setup({ "a.md": OPEN });
    fs.mkdirSync(env.config.poolDir, { recursive: true });
    writeUnit(env.config.poolDir, {
      key: "a",
      file: path.join(env.unitsDir, "a.md"),
      names: [],
      lane: "fast",
      state: "running",
      attempts: 1,
      timeouts: 0,
      limitHits: 0,
      pid: 555,
      pgid: 555,
      started: START - 10_000,
      finished: null,
      killedAt: null,
      exitCode: null,
      error: null,
    });
    const ops = new FakeOps();
    ops.alive.add(555);
    const supervisor = new PoolSupervisor(env.config, ops, 4242);
    supervisor.load(scanUnits(env.config.unitsGlob));
    supervisor.tick();
    expect(ops.spawns).toEqual([]);
    expect(supervisor.unit("a")?.state).toBe("running");

    ops.alive.delete(555);
    fs.writeFileSync(unitPaths(env.config.poolDir, "a").exit, "0\n");
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("done");
  });

  it("requeues a unit whose worker vanished without an exit code", () => {
    const env = setup({ "a.md": OPEN });
    fs.mkdirSync(env.config.poolDir, { recursive: true });
    writeUnit(env.config.poolDir, {
      key: "a",
      file: path.join(env.unitsDir, "a.md"),
      names: [],
      lane: "fast",
      state: "running",
      attempts: 1,
      timeouts: 0,
      limitHits: 0,
      pid: 777,
      pgid: 777,
      started: START,
      finished: null,
      killedAt: null,
      exitCode: null,
      error: null,
    });
    const ops = new FakeOps();
    const supervisor = new PoolSupervisor(env.config, ops, 4242);
    supervisor.load(scanUnits(env.config.unitsGlob));
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a"]);
    expect(supervisor.unit("a")?.attempts).toBe(2);
  });
});

describe("run store mirror", () => {
  it("publishes each unit as a pool run so list_runs and abort_all see it", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    const record = new RunStore(config.runsDir).get(unitRecordId(POOL_ID, "a")) as RunRecord | null;
    expect(record?.status).toBe("running");
    expect(record?.pool).toBe(POOL_ID);
    expect(record?.pid).toBe(ops.spawns[0]?.pid);
    ops.end("a", 0);
    supervisor.tick();
    expect(new RunStore(config.runsDir).get(unitRecordId(POOL_ID, "a"))?.status).toBe("done");
  });
});

const SQLITE_LOG =
  'step_start\n{"type":"error","error":{"data":{"message":"Failed to execute statement"}}}\n';
// Sqlite-class but not transient, so it still counts toward the consecutive stop.
const SQLITE_FULL_LOG =
  'step_start\n{"type":"error","error":{"data":{"message":"write failed: ENOSPC"}}}\n';

describe("sqlite failures", () => {
  it("requeues a unit with backoff, shrinks its lane by one, and relaunches it", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN }, { perFileCap: 2 });
    supervisor.tick();
    ops.end("a", 1, SQLITE_LOG);
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("queued");
    expect(supervisor.unit("a")?.errorKind).toBe("sqlite_other");
    expect(readPoolState(config.poolDir)?.lanes[0]?.effective_cap).toBe(1);
    supervisor.tick();
    expect(ops.spawns.filter((spawn) => spawn.key === "a")).toHaveLength(1);
    ops.clock += 31_000;
    supervisor.tick();
    expect(ops.spawns.filter((spawn) => spawn.key === "a")).toHaveLength(2);
  });

  it("fails a unit once its retries are exhausted and keeps the raw error", () => {
    const { ops, supervisor } = boot({ "a.md": OPEN }, { maxRetries: 0 });
    supervisor.tick();
    ops.end("a", 1, SQLITE_LOG);
    supervisor.tick();
    const unit = supervisor.unit("a");
    expect(unit?.state).toBe("failed");
    expect(unit?.errorKind).toBe("sqlite_other");
    expect(unit?.errorRaw).toContain("Failed to execute statement");
  });

  it("stops the pool after six consecutive sqlite failures", () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const units = Object.fromEntries(names.map((name) => [`${name}.md`, OPEN]));
    const { ops, supervisor } = boot(units, { maxRetries: 10 });
    for (const name of names) {
      supervisor.tick();
      ops.end(name, 1, SQLITE_FULL_LOG);
    }
    supervisor.tick();
    expect(supervisor.poolStatus()).toBe("limit-stopped");
  });

  it("gives back a shrunk slot after five successes", () => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const units = Object.fromEntries(names.map((name) => [`${name}.md`, OPEN]));
    const { ops, supervisor, config } = boot(units, { maxRetries: 10 });
    supervisor.tick();
    ops.end("a", 1, SQLITE_LOG);
    supervisor.tick();
    expect(readPoolState(config.poolDir)?.lanes[0]?.effective_cap).toBe(1);
    for (const name of ["b", "c", "d", "e", "f"]) {
      ops.clock += 1_000;
      supervisor.tick();
      ops.end(name, 0);
      supervisor.tick();
    }
    expect(readPoolState(config.poolDir)?.lanes[0]?.effective_cap).toBe(2);
  });

  it("pauses new launches while the disk is low and reports the reason", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    ops.freeMb = () => 10;
    supervisor.tick();
    expect(ops.spawns).toHaveLength(0);
    expect(readPoolState(config.poolDir)?.paused_reason).toBe("disk_low");
    ops.freeMb = () => 5_000;
    supervisor.tick();
    expect(ops.spawns).toHaveLength(1);
    expect(readPoolState(config.poolDir)?.paused_reason).toBeNull();
  });

  it("lists failed units with exit code, error kind and log path", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 3, "plain failure\n");
    supervisor.tick();
    const view = buildPoolStatus(config.poolDir);
    expect(view.failed_units).toEqual([
      expect.objectContaining({ unit: "a", exit_code: 3, error_kind: "other" }),
    ]);
    expect(view.failed_units[0]?.log_path).toBe(unitPaths(config.poolDir, "a").log);
  });
});

describe("unit rescan and controls", () => {
  it("adopts unit files that appear after start, at most once per 5 s scan", () => {
    const { ops, supervisor, unitsDir } = boot({ "a.md": OPEN });
    supervisor.tick();
    fs.writeFileSync(path.join(unitsDir, "late.md"), OPEN);
    ops.clock += 1_000;
    supervisor.tick();
    expect(supervisor.unit("late")).toBeUndefined();
    ops.clock += 4_000;
    supervisor.tick();
    expect(supervisor.unit("late")?.state).toBe("running");
    expect(ops.spawns.map((entry) => entry.key)).toContain("late");
  });

  it("adds explicit add_units paths outside the glob from the control file", () => {
    const { ops, supervisor, config, root } = boot({ "a.md": OPEN });
    supervisor.tick();
    const outside = path.join(root, "elsewhere.md");
    fs.writeFileSync(outside, OPEN);
    writeControl(config.poolDir, { add_units: [outside], retry_failed: false });
    ops.clock += 5_000;
    supervisor.tick();
    expect(supervisor.unit("elsewhere")).toBeDefined();
    expect(ops.spawns.map((entry) => entry.key)).toContain("elsewhere");
  });

  it("never runs a unit that already has exit 0", () => {
    const { ops, supervisor, unitsDir, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    fs.writeFileSync(path.join(unitsDir, "finished.md"), OPEN);
    fs.writeFileSync(unitPaths(config.poolDir, "finished").exit, "0\n");
    ops.clock += 5_000;
    supervisor.tick();
    expect(supervisor.unit("finished")?.state).toBe("done");
    expect(ops.spawns.map((entry) => entry.key)).not.toContain("finished");
  });

  it("requeues failed units on a retry_failed request and clears the request", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 3);
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("failed");
    writeControl(config.poolDir, { add_units: [], retry_failed: true });
    supervisor.tick();
    expect(ops.spawns.filter((entry) => entry.key === "a")).toHaveLength(2);
    expect(readControl(config.poolDir).retry_failed).toBe(false);
  });
});

describe("pool events and controls", () => {
  function silence(ops: FakeOps, config: PoolConfig, key: string): void {
    const log = unitPaths(config.poolDir, key).log;
    fs.writeFileSync(log, "");
    const old = (ops.clock - 400_000) / 1000;
    fs.utimesSync(log, old, old);
    ops.clock += 1_000;
  }

  function eventTypes(config: PoolConfig): string[] {
    return readEventsFrom(eventsFileForPool(config.poolDir), 0).events.map((e) => e.type);
  }

  it("emits start, finish and pool_done to the pool event log", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    ops.end("a", 0);
    supervisor.tick();
    expect(eventTypes(config)).toEqual(
      expect.arrayContaining(["unit_started", "unit_done", "pool_done"]),
    );
  });

  it("reports a silent worker as stale and keeps it running by default", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    silence(ops, config, "a");
    supervisor.tick();
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("running");
    expect(eventTypes(config).filter((type) => type === "stale")).toHaveLength(1);
  });

  it("aborts a silent worker with stale_action abort_requeue", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN }, { staleAction: "abort_requeue" });
    supervisor.tick();
    silence(ops, config, "a");
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("killing");
    expect(supervisor.unit("a")?.error).toBe("idle");
  });

  it("requeues every silent worker when requeue_stale is requested", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN });
    supervisor.tick();
    silence(ops, config, "a");
    writeControl(config.poolDir, { add_units: [], retry_failed: false, requeue_stale: true });
    supervisor.tick();
    expect(supervisor.unit("a")?.state).toBe("killing");
    expect(readControl(config.poolDir).requeue_stale).toBe(false);
  });

  it("applies a lane cap written by set_pool_cap on the next tick", () => {
    const { ops, supervisor, config } = boot({ "a.md": OPEN, "b.md": OPEN, "c.md": OPEN });
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
    const lane = config.lanes[0]?.name ?? "";
    writeControl(config.poolDir, { add_units: [], retry_failed: false, lane_caps: { [lane]: 1 } });
    ops.end("a", 0);
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
    const change = readEventsFrom(eventsFileForPool(config.poolDir), 0).events.find(
      (e) => e.type === "lane_cap_changed",
    );
    expect(change).toMatchObject({ lane, to: 1, reason: "operator" });
  });

  it("ramps lane caps up from start by step each interval", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN, "b.md": OPEN, "c.md": OPEN },
      { ramp: { start: 1, step: 1, max: 2, everySeconds: 30, backoffOnFailures: 2 } },
    );
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a"]);
    ops.clock += 30_000;
    supervisor.tick();
    expect(ops.spawns.map((entry) => entry.key)).toEqual(["a", "b"]);
    const changes = readEventsFrom(eventsFileForPool(config.poolDir), 0).events.filter(
      (e) => e.type === "lane_cap_changed",
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ from: 1, to: 2, reason: "ramp" });
  });

  it("does not cut the ramp back for failures without limit evidence", () => {
    const { ops, supervisor, config } = boot(
      { "a.md": OPEN, "b.md": OPEN, "c.md": OPEN },
      { ramp: { start: 1, step: 1, max: 2, everySeconds: 30, backoffOnFailures: 1 } },
    );
    supervisor.tick();
    ops.clock += 30_000;
    supervisor.tick();
    ops.end("a", 3);
    ops.clock += 1_000;
    supervisor.tick();
    ops.clock += 29_000;
    supervisor.tick();
    const changes = readEventsFrom(eventsFileForPool(config.poolDir), 0).events.filter(
      (e) => e.type === "lane_cap_changed",
    );
    expect(changes.some((event) => event.reason === "failure spike")).toBe(false);
    expect(readPoolState(config.poolDir)?.lanes[0]?.effective_cap).toBe(2);
  });
});
