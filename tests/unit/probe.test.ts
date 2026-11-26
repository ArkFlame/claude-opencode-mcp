import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelState } from "../../src/runs/health.js";
import { chooseProbed, resetProbeCache } from "../../src/runs/probe.js";
import type { RouteOutcome } from "../../src/runs/routing.js";

const dirs: string[] = [];
beforeEach(() => resetProbeCache());
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function state() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
  dirs.push(dir);
  return new ModelState(dir);
}
/** Routes the first favourite that is not cooling, like routeModel does. */
function router(s: ModelState, favs: string[]) {
  return (): RouteOutcome => {
    const model = favs.find((m) => !s.cooling(m));
    if (!model) throw new Error("none healthy");
    return { model, source: "favourite", note: null };
  };
}

describe("model availability probe", () => {
  it("uses the first favourite when it answers", async () => {
    const s = state();
    const out = await chooseProbed(router(s, ["a", "b"]), s, async () => ({
      ok: true,
      text: "",
      timedOut: false,
      ms: 5,
    }));
    expect(out.model).toBe("a");
  });

  it("cools a favourite that times out and falls to the next one", async () => {
    const s = state();
    const out = await chooseProbed(router(s, ["a", "b"]), s, async (m) =>
      m === "a"
        ? { ok: false, text: "probe timeout", timedOut: true, ms: 10000 }
        : { ok: true, text: "", timedOut: false, ms: 5 },
    );
    expect(out.model).toBe("b");
    expect(out.note).toContain("a (probe timeout)");
    expect(s.cooling("a")).toBe(true);
  });

  it("cools on a quota failure and stops when no favourite answers", async () => {
    const s = state();
    await expect(
      chooseProbed(router(s, ["a"]), s, async () => ({
        ok: false,
        text: "HTTP 429 too many requests",
        timedOut: false,
        ms: 50,
      })),
    ).rejects.toThrow(/No model passed the availability probe|none healthy/);
    expect(s.ledger().a?.last_failure_kind).toBe("rate_limit");
  });
});
