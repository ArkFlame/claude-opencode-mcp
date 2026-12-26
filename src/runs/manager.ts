import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { appendEvent, eventsFileForRun } from "../events/log.js";
import type { Logger } from "../util/logger.js";
import { type AttemptResult, KILL_GRACE_MS, runAttempt } from "./attempt.js";
import { runErrorKind } from "./errors.js";
import {
  classifyFailure,
  limitEvidence,
  type ModelPrefs,
  ModelState,
  modelUsable,
} from "./health.js";
import { foreignCwdHolder } from "./lock.js";
import { createRunOwner, type OwnerScope, ownershipOf, type RunOwner } from "./owner.js";
import {
  isTransientError,
  RampGate,
  rampConfigFromEnv,
  sleepUnlessAborted,
  TRANSIENT_MAX_RETRIES,
  transientBackoffMs,
} from "./ramp.js";
import type { RunSettings } from "./settings.js";
import { materializeSharedAgents, sharedBackendEnabled } from "./shared-agents.js";
import {
  isProcessAlive,
  isTerminal,
  killProcessGroup,
  looksLikeOpencode,
  type RunRecord,
  type RunStatus,
  type RunStore,
} from "./store.js";
import { readLogTail } from "./view.js";

/** A run may outlive its own deadline by this much before the reaper treats it as stuck. */
const REAP_MARGIN_MS = 60_000;
/** Reaper and slot reconciliation period. Short so dead runs free their slot promptly. */
const REAP_INTERVAL_MS = 10_000;
/** Queue wait allowed when the caller gave no timeout_seconds: one hour. */
export const DEFAULT_QUEUE_TTL_MS = 3_600_000;
const PERSIST_THROTTLE_MS = 5_000;
const WAIT_TICK_MS = 2_000;
const WAIT_TICK_MAX_MS = 4_000;

/** Fallback tick for waits: reset after a local finish, otherwise doubled up to the cap. */
function nextWaitTick(tick: number, woke: boolean): number {
  return woke ? WAIT_TICK_MS : Math.min(tick * 2, WAIT_TICK_MAX_MS);
}

/** True when an attempt ended on a provider limit (rate limit or out of usage). */
function limitHit(result: AttemptResult): boolean {
  return result.end === "limit" || limitEvidence(result.errorMessage ?? "") !== null;
}

export interface SubmitInput {
  name: string;
  prompt: string;
  cwd: string;
  branch: string | null;
  agent: string | null;
  agentConfig: string | null;
  model: string;
  modelNote: string | null;
  allowSharedCwd: boolean;
  timeoutMs: number;
  idleMs: number;
  /** Longest a run may wait queued before it is reaped. Defaults to DEFAULT_QUEUE_TTL_MS. */
  queueTtlMs?: number;
  /** Ordered models to move to when the run hits a usage or rate limit (1.9.0+). */
  fallbackModels?: string[];
}

interface Job {
  record: RunRecord;
  input: SubmitInput;
  abort: AbortController;
  lastPersist: number;
}

export interface RunManagerOptions {
  store: RunStore;
  settings: Pick<RunSettings, "binary" | "maxParallel" | "retry" | "timeoutMs"> &
    Partial<Pick<RunSettings, "maxParallelSource">>;
  logger: Logger;
  ownerPid?: number;
  /** Owning session; derived from the process environment when omitted. */
  owner?: RunOwner;
}

export function newRunId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

/** Argument vector for `opencode run`. No shell: every value is one argv entry. */
export function buildRunArgs(input: {
  model: string;
  agent: string | null;
  title: string;
  promptFile: string;
  /** false attaches to the shared background service instead of a private server. */
  standalone?: boolean;
}): string[] {
  const args = ["run", ...(input.standalone === false ? [] : ["--standalone"])];
  args.push("--format", "json", "--auto", "-m", input.model);
  if (input.agent) args.push("--agent", input.agent);
  args.push(
    "--title",
    input.title.slice(0, 120),
    "--file",
    input.promptFile,
    "--",
    "Carry out the attached task brief exactly as written.",
  );
  return args;
}

