import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CORE_TOOLS, toolFilter } from "../../src/mcp/server.js";
import { runAttempt } from "../../src/runs/attempt.js";
import {
  classifyFailure,
  ModelState,
  modelUsable,
  parseResetAt,
  providerOf,
  USAGE_BLOCK_DEFAULT_MS,
} from "../../src/runs/health.js";
import { RunManager } from "../../src/runs/manager.js";
import { RunStore } from "../../src/runs/store.js";
import { createLogger } from "../../src/util/logger.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const MODEL = "opencode/deepseek-v4.1-flash-free";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function state(): ModelState {
  return new ModelState(tempDir("usage-limit-state-"));
}

describe("out-of-usage samples", () => {
  it.each([
    [
      '{"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}',
      "quota",
    ],
    ["Error: usage limit reached for this plan, resets at 2026-12-27T00:00:00Z", "quota"],
    ['{"error":{"code":"insufficient_balance","message":"Insufficient balance"}}', "quota"],
    ["FreeUsageLimitError: Free usage exceeded, subscribe to continue", "quota"],
    ["HTTP 402 Payment Required", "quota"],
    ["You are out of credits for this key", "quota"],
    ["spending limit reached", "quota"],
    ["HTTP 429 Too Many Requests", "rate_limit"],
    ['{"error":{"message":"Rate limit exceeded","statusCode":429}}', "rate_limit"],
    ["service=llm status=429 retrying in 2s", "rate_limit"],
    ["tool error: const limit = 10", "other"],
  ])("classifies %s as %s", (text, kind) => {
    expect(classifyFailure(text).kind).toBe(kind);
  });
});

describe("reset time", () => {
  it("reads an absolute timestamp", () => {
    expect(parseResetAt("usage limit reached, resets at 2026-12-27T00:00:00Z", NOW)).toBe(
      "2026-12-27T00:00:00.000Z",
    );
  });
  it("reads a unix epoch in seconds", () => {
    const epoch = Date.parse("2026-12-27T00:00:00Z") / 1000;
    expect(parseResetAt(`x-ratelimit-reset: ${epoch}`, NOW)).toBe("2026-12-27T00:00:00.000Z");
  });
  it("reads a relative wait", () => {
    expect(parseResetAt("quota exceeded, try again in 3 hours", NOW)).toBe(
      new Date(NOW + 3 * 3_600_000).toISOString(),
    );
    expect(parseResetAt("rate limited; retry after 90 seconds", NOW)).toBe(
      new Date(NOW + 90_000).toISOString(),
    );
  });
  it("is null when the text states no time", () => {
    expect(parseResetAt("insufficient balance", NOW)).toBeNull();
  });
  it("ignores a stated time that is already past", () => {
    expect(parseResetAt("resets at 2020-01-01T00:00:00Z", NOW)).toBeNull();
  });
});

describe("usage block in the model ledger", () => {
  it("blocks the model until the stated reset and names the provider", () => {
    const models = state();
    models.record(
      MODEL,
      false,
      "HTTP 402: insufficient balance, resets at 2026-12-27T00:00:00Z",
      NOW,
    );
    const block = models.usageBlock(MODEL, NOW);
    expect(block).toMatchObject({
      reason: "out_of_usage",
      provider: "opencode",
      model: MODEL,
      reset_at: "2026-12-27T00:00:00.000Z",
      until: "2026-12-27T00:00:00.000Z",
    });
    expect(modelUsable(MODEL, models, models.prefs())).toBe(false);
    expect(models.cooling(MODEL, NOW)).toBe(true);
    expect(models.usageBlock(MODEL, Date.parse("2026-12-27T00:00:01Z"))).toBeNull();
  });

  it("falls back to the default expiry when no reset is stated", () => {
    const models = state();
    models.record(MODEL, false, "usage limit reached", NOW);
    expect(models.usageBlock(MODEL, NOW)?.until).toBe(
      new Date(NOW + USAGE_BLOCK_DEFAULT_MS).toISOString(),
    );
  });

  it("clears on a success and on an explicit clear", () => {
    const models = state();
    models.record(MODEL, false, "quota exhausted", NOW);
    models.record(MODEL, true, "", NOW + 1);
    expect(models.usageBlock(MODEL, NOW + 2)).toBeNull();
    models.record(MODEL, false, "quota exhausted", NOW);
    models.clear(MODEL);
    expect(models.usageBlock(MODEL, NOW + 2)).toBeNull();
  });

  it("keeps an active block when a later failure is of another kind", () => {
    const models = state();
    models.record(MODEL, false, "usage limit reached, resets at 2026-12-27T00:00:00Z", NOW);
    models.record(MODEL, false, "HTTP 500", NOW + 1000);
    expect(models.usageBlock(MODEL, NOW + 2000)?.reset_at).toBe("2026-12-27T00:00:00.000Z");
  });

  it("does not block on a rate limit, only cools it", () => {
    const models = state();
    models.record(MODEL, false, "HTTP 429 Too Many Requests", NOW);
    expect(models.usageBlock(MODEL, NOW)).toBeNull();
    expect(models.cooling(MODEL, NOW)).toBe(true);
  });

  it("reads the provider from a full model id", () => {
    expect(providerOf("openai/gpt-6-luna")).toBe("openai");
    expect(providerOf("bare-model")).toBe("bare-model");
  });
});

