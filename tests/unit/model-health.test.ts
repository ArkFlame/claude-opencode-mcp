import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { classifyFailure, limitEvidence, ModelState } from "../../src/runs/health.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function state() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "model-health-"));
  dirs.push(dir);
  return new ModelState(dir);
}

describe("strict limit classifier", () => {
  it.each([
    ["HTTP 429", "rate_limit"],
    ["HTTP/1.1 429 Too Many Requests", "rate_limit"],
    ['{"statusCode":429}', "other"],
    ['{"status":429}', "rate_limit"],
    ["rate limit exceeded", "rate_limit"],
    ["too many requests", "rate_limit"],
    ["quota exhausted", "quota"],
    ["insufficient_quota", "quota"],
    ["usage limit reached", "quota"],
    ["resets at midnight", "quota"],
  ])("classifies %s as %s", (text, kind) => {
    expect(classifyFailure(text).kind).toBe(kind);
  });
  it.each([
    "tool error: const limit = 10",
    "HTTP 500",
    "timed out",
    "timeout",
    "Provider blocked",
    "concurrency limit",
    "rpm limit",
    "const code = 429;",
    "tier_limit_exceeded",
    "unlimited retries",
  ])("does not count %s as a provider limit", (text) => {
    expect(limitEvidence(text)).toBeNull();
    expect(classifyFailure(text).kind).toBe("other");
  });
  it("keeps the matched line, not unrelated log content", () => {
    expect(limitEvidence("tool output\nHTTP 429 upstream\nlast line")).toEqual({
      kind: "rate_limit",
      excerpt: "HTTP 429 upstream",
    });
    expect(classifyFailure(`quota ${"x".repeat(500)}`).excerpt).toHaveLength(300);
  });
  it.each([
    ["HTTP 403 model disabled", "model_disabled_403"],
    ["invalid API key", "auth"],
    ["SQLITE_BUSY", "sqlite"],
  ])("classifies %s", (text, kind) => {
    expect(classifyFailure(text).kind).toBe(kind);
  });
});

describe("persisted model state", () => {
  it("serializes concurrent process updates without losing counters", async () => {
    const models = state();
    const source = new URL("../../src/runs/health.ts", import.meta.url).href;
    const code = `import { ModelState } from ${JSON.stringify(source)};
      const state = new ModelState(${JSON.stringify(models.dir)});
      for (let i = 0; i < 10; i++) state.record("p/a", false, "HTTP 429");`;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          code,
        ]),
      ),
    );
    expect(models.ledger()["p/a"]?.total_failures).toBe(40);
    expect(models.ledger()["p/a"]?.consecutive_failures).toBe(40);
    expect(fs.readdirSync(models.dir)).toEqual(["model-health.json"]);
  });

  it("uses exponential per-model cooldowns capped at 30 minutes and resets on success", () => {
    const models = state();
    const now = 1_000_000;
    for (const [index, minutes] of [1, 2, 4, 8, 16, 30, 30].entries()) {
      models.record("p/a", false, "HTTP 429", now);
      const health = models.ledger()["p/a"];
      expect(health?.cooldown_until).toBe(new Date(now + minutes * 60_000).toISOString());
      expect(health?.consecutive_failures).toBe(index + 1);
    }
    models.record("p/b", true, "", now);
    expect(models.cooling("p/b", now)).toBe(false);
    expect(new ModelState(models.dir).ledger()["p/a"]?.total_failures).toBe(7);
    models.record("p/a", true, "", now + 1);
    expect(models.ledger()["p/a"]).toMatchObject({
      consecutive_failures: 0,
      total_failures: 7,
      cooldown_until: null,
      last_failure_kind: "rate_limit",
      last_failure_excerpt: "HTTP 429",
      last_success_at: new Date(now + 1).toISOString(),
    });
    expect(fs.readdirSync(models.dir)).toEqual(["model-health.json"]);
  });
  it("merges partial preferences, skips blocked/cooling models, and notes fallback", () => {
    const models = state();
    models.setPrefs({ preferred_models: ["p/a", "p/b"], max_parallel: { "p/a": 2 } });
    models.setPrefs({ blocked_models: ["p/a"], default_model: "p/c", global_max_parallel: 3 });
    models.record("p/b", false, "HTTP 429 Too Many Requests", 1_000);
    expect(models.select("p/c", ["p/a", "p/b", "p/c"], 2_000)).toMatchObject({ model: "p/c" });
    expect(models.select("p/c", ["p/a", "p/b", "p/c"], 2_000).note).toContain("fallback");
    expect(models.select("p/c", null, 62_000)).toEqual({ model: "p/b", note: null });
    expect(models.prefs().max_parallel).toEqual({ "p/a": 2 });
    expect(new ModelState(models.dir).prefs().global_max_parallel).toBe(3);
    models.record("p/c", false, "error", 1_000);
    expect(models.select("p/c", null, 2_000).note).toContain(
      "all available models are in cooldown",
    );
  });
  it("clears one or all health records without changing prefs", () => {
    const models = state();
    models.setPrefs({ default_model: "p/a" });
    models.record("p/a", false, "error");
    models.record("p/b", false, "error");
    models.clear("p/a");
    expect(Object.keys(models.ledger())).toEqual(["p/b"]);
    models.clear();
    expect(models.ledger()).toEqual({});
    expect(models.prefs().default_model).toBe("p/a");
  });
  it("refuses an all-blocked auto selection", () => {
    const models = state();
    models.setPrefs({ blocked_models: ["p/a"] });
    expect(() => models.select("p/a", ["p/a"])).toThrow("No unblocked");
  });
});