/** A run occupies a slot only while its process is alive. Pool workers are checked by pid. */
export function isLiveRun(record: RunRecord): boolean {
  if (record.status !== "running") return false;
  if (!record.pool) return true;
  const pgid = record.pgid ?? record.pid;
  return pgid !== null && isProcessAlive(pgid);
}

/** Slot view shared by delegate_task, list_runs and summary_line so they never disagree. */
export function slotsView(
  records: RunRecord[],
  queued: number,
  settings: { maxParallel: number; maxParallelSource: string },
): { running: number; queued: number; max: number; max_parallel: number; source: string } {
  return {
    running: records.filter(isLiveRun).length,
    queued,
    max: settings.maxParallel,
    max_parallel: settings.maxParallel,
    source: settings.maxParallelSource,
  };
}

export function summaryLine(records: RunRecord[], maxParallel: number): string {
  const counts: Record<string, number> = {};
  for (const record of records) counts[record.status] = (counts[record.status] ?? 0) + 1;
  const order: RunStatus[] = ["running", "queued", "done", "failed", "timeout", "stale", "aborted"];
  const parts = order
    .filter((status) => counts[status])
    .map((status) => `${counts[status]} ${status}`);
  return `${parts.join(", ") || "no runs"} (max parallel ${maxParallel})`;
}

/** Hard limit of one run, from its process start: its own timeout, else the settings default. */
export function hardLimitOf(record: RunRecord, defaultMs: number): number {
  return (record.timeout_ms ?? defaultMs) + REAP_MARGIN_MS;
}

/** How long a queued run may wait: its own TTL, else its timeout, else the settings default. */
export function queueTtlOf(record: RunRecord, defaultMs: number): number {
  return record.queue_ttl_ms ?? record.timeout_ms ?? Math.max(defaultMs, DEFAULT_QUEUE_TTL_MS);
}

export class RunManager {
  readonly models: ModelState;
  private readonly active = new Map<string, Job>();
  private queue: Job[] = [];
  private readonly events = new EventEmitter();
  private readonly ownerPid: number;
  readonly owner: RunOwner;
  private reaper: NodeJS.Timeout | null = null;
  private stopping = false;
  private readonly ramp: RampGate;
  private wakeTimer: NodeJS.Timeout | null = null;
  private wakeTarget = Number.POSITIVE_INFINITY;

  constructor(private readonly options: RunManagerOptions) {
    this.models = new ModelState(path.dirname(options.store.dir));
    this.owner = options.owner ?? createRunOwner({ env: process.env });
    this.ownerPid = options.ownerPid ?? this.owner.pid;
    this.ramp = new RampGate(rampConfigFromEnv(process.env));
    this.events.setMaxListeners(200);
  }

  get store(): RunStore {
    return this.options.store;
  }

  get maxParallel(): number {
    return this.models.prefs().global_max_parallel ?? this.options.settings.maxParallel;
  }

  setMaxParallel(value: number): void {
    if (!Number.isInteger(value) || value < 1 || value > 64)
      throw new Error("max_parallel must be 1..64");
    this.setModelPrefs({ global_max_parallel: value });
  }

  setModelPrefs(update: Partial<ModelPrefs>): ModelPrefs {
    const prefs = this.models.setPrefs(update);
    this.pump();
    return prefs;
  }

  get settings(): RunManagerOptions["settings"] {
    return this.options.settings;
  }

  get slotSettings(): { maxParallel: number; maxParallelSource: string } {
    return {
      maxParallel: this.maxParallel,
      maxParallelSource:
        this.models.prefs().global_max_parallel === null
          ? (this.options.settings.maxParallelSource ?? "settings")
          : "prefs",
    };
  }

  /** Reap leftovers from earlier processes and start the periodic reaper. */
  start(): void {
    this.reapStale();
    if (!this.reaper) {
      this.reaper = setInterval(() => this.reapStale(), REAP_INTERVAL_MS);
      this.reaper.unref();
    }
  }