describe("tool gating", () => {
  it("lists only the core tools by default", () => {
    const enabled = toolFilter(undefined);
    expect(enabled("delegate_task")).toBe(true);
    expect(enabled("clear_model_health")).toBe(true);
    expect(enabled("send_message")).toBe(false);
    expect(enabled("set_favourites")).toBe(false);
    expect(CORE_TOOLS.size).toBeLessThanOrEqual(16);
  });
  it("enables every tool with 'all' and named tools with a list", () => {
    expect(toolFilter("all")("send_message")).toBe(true);
    const named = toolFilter("core, send_message");
    expect(named("send_message")).toBe(true);
    expect(named("whoami")).toBe(false);
    expect(named("delegate_task")).toBe(true);
  });
});

describe("provider limits end an attempt at once", () => {
  const limits = { timeoutMs: 20_000, idleMs: 10_000 };

  function spec(script: string) {
    const dir = tempDir("usage-limit-attempt-");
    return {
      command: "sh",
      args: ["-c", script],
      cwd: dir,
      env: process.env,
      logFile: path.join(dir, "run.log"),
    };
  }

  it("stops on a 429 event instead of waiting for opencode's silent retries", async () => {
    const started = Date.now();
    const result = await runAttempt(
      spec(
        [
          `printf '%s\\n' '{"type":"text","part":{"text":"half done"}}'`,
          `printf '%s\\n' '{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit exceeded","statusCode":429}}}'`,
          "sleep 25",
        ].join("; "),
      ),
      limits,
    );
    expect(result.end).toBe("limit");
    expect(result.errorMessage).toMatch(/429|Rate limit/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it("stops on a limit line written to stderr", async () => {
    const result = await runAttempt(
      spec("echo 'service=llm status=429 retrying in 2s' 1>&2; sleep 25"),
      limits,
    );
    expect(result.end).toBe("limit");
    expect(result.errorMessage).toContain("status=429");
  }, 30_000);

  it("does not treat model text that mentions a quota as a limit", async () => {
    const result = await runAttempt(
      spec(
        `printf '%s\\n' '{"type":"text","part":{"text":"the usage limit reached 100% in the docs"}}'`,
      ),
      limits,
    );
    expect(result.end).toBe("exit");
    expect(result.text).toContain("usage limit");
  }, 30_000);
});

describe("fallback to the next model", () => {
  const FAKE = new URL("../helpers/fake-opencode-cli.mjs", import.meta.url).pathname;

  it("moves a run that hits a limit to the next model in the same worktree", async () => {
    const dir = tempDir("usage-limit-run-");
    const cwd = path.join(dir, "work");
    fs.mkdirSync(cwd);
    fs.chmodSync(FAKE, 0o755);
    const prior = process.env.FAKE_MODE;
    process.env.FAKE_MODE = "limit";
    try {
      const runs = new RunManager({
        store: new RunStore(path.join(dir, "runs")),
        logger: createLogger({ file: path.join(dir, "bridge.log") }),
        settings: { binary: FAKE, maxParallel: 2, retry: false, timeoutMs: 30_000 },
      });
      const submitted = runs.submit({
        name: "fallback",
        prompt: "task",
        cwd,
        branch: null,
        agent: null,
        agentConfig: null,
        model: "opencode/limited-model",
        modelNote: null,
        allowSharedCwd: false,
        timeoutMs: 30_000,
        idleMs: 10_000,
        fallbackModels: ["opencode/good-model"],
      });
      const deadline = Date.now() + 20_000;
      let record = runs.store.get(submitted.id);
      while (record && ["queued", "running"].includes(record.status) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        record = runs.store.get(submitted.id);
      }
      expect(record?.status).toBe("done");
      expect(record?.model).toBe("opencode/good-model");
      expect(record?.attempted_models).toEqual(["opencode/limited-model", "opencode/good-model"]);
      expect(record?.usage_limit?.model).toBe("opencode/limited-model");
      expect(record?.usage_limit?.next_model).toBe("opencode/good-model");
      expect(runs.models.usageBlock("opencode/limited-model", Date.now())).not.toBeNull();
    } finally {
      if (prior === undefined) delete process.env.FAKE_MODE;
      else process.env.FAKE_MODE = prior;
    }
  }, 30_000);
});
