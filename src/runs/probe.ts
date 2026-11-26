import { execFile } from "node:child_process";
import type { ModelState } from "./health.js";
import type { RouteOutcome } from "./routing.js";

export interface ProbeResult {
  ok: boolean;
  /** Failure text for the health ledger (empty on success). */
  text: string;
  timedOut: boolean;
  ms: number;
}

export type ModelProbe = (model: string) => Promise<ProbeResult>;

const PROBE_PROMPT = "Reply with exactly the single word PONG. Do not use tools.";
const SUCCESS_TTL_MS = 5 * 60_000;
const recentOk = new Map<string, number>();

/** One-message check through the real CLI: `opencode run --model <id> <prompt>`, killed after `timeoutMs`. */
export function cliProbe(command: string, timeoutMs = 10_000): ModelProbe {
  return (model) =>
    new Promise((resolve) => {
      const started = Date.now();
      execFile(
        command,
        ["run", "--model", model, PROBE_PROMPT],
        { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 20, env: process.env },
        (error, stdout, stderr) => {
          const ms = Date.now() - started;
          const out = `${stdout ?? ""}\n${stderr ?? ""}`;
          const timedOut = Boolean(error && (error as { killed?: boolean }).killed);
          if (!error && /PONG/i.test(out))
            return resolve({ ok: true, text: "", timedOut: false, ms });
          resolve({
            ok: false,
            timedOut,
            ms,
            text: timedOut
              ? `probe timeout after ${timeoutMs} ms (no reply)`
              : out.trim() || String(error?.message ?? "probe: no PONG in reply"),
          });
        },
      );
    });
}

/**
 * Route, then prove the chosen model answers within the probe window before any run is launched.
 * A failed probe is written to the health ledger (rate limit, quota, 403, auth and timeouts all cool the model),
 * and routing is repeated so the next favourite is used. Explicit selectors are probed too, but never rerouted:
 * the caller asked for that model, so a failure throws.
 */
export async function chooseProbed(
  choose: () => RouteOutcome,
  state: ModelState,
  probe: ModelProbe,
  options: { maxAttempts?: number; now?: () => number } = {},
): Promise<RouteOutcome> {
  const maxAttempts = options.maxAttempts ?? 6;
  const now = options.now ?? Date.now;
  const skipped: string[] = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const choice = choose();
    const seen = recentOk.get(choice.model);
    if (seen !== undefined && now() - seen < SUCCESS_TTL_MS) return withNote(choice, skipped);
    const result = await probe(choice.model);
    if (result.ok) {
      recentOk.set(choice.model, now());
      state.record(choice.model, true, "", now());
      return withNote(choice, skipped);
    }
    state.record(choice.model, false, result.text, now(), result.timedOut);
    recentOk.delete(choice.model);
    skipped.push(`${choice.model} (${result.timedOut ? "probe timeout" : "probe failed"})`);
    if (choice.source === "explicit") break;
  }
  throw new Error(`No model passed the availability probe: ${skipped.join(", ") || "none tried"}`);
}

function withNote(choice: RouteOutcome, skipped: string[]): RouteOutcome {
  if (skipped.length === 0) return choice;
  const extra = `probe skipped ${skipped.join(", ")}`;
  return { ...choice, note: choice.note ? `${choice.note}; ${extra}` : extra };
}

/** Test hook. */
export function resetProbeCache(): void {
  recentOk.clear();
}