  submit(input: SubmitInput): RunRecord {
    if (this.stopping) {
      throw new Error("the run manager is shutting down");
    }
    const id = newRunId();
    const dir = this.store.dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const promptFile = path.join(dir, `${id}.prompt.md`);
    fs.writeFileSync(promptFile, input.prompt, { mode: 0o600 });
    const record: RunRecord = {
      id,
      name: input.name,
      status: "queued",
      cwd: input.cwd,
      branch: input.branch,
      agent: input.agent,
      model: input.model,
      model_note: input.modelNote,
      allow_shared_cwd: input.allowSharedCwd,
      attempts: 0,
      owner_pid: this.ownerPid,
      owner_id: this.owner.id,
      owner_label: this.owner.label,
      pid: null,
      pgid: null,
      created: Date.now(),
      started: null,
      finished: null,
      last_activity: Date.now(),
      exit_code: null,
      signal: null,
      final_text: null,
      final_truncated: false,
      last_line: null,
      error: null,
      prompt_file: promptFile,
      log_file: path.join(dir, `${id}.log`),
      timeout_ms: input.timeoutMs,
      idle_ms: input.idleMs,
      queue_ttl_ms: input.queueTtlMs ?? DEFAULT_QUEUE_TTL_MS,
      fallback_models: input.fallbackModels ?? [],
      attempted_models: [],
      usage_limit: null,
    };
    this.store.save(record);
    this.queue.push({ record, input, abort: new AbortController(), lastPersist: 0 });
    this.pump();
    return this.store.get(id) ?? record;
  }

  /** 1-based queue position, or 0 when the run is not queued. */
  queuePosition(id: string): number {
    const index = this.queue.findIndex((job) => job.record.id === id);
    return index < 0 ? 0 : index + 1;
  }

  activeCount(): number {
    return this.active.size;
  }

  queuedCount(): number {
    return this.queue.length;
  }

  private canStart(job: Job, foreign: RunRecord[]): boolean {
    const prefs = this.models.prefs();
    const cap = prefs.max_parallel[job.input.model];
    if (prefs.blocked_models.includes(job.input.model)) return false;
    const busy =
      foreign.filter(
        (record) =>
          !this.active.has(record.id) && record.model === job.input.model && isLiveRun(record),
      ).length +
      [...this.active.values()].filter((active) => active.input.model === job.input.model).length;
    if (cap !== undefined && busy >= cap) return false;
    if (job.input.allowSharedCwd) return true;
    for (const active of this.active.values()) {
      if (active.input.cwd === job.input.cwd) return false;
    }
    return foreignCwdHolder(foreign, job.input.cwd, this.owner) === null;
  }

  /** Live runs of other sessions that could hold a cwd. Read once per pump, only when queued. */
  private foreignRuns(): RunRecord[] {
    return this.queue.length > 0 ? this.store.list() : [];
  }

  /** A run of another live session that holds this cwd, so a new run there must wait. */
  collisionFor(cwd: string): RunRecord | null {
    return foreignCwdHolder(this.store.list(), cwd, this.owner);
  }

  private pump(): void {
    this.rerouteBlocked();
    const foreign = this.foreignRuns();
    const max = this.maxParallel;
    let running = foreign.filter(isLiveRun).length;
    while (running < max) {
      const runnable = this.queue.filter((job) => this.canStart(job, foreign));
      const next = runnable.find((job) => !this.models.cooling(job.input.model)) ?? runnable[0];
      const index = next ? this.queue.indexOf(next) : -1;
      if (index < 0) return;
      const now = Date.now();
      const wait = this.ramp.admitAt(now, running, max);
      if (wait !== null) {
        if (Number.isFinite(wait)) this.wakeAt(wait);
        return;
      }
      const [job] = this.queue.splice(index, 1);
      if (!job) return;
      this.ramp.launched(now);
      this.active.set(job.record.id, job);
      running += 1;
      void this.execute(job);
    }
  }
  /** Re-run the pump at `at` (ramp step, launch gap or transient pause end), earliest wins. */
  private wakeAt(at: number): void {
    if (this.wakeTimer && this.wakeTarget <= at) return;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTarget = at;
    this.wakeTimer = setTimeout(
      () => {
        this.wakeTimer = null;
        this.wakeTarget = Number.POSITIVE_INFINITY;
        this.pump();
      },
      Math.max(0, at - Date.now()),
    );
    this.wakeTimer.unref();
  }

