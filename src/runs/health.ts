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
    /\binsufficient_quota\b|\bquota\b|\busage limit\b|\bresets at\b|\bHTTP(?:\/[\d.]+)?\s+402\b|\bstatus(?:\s+code)?["':=\s]+402\b|\bpayment required\b/i,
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

export interface ModelHealth {
  last_success_at: string | null;
  last_failure_at: string | null;
  last_failure_kind: FailureKind | null;
  last_failure_excerpt: string | null;
  consecutive_failures: number;
  total_failures: number;
  cooldown_until: string | null;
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
      ledger[model] = {
        last_success_at: success ? new Date(now).toISOString() : (prior?.last_success_at ?? null),
        last_failure_at: success ? (prior?.last_failure_at ?? null) : new Date(now).toISOString(),
        last_failure_kind: success ? (prior?.last_failure_kind ?? null) : failure.kind,
        last_failure_excerpt: success ? (prior?.last_failure_excerpt ?? null) : failure.excerpt,
        consecutive_failures: consecutive,
        total_failures: (prior?.total_failures ?? 0) + Number(!success),
        cooldown_until: success
          ? null
          : new Date(now + Math.min(30, 2 ** Math.min(consecutive - 1, 5)) * 60_000).toISOString(),
      };
      return ledger;
    });
  }

  cooling(model: string, now = Date.now()): boolean {
    return Date.parse(this.ledger()[model]?.cooldown_until ?? "") > now;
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
