import fs from "node:fs";
import path from "node:path";
import { classifySqlite } from "./errors.js";
import { assertModelId } from "./names.js";

export type FailureKind =
  | "rate_limit"
  | "quota"
  | "auth"
  | "model_disabled_403"
  | "timeout"
  | "sqlite"
  | "other";

const LIMIT_RULES: ReadonlyArray<readonly [FailureKind, RegExp]> = [
  [
    "quota",
    /\binsufficient_quota\b|\bquota\b|\busage limit\b|\busage (?:cap|limit) (?:reached|exceeded|hit)\b|\bout of (?:usage|credits?|balance|quota)\b|\binsufficient[ _](?:balance|credits?|funds)\b|\bfree usage (?:exceeded|limit)\b|usagelimiterror|\bspending (?:limit|cap)\b|\bresets at\b|\bHTTP(?:\/[\d.]+)?\s+402\b|\bstatus(?:\s+code)?["':=\s]+402\b|\bpayment required\b/i,
  ],
  [
    "rate_limit",
    /\bHTTP(?:\/[\d.]+)?\s+429\b|\bstatus(?:\s+code)?["':=\s]+429\b|\brate limit\b|\btoo many requests\b/i,
  ],
];

export const LIMIT_PATTERN = new RegExp(
  LIMIT_RULES.map(([, pattern]) => pattern.source).join("|"),
  "i",
);

export function classifyFailure(
  text: string,
  timeout = false,
): {
  kind: FailureKind;
  excerpt: string;
} {
  const rules: ReadonlyArray<readonly [FailureKind, RegExp]> = [
    ...LIMIT_RULES,
    [
      "model_disabled_403",
      /(?:\b403\b.*(?:disabled|unavailable)|(?:disabled|unavailable).*\b403\b|\bHTTP(?:\/[\d.]+)?\s+403\b|\bstatus(?:\s+code)?["':=\s]+403\b|\bforbidden\b)/i,
    ],
    ["auth", /\b401\b|\bunauthorized\b|\binvalid api key\b|\bauthentication failed\b/i],
  ];
  for (const [kind, pattern] of rules) {
    const line = text.split("\n").find((line) => pattern.test(line));
    if (line) return { kind, excerpt: line.trim().slice(0, 300) };
  }
  return {
    kind: timeout ? "timeout" : classifySqlite(text) ? "sqlite" : "other",
    excerpt: text.trim().slice(-300),
  };
}

export function limitEvidence(text: string): ReturnType<typeof classifyFailure> | null {
  const failure = classifyFailure(text);
  return failure.kind === "rate_limit" || failure.kind === "quota" ? failure : null;
}

/** Out-of-usage block lasts this long when the provider states no reset time. */
export const USAGE_BLOCK_DEFAULT_MS = 60 * 60_000;

/** A model whose provider reported that its usage or quota is exhausted, until `until`. */
export interface UsageBlock {
  reason: "out_of_usage";
  provider: string;
  model: string;
  /** Reset time the provider stated, or null when none was given. */
  reset_at: string | null;
  /** When the block lifts: reset_at, else set_at + USAGE_BLOCK_DEFAULT_MS. */
  until: string;
  excerpt: string;
  set_at: string;
}

export function providerOf(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
}

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

/**
 * The reset time a provider error states, as ISO 8601: an absolute timestamp ("resets at
 * 2026-12-27T00:00:00Z"), an epoch ("x-ratelimit-reset: 1798329600", "retry_after": seconds is
 * relative) or a relative wait ("try again in 3 hours"). Null when the text states none.
 */
export function parseResetAt(text: string, now = Date.now()): string | null {
  const absolute =
    /\breset(?:s)?(?:[ _]?at)?["':=\s]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/i.exec(
      text,
    );
  if (absolute) {
    const time = Date.parse(absolute[1] ?? "");
    if (Number.isFinite(time) && time > now - 60_000) return new Date(time).toISOString();
  }
  const epoch = /\breset(?:s)?(?:[ _-]?at)?["':=\s]+(\d{10})(\d{3})?\b/i.exec(text);
  if (epoch) {
    const time = Number(epoch[1]) * 1_000 + (epoch[2] ? Number(epoch[2]) : 0);
    if (time > now - 60_000) return new Date(time).toISOString();
  }
  const relative =
    /\b(?:try again|retry|resets?|available|wait)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*([a-z]+)\b/i.exec(
      text,
    );
  if (relative) {
    const unit = UNIT_MS[(relative[2] ?? "").toLowerCase()];
    const amount = Number(relative[1]);
    if (unit && Number.isFinite(amount) && amount > 0) {
      return new Date(now + amount * unit).toISOString();
    }
  }
  return null;
}

/** A model can take a run now: not blocked by the user, not out of usage, not cooling after a limit. */
export function modelUsable(model: string, state: ModelState, prefs: ModelPrefs): boolean {
  return !prefs.blocked_models.includes(model) && !state.usageBlock(model) && !state.cooling(model);
}

function usageBlockFor(model: string, text: string, now: number, excerpt: string): UsageBlock {
  const resetAt = parseResetAt(text, now);
  return {
    reason: "out_of_usage",
    provider: providerOf(model),
    model,
    reset_at: resetAt,
    until: resetAt ?? new Date(now + USAGE_BLOCK_DEFAULT_MS).toISOString(),
    excerpt,
    set_at: new Date(now).toISOString(),
  };
}

export interface ModelHealth {
  last_success_at: string | null;
  last_failure_at: string | null;
  last_failure_kind: FailureKind | null;
  last_failure_excerpt: string | null;
  consecutive_failures: number;
  total_failures: number;
  cooldown_until: string | null;
  /** Set while the provider reports the model out of usage; cleared by a success or clear(). */
  usage_block?: UsageBlock | null;
}

export interface ModelPrefs {
  preferred_models: string[];
  blocked_models: string[];
  max_parallel: Record<string, number>;
  default_model: string | null;
  global_max_parallel: number | null;
}

const EMPTY_PREFS: ModelPrefs = {
  preferred_models: [],
  blocked_models: [],
  max_parallel: {},
  default_model: null,
  global_max_parallel: null,
};

/** Shared by the MCP server and detached pool supervisors, including across restarts. */
export class ModelState {
  constructor(readonly dir: string) {}

  private read<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, name), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw error;
    }
  }

  /** Serialize read/modify/rename across processes; recover locks left by a dead writer. */
  private update<T>(name: string, fallback: T, change: (value: T) => T): T {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, name);
    const lock = `${file}.lock`;
    const deadline = Date.now() + 2_000;
    let fd: number;
    for (;;) {
      try {
        fd = fs.openSync(lock, "wx", 0o600);
        fs.writeFileSync(fd, String(process.pid));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const pid = Number(fs.readFileSync(lock, "utf8"));
          if (pid > 0) process.kill(pid, 0);
          // A writer that died between creating and filling the lock leaves it empty: reclaim after a grace period.
          else if (Date.now() - fs.statSync(lock).mtimeMs > 5_000) {
            fs.rmSync(lock, { force: true });
            continue;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            fs.rmSync(lock, { force: true });
            continue;
          }
        }
        if (Date.now() >= deadline) throw new Error(`Model state is busy: ${name}`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const next = change(this.read(name, fallback));
      fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      return next;
    } finally {
      fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
      fs.rmSync(lock, { force: true });
    }
  }

  ledger(): Record<string, ModelHealth> {
    return this.read("model-health.json", {});
  }

  prefs(): ModelPrefs {
    return { ...EMPTY_PREFS, ...this.read<Partial<ModelPrefs>>("model-prefs.json", {}) };
  }

  setPrefs(update: Partial<ModelPrefs>): ModelPrefs {
    for (const model of [
      ...(update.preferred_models ?? []),
      ...(update.blocked_models ?? []),
      ...Object.keys(update.max_parallel ?? {}),
      ...(update.default_model ? [update.default_model] : []),
    ])
      assertModelId(model);
    return this.update("model-prefs.json", EMPTY_PREFS, (prefs) => ({ ...prefs, ...update }));
  }

  clear(model?: string): void {
    this.update<Record<string, ModelHealth>>("model-health.json", {}, (ledger) => {
      if (!model) return {};
      delete ledger[model];
      return ledger;
    });
  }

  record(model: string, success: boolean, text: string, now = Date.now(), timeout = false): void {
    this.update<Record<string, ModelHealth>>("model-health.json", {}, (ledger) => {
      const prior = ledger[model];
      const failure = classifyFailure(text, timeout);
      const consecutive = success ? 0 : (prior?.consecutive_failures ?? 0) + 1;
      // Out of usage: block the model until the stated reset (or a default expiry). A later
      // failure of another kind keeps an active block; a success clears it.
      const priorBlock = prior?.usage_block ?? null;
      const activePrior = priorBlock && Date.parse(priorBlock.until) > now ? priorBlock : null;
      const usage =
        !success && failure.kind === "quota"
          ? usageBlockFor(model, text, now, failure.excerpt)
          : null;
      const block = success ? null : (usage ?? activePrior);
      const backoff = new Date(now + Math.min(30, 2 ** Math.min(consecutive - 1, 5)) * 60_000);
      ledger[model] = {
        last_success_at: success ? new Date(now).toISOString() : (prior?.last_success_at ?? null),
        last_failure_at: success ? (prior?.last_failure_at ?? null) : new Date(now).toISOString(),
        last_failure_kind: success ? (prior?.last_failure_kind ?? null) : failure.kind,
        last_failure_excerpt: success ? (prior?.last_failure_excerpt ?? null) : failure.excerpt,
        consecutive_failures: consecutive,
        total_failures: (prior?.total_failures ?? 0) + Number(!success),
        cooldown_until: success
          ? null
          : new Date(
              Math.max(backoff.getTime(), Date.parse(block?.until ?? "") || 0),
            ).toISOString(),
        usage_block: block,
      };
      return ledger;
    });
  }

  cooling(model: string, now = Date.now()): boolean {
    return Date.parse(this.ledger()[model]?.cooldown_until ?? "") > now;
  }

  /** The active out-of-usage block for a model (with its reset time), or null. */
  usageBlock(model: string, now = Date.now()): UsageBlock | null {
    const block = this.ledger()[model]?.usage_block ?? null;
    return block && Date.parse(block.until) > now ? block : null;
  }

  select(fallback: string, listed: string[] | null, now = Date.now()) {
    const prefs = this.prefs();
    const candidates = [
      ...new Set([...prefs.preferred_models, prefs.default_model ?? fallback, ...(listed ?? [])]),
    ].filter(
      (model) => !prefs.blocked_models.includes(model) && (!listed || listed.includes(model)),
    );
    const model = candidates.find((model) => !this.cooling(model, now)) ?? candidates[0];
    if (!model) throw new Error("No unblocked models available");
    const preferred = prefs.preferred_models.includes(model) && !this.cooling(model, now);
    return {
      model,
      note: preferred
        ? null
        : `auto fallback to ${model}${this.cooling(model, now) ? "; all available models are in cooldown" : "; no healthy preferred model available"}`,
    };
  }
}