  private persist(record: RunRecord): void {
    try {
      this.store.save(record);
    } catch (error) {
      this.options.logger.warn("failed to persist run record", {
        run_id: record.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async execute(job: Job): Promise<void> {
    const { record, input } = job;
    const maxAttempts = this.options.settings.retry ? 2 : 1;
    let result: AttemptResult | null = null;
    try {
      // One pass per model. A provider limit moves the run to the next fallback model in the
      // same working directory; the last pass's result is final.
      for (;;) {
        let transientRetries = 0;
        for (let attempt = 1; ; attempt += 1) {
          record.attempts = attempt;
          record.status = "running";
          record.started = Date.now();
          record.last_activity = record.started;
          appendEvent(eventsFileForRun(this.store.dir, record.id), "run_started", {
            run_id: record.id,
            attempt,
          });
          record.pid = null;
          record.pgid = null;
          record.error = null;
          this.persist(record);
          const env: NodeJS.ProcessEnv = { ...process.env };
          // One shared backend when the agent profiles can be served from the global config;
          // otherwise a private server that gets them through OPENCODE_CONFIG_CONTENT.
          const shared =
            sharedBackendEnabled() &&
            (!input.agentConfig || materializeSharedAgents(input.agentConfig));
          if (input.agentConfig && !shared) env.OPENCODE_CONFIG_CONTENT = input.agentConfig;
          result = await runAttempt(
            {
              command: this.options.settings.binary,
              args: buildRunArgs({
                model: input.model,
                agent: input.agent,
                title: `${input.name} (${record.id})`,
                promptFile: record.prompt_file,
                standalone: !shared,
              }),
              cwd: input.cwd,
              env,
              logFile: record.log_file,
            },
            { timeoutMs: input.timeoutMs, idleMs: input.idleMs },
            {
              onSpawn: (pid) => {
                record.pid = pid;
                record.pgid = pid;
                this.persist(record);
              },
              onActivity: (line, at) => {
                record.last_activity = at;
                if (line) record.last_line = line;
                if (at - job.lastPersist >= PERSIST_THROTTLE_MS) {
                  job.lastPersist = at;
                  this.persist(record);
                }
              },
            },
            job.abort.signal,
          );
          if (job.abort.signal.aborted) break;
          if (result.end !== "limit" && isTransientError(result.errorMessage)) {
            this.ramp.noteTransient(Date.now());
            if (transientRetries < TRANSIENT_MAX_RETRIES) {
              transientRetries += 1;
              const delay = transientBackoffMs(transientRetries);
              this.options.logger.warn("transient opencode error; retrying", {
                run_id: record.id,
                attempt,
                retry: transientRetries,
                delay_ms: delay,
              });
              await sleepUnlessAborted(delay, job.abort.signal);
              if (job.abort.signal.aborted) break;
              continue;
            }
          }
          if (result.end !== "exit" || result.text || attempt - transientRetries >= maxAttempts) {
            break;
          }
          this.options.logger.warn("run ended without a final reply", {
            run_id: record.id,
            attempt,
            exit_code: result.exitCode,
          });
        }
        if (job.abort.signal.aborted || !limitHit(result)) break;
        const next = this.nextFallback(job);
        if (!next) break;
        this.switchModel(job, next, result);
        result = null;
      }
    } catch (error) {
      result = {
        end: "spawn-error",
        exitCode: null,
        signal: null,
        text: "",
        errorMessage: error instanceof Error ? error.message : String(error),
        lastLine: null,
        pid: null,
        pgid: null,
      };
    }
    this.finalize(job, result);
  }

  private finalize(job: Job, result: AttemptResult | null): void {
    const { record, input } = job;
    const end = result?.end ?? "spawn-error";
    let status: RunStatus;
    if (job.abort.signal.aborted) status = "aborted";
    else if (end === "timeout" || end === "idle") status = "timeout";
    else if (end === "exit" && result?.text && result.exitCode === 0) status = "done";
    else status = "failed";

    record.status = status;
    record.finished = Date.now();
    record.pid = null;
    record.pgid = null;
    record.exit_code = result?.exitCode ?? null;
    record.signal = result?.signal ?? null;
    record.final_text = result?.text ? result.text : null;
    record.final_truncated = (result?.text.length ?? 0) > 256 * 1024;
    if (result?.lastLine) record.last_line = result.lastLine;
    record.error_raw = result?.errorMessage ?? null;
    record.error_kind = runErrorKind({
      end: job.abort.signal.aborted ? "aborted" : end,
      exitCode: record.exit_code,
      rawError: record.error_raw,
      done: status === "done",
    });
    if (status === "aborted") record.error = "aborted";
    else if (end === "timeout")
      record.error = `hard timeout after ${Math.round(input.timeoutMs / 1000)}s`;
    else if (end === "idle") record.error = `no output for ${Math.round(input.idleMs / 1000)}s`;
    else if (status === "failed")
      record.error = result?.errorMessage ?? "run ended without a final reply";
    const evidence = [record.error_raw, readLogTail(record.log_file), record.error]
      .filter(Boolean)
      .join("\n");
    const failure = classifyFailure(evidence, status === "timeout");
    if (status !== "done" && status !== "aborted") {
      record.error_excerpt = failure.excerpt;
      if (failure.kind === "quota") record.error_kind = "out_of_usage";
      else if (["rate_limit", "auth", "model_disabled_403", "other"].includes(failure.kind))
        record.error_kind = failure.kind;
    }
    this.noteHealth(record, evidence);
    if (record.error_kind === "out_of_usage") this.describeUsageLimit(job);
    const attempted = record.attempted_models ?? [];
    if (attempted.at(-1) !== record.model) record.attempted_models = [...attempted, record.model];
    appendEvent(eventsFileForRun(this.store.dir, record.id), "run_done", {
      run_id: record.id,
      status: record.status,
      error: record.error,
    });
    this.persist(record);
    if (!isTransientError(record.error_raw)) this.ramp.noteOk();
    this.active.delete(record.id);
    this.options.logger.info("run finished", {
      run_id: record.id,
      status,
      attempts: record.attempts,
    });
    this.events.emit("finished", record.id);
    this.pump();
  }

  /** Abort one run. Queued runs are dropped; active runs get SIGTERM then SIGKILL. */
  abort(id: string): RunRecord | null {
    const queuedIndex = this.queue.findIndex((job) => job.record.id === id);
    if (queuedIndex >= 0) {
      const [job] = this.queue.splice(queuedIndex, 1);
      if (job) {
        job.record.status = "aborted";
        job.record.error = "aborted before start";
        job.record.finished = Date.now();
        this.persist(job.record);
        this.events.emit("finished", id);
      }
      return this.store.get(id);
    }
    const job = this.active.get(id);
    if (job) {
      job.abort.abort();
      return this.store.get(id);
    }
    const stored = this.store.get(id);
    if (stored && !isTerminal(stored.status)) {
      this.reapRecord(stored, "aborted by request", "aborted");
      this.events.emit("finished", id);
      return this.store.get(id);
    }
    return stored;
  }

  /**
   * Abort this session's runs. Another live session's records are skipped unless scope is all
   * and force is set. Unowned legacy records are orphans and are always cleared.
   */
  abortAll(options: { scope?: OwnerScope; force?: boolean } = {}): {
    queued: number;
    running: number;
    reaped: number;
  } {
    const includeForeign = options.scope === "all" && options.force === true;
    const queued = this.queue.length;
    for (const job of [...this.queue]) this.abort(job.record.id);
    const running = this.active.size;
    for (const id of [...this.active.keys()]) this.abort(id);
    let reaped = 0;
    for (const record of this.store.list()) {
      if (isTerminal(record.status) || this.active.has(record.id)) continue;
      if (!includeForeign && ownershipOf(record, this.owner).foreign) continue;
      this.abort(record.id);
      reaped += 1;
    }
    return { queued, running, reaped };
  }

  /**
   * Mark orphaned, overdue or queue-expired runs stale and kill their process groups. Returns the
   * count. The hard timeout counts from process start and uses the run's own limit. A queued run
   * never hits it: it has its own queue TTL, and a live queue owned by another process is left alone.
   */
  reapStale(now = Date.now()): number {
    let count = 0;
    for (const record of this.store.list()) {
      if (isTerminal(record.status) || this.active.has(record.id)) continue;
      const queued = this.queue.find((job) => job.record.id === record.id);
      if (queued) {
        if (now - record.created > queueTtlOf(record, this.options.settings.timeoutMs)) {
          this.queue = this.queue.filter((job) => job !== queued);
          this.reapRecord(record, "queue ttl exceeded before start; run reaped", "stale");
          count += 1;
        }
        continue;
      }
      if (record.pool) {
        // Pool workers belong to their supervisor. Reap only when neither it nor the worker lives.
        const pgid = record.pgid ?? record.pid;
        const orphaned = !isProcessAlive(record.owner_pid) && (!pgid || !isProcessAlive(pgid));
        if (orphaned) {
          this.reapRecord(record, "pool supervisor exited; worker gone", "stale");
          count += 1;
        }
        continue;
      }
      const view = ownershipOf(record, this.owner);
      // Only a dead owner makes a run stale. A live other session's run is never touched.
      const ownerGone = !isProcessAlive(record.owner_pid) && !this.adopt(record);
      if (view.foreign && !ownerGone) continue;
      // A queued record whose owner is this process but that is not in this queue lost its queue.
      // A live sibling process of the same session keeps its own queue, so its records stay.
      const lostQueue =
        record.status === "queued" && record.owner_pid === this.ownerPid && view.mine;
      const overdue =
        view.mine &&
        record.status === "running" &&
        record.started !== null &&
        now - record.started > hardLimitOf(record, this.options.settings.timeoutMs);
      if (!ownerGone && !lostQueue && !overdue) continue;
      const reason = ownerGone
        ? "owner process exited; run reaped"
        : lostQueue
          ? "queued run lost its queue; run reaped"
          : "exceeded hard timeout; run reaped";
      this.reapRecord(record, reason, "stale");
      count += 1;
    }
    count += this.markDeadSlots();
    if (count > 0) this.options.logger.info("reaped stale runs", { count });
    this.pump();
    return count;
  }

  /**
   * Live-process reconciliation: a running record whose process is gone (or never existed) frees
   * its slot and is marked stale. Records this process is still driving and pool workers, which
   * their supervisor owns, are left alone. Returns the fresh record list.
   */
  reconcile(): RunRecord[] {
    this.markDeadSlots();
    return this.store.list();
  }

  /** Mark running records without a live process stale. Returns how many changed. */
  private markDeadSlots(): number {
    let count = 0;
    for (const record of this.store.list()) {
      if (record.status !== "running" || this.active.has(record.id) || record.pool) continue;
      const pgid = record.pgid ?? record.pid;
      if (pgid === null) {
        // Spawn not recorded yet: a live owner may still be starting it.
        if (isProcessAlive(record.owner_pid)) continue;
      } else if (isProcessAlive(pgid) && looksLikeOpencode(pgid)) {
        continue;
      }
      this.reapRecord(record, "process exited without a result; slot freed", "stale");
      count += 1;
    }
    if (count > 0) this.options.logger.info("reconciled dead run slots", { count });
    return count;
  }

  /**
   * A restarted MCP server under the same Claude session re-adopts its own live runs: the
   * record's owner_pid moves to this process so the runs stay visible and abortable.
   */
  private adopt(record: RunRecord): boolean {
    if (record.owner_id !== this.owner.id) return false;
    const pgid = record.pgid ?? record.pid;
    if (!pgid || !isProcessAlive(pgid) || !looksLikeOpencode(pgid)) return false;
    record.owner_pid = this.ownerPid;
    record.owner_label = this.owner.label;
    this.persist(record);
    this.options.logger.info("re-adopted run after server restart", { run_id: record.id });
    return true;
  }

  private reapRecord(record: RunRecord, reason: string, status: RunStatus): void {
    const pgid = record.pgid ?? record.pid;
    if (pgid && isProcessAlive(pgid) && looksLikeOpencode(pgid)) {
      killProcessGroup(pgid, "SIGTERM");
      const timer = setTimeout(() => killProcessGroup(pgid, "SIGKILL"), KILL_GRACE_MS);
      timer.unref();
    }
    record.status = status;
    record.error = reason;
    record.error_kind = status === "aborted" ? "aborted" : "other";
    record.error_excerpt = reason.slice(0, 300);
    record.finished = Date.now();
    record.pid = null;
    record.pgid = null;
    if (record.started !== null) this.noteHealth(record, reason);
    this.persist(record);
    this.events.emit("finished", record.id);
  }
  /** The next fallback model this run has not tried that can take work now. */
  private nextFallback(job: Job): string | null {
    const prefs = this.models.prefs();
    const tried = new Set([...(job.record.attempted_models ?? []), job.input.model]);
    return (
      (job.input.fallbackModels ?? []).find(
        (model) => !tried.has(model) && modelUsable(model, this.models, prefs),
      ) ?? null
    );
  }

  /** Move a run to `next` after its model hit a limit. The same working directory continues. */
  private switchModel(job: Job, next: string, result: AttemptResult): void {
    const { record, input } = job;
    const from = input.model;
    const evidence = [result.errorMessage, readLogTail(record.log_file)].filter(Boolean).join("\n");
    try {
      this.models.record(from, false, evidence, Date.now(), false);
    } catch (error) {
      this.options.logger.warn("failed to persist model health", { error: String(error) });
    }
    const block = this.models.usageBlock(from);
    const why = block
      ? `out of usage${block.reset_at ? ` until ${block.reset_at}` : ""}`
      : "rate limited";
    record.attempted_models = [...(record.attempted_models ?? []), from];
    if (block) record.usage_limit = { ...block, next_model: next };
    input.model = next;
    record.model = next;
    record.model_note = `${from} is ${why}; continued on ${next} in the same working directory`;
    record.prompt_file = this.continuationPrompt(job, from, why);
    appendEvent(eventsFileForRun(this.store.dir, record.id), "model_switch", {
      run_id: record.id,
      from,
      to: next,
      reason: why,
    });
    this.options.logger.warn("run switched to a fallback model", {
      run_id: record.id,
      from,
      to: next,
      reason: why,
    });
    this.persist(record);
  }

  /** The original task with a note that the previous model may already have changed the worktree. */
  private continuationPrompt(job: Job, from: string, why: string): string {
    const { record } = job;
    const original = fs.readFileSync(path.join(this.store.dir, `${record.id}.prompt.md`), "utf8");
    const note = [
      `The previous model (${from}) stopped because it is ${why}. You are continuing this same task in the same working directory.`,
      "Work from that attempt may already be in the directory: if it is a git repository, run `git status` and `git diff` first, keep what is correct, finish what is missing, and do not redo finished work.",
      "",
      "",
    ].join("\n");
    const file = path.join(
      this.store.dir,
      `${record.id}.fallback-${(record.attempted_models ?? []).length}.prompt.md`,
    );
    fs.writeFileSync(file, `${note}${original}`, { mode: 0o600 });
    return file;
  }

  /** Put the out-of-usage block into the run record: model, provider, reset time, next model. */
  private describeUsageLimit(job: Job): void {
    const { record, input } = job;
    const block = this.models.usageBlock(record.model);
    if (!block) return;
    const prefs = this.models.prefs();
    const next =
      (input.fallbackModels ?? []).find(
        (model) => model !== record.model && modelUsable(model, this.models, prefs),
      ) ?? null;
    record.usage_limit = { ...block, next_model: next };
    record.error =
      `out_of_usage: ${block.model} is out of usage (provider ${block.provider})` +
      (block.reset_at
        ? `; provider reset at ${block.reset_at}`
        : `; blocked until ${block.until}`) +
      (next ? `; next available model: ${next}` : "; no fallback model available");
  }

  /** Queued runs whose model went out of usage while they waited move on or fail with the reason. */
  private rerouteBlocked(): void {
    for (const job of [...this.queue]) {
      const block = this.models.usageBlock(job.input.model);
      if (!block) continue;
      const next = this.nextFallback(job);
      if (next) {
        job.record.attempted_models = [...(job.record.attempted_models ?? []), job.input.model];
        job.record.model_note = `${job.input.model} is out of usage until ${block.until}; queued run moved to ${next}`;
        job.input.model = next;
        job.record.model = next;
        this.persist(job.record);
        continue;
      }
      this.queue.splice(this.queue.indexOf(job), 1);
      this.finalize(job, {
        end: "limit",
        exitCode: null,
        signal: null,
        text: "",
        errorMessage: `${block.model} is out of usage until ${block.until}: ${block.excerpt}`,
        lastLine: null,
        pid: null,
        pgid: null,
      });
    }
  }

  private noteHealth(record: RunRecord, text: string): void {
    try {
      this.models.record(
        record.model,
        record.status === "done",
        text,
        Date.now(),
        record.status === "timeout",
      );
    } catch (error) {
      this.options.logger.warn("failed to persist model health", { error: String(error) });
    }
  }

  /** Wait until this process has no active runs (after abort), bounded by `ms`. */
  async waitForActive(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    let tick = WAIT_TICK_MS;
    while (this.active.size > 0 && Date.now() < deadline) {
      const woke = await this.nextEvent(Math.min(tick, deadline - Date.now()));
      tick = nextWaitTick(tick, woke);
    }
    return this.active.size === 0;
  }

  /**
   * Wait until any listed run is terminal, or until `seconds` elapse. A finish of this process
   * wakes it at once; foreign-session finishes are only visible on disk, so the fallback tick backs
   * off while nothing changes and resets on every local finish.
   */
  async waitAny(
    ids: string[],
    seconds: number,
  ): Promise<{ finished: RunRecord[]; pending: string[]; unknown: string[]; timed_out: boolean }> {
    const deadline = Date.now() + seconds * 1000;
    let tick = WAIT_TICK_MS;
    for (;;) {
      // A run of another session may have finished since the last check, freeing a cwd.
      this.reconcile();
      this.pump();
      const snapshot = this.collect(ids);
      const done = snapshot.finished.length > 0 || snapshot.pending.length === 0;
      if (done || Date.now() >= deadline) {
        return { ...snapshot, timed_out: !done };
      }
      const woke = await this.nextEvent(Math.min(tick, deadline - Date.now()));
      tick = nextWaitTick(tick, woke);
    }
  }

  private collect(ids: string[]): { finished: RunRecord[]; pending: string[]; unknown: string[] } {
    const finished: RunRecord[] = [];
    const pending: string[] = [];
    const unknown: string[] = [];
    for (const id of ids) {
      const record = this.store.readCached(id);
      if (!record) unknown.push(id);
      else if (isTerminal(record.status)) finished.push({ ...record });
      else pending.push(id);
    }
    return { finished, pending, unknown };
  }

  /** Resolves true when a local run finished, false when the fallback tick elapsed. */
  private nextEvent(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (woke: boolean) => {
        clearTimeout(timer);
        this.events.off("finished", onFinished);
        resolve(woke);
      };
      const onFinished = () => done(true);
      const timer = setTimeout(() => done(false), ms);
      this.events.on("finished", onFinished);
    });
  }

  /** Stop accepting work, abort everything in flight. Child processes die with the group. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.reaper) clearInterval(this.reaper);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    for (const job of this.queue.splice(0)) this.abort(job.record.id);
    for (const id of this.active.keys()) this.abort(id);
  }

  /** Synchronous last resort for process `exit`: SIGKILL every group this process started. */
  killAllSync(): void {
    for (const job of this.active.values()) {
      const pgid = job.record.pgid;
      if (pgid) killProcessGroup(pgid, "SIGKILL");
      job.record.status = "aborted";
      job.record.error = "server shut down";
      job.record.finished = Date.now();
      job.record.pid = null;
      job.record.pgid = null;
      this.persist(job.record);
    }
  }
}
