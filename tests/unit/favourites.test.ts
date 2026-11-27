import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../../src/errors.js";
import { favouritesPath, readFavourites, writeFavourites } from "../../src/runs/favourites.js";
import { classifyFailure, ModelState } from "../../src/runs/health.js";
import { buildCatalog, chooseModel, routeModel } from "../../src/runs/routing.js";
import { resolveModelSelector } from "../../src/runs/selector.js";

const LISTED = [
  "commandcode/deepseek/deepseek-v4.1-flash",
  "open-design/deepseek-v4.1-flash",
  "opencode-go/hy4-flash-free",
  "opencode/hy4-flash-free",
  "opencode/deepseek-v4.1-flash-free",
  "openai/gpt-6-luna",
];
const FAV = "commandcode/deepseek/deepseek-v4.1-flash";
const SECOND = "opencode-go/hy4-flash-free";
const QUOTA = "HTTP 402 Payment Required: you've reached your usage limit";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "favourites-"));
  dirs.push(dir);
  return dir;
}
function state(): ModelState {
  return new ModelState(tmpDir());
}

describe("resolveModelSelector", () => {
  const listed = LISTED;
  it("accepts a full id", () => {
    expect(resolveModelSelector(FAV, { listed })).toMatchObject({
      id: FAV,
      provider: "commandcode",
      model: "deepseek/deepseek-v4.1-flash",
      verified: true,
    });
  });
  it("accepts model@provider", () => {
    expect(resolveModelSelector("deepseek@commandcode", { listed })?.id).toBe(FAV);
  });
  it("accepts provider/partial", () => {
    expect(resolveModelSelector("commandcode/deepseek", { listed })?.id).toBe(FAV);
  });
  it("accepts a partial name with the provider argument", () => {
    expect(resolveModelSelector("deepseek", { provider: "commandcode", listed })?.id).toBe(FAV);
    expect(resolveModelSelector("hy4-flash", { provider: "opencode-go", listed })?.id).toBe(SECOND);
  });
  it("throws with candidates when a bare partial name spans providers", () => {
    let caught: unknown;
    try {
      resolveModelSelector("deepseek", { listed });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BridgeError);
    const candidates = (caught as BridgeError).details?.candidates as string[];
    expect(candidates).toEqual(expect.arrayContaining([FAV, "open-design/deepseek-v4.1-flash"]));
  });
  it("throws when an exact model name exists under two providers", () => {
    expect(() => resolveModelSelector("deepseek-v4.1-flash", { listed })).toThrow(/matches/);
    expect(() => resolveModelSelector("hy4-flash-free", { listed })).toThrow(/matches/);
  });
  it("resolves inside one provider when the provider narrows the match", () => {
    expect(resolveModelSelector("hy4-flash-free@opencode", { listed })?.id).toBe(
      "opencode/hy4-flash-free",
    );
  });
  it("returns null for an unknown model and throws for an unknown provider", () => {
    expect(resolveModelSelector("nothing-here", { listed })).toBeNull();
    expect(() => resolveModelSelector("x", { provider: "nope", listed })).toThrow(
      /Unknown provider/,
    );
  });
  it("rejects a selector whose @provider disagrees with the provider argument", () => {
    expect(() =>
      resolveModelSelector("deepseek@openai", { provider: "commandcode", listed }),
    ).toThrow(/provider argument/);
  });
  it("uses a full id unverified when the model list is unavailable", () => {
    expect(resolveModelSelector(FAV, { listed: null })).toMatchObject({ id: FAV, verified: false });
    expect(() =>
      resolveModelSelector("deepseek", { provider: "commandcode", listed: null }),
    ).toThrow(/model list is unavailable/);
  });
});

describe("favourites file", () => {
  it("reads a missing file as an empty list", () => {
    expect(readFavourites(path.join(tmpDir(), "absent.json"))).toEqual([]);
  });
  it("round-trips in order and drops duplicates", () => {
    const file = path.join(tmpDir(), "nested", "favourites.json");
    writeFavourites(file, [FAV, SECOND, FAV]);
    expect(readFavourites(file)).toEqual([FAV, SECOND]);
  });
  it("accepts a bare array and rejects malformed entries", () => {
    const file = path.join(tmpDir(), "favourites.json");
    fs.writeFileSync(file, JSON.stringify([SECOND]));
    expect(readFavourites(file)).toEqual([SECOND]);
    fs.writeFileSync(file, JSON.stringify({ favourites: ["no-slash"] }));
    expect(() => readFavourites(file)).toThrow(BridgeError);
    fs.writeFileSync(file, "{not json");
    expect(() => readFavourites(file)).toThrow(/not valid JSON/);
  });
  it("honours the environment override", () => {
    expect(favouritesPath({ CLAUDE_OPENCODE_FAVOURITES: "/tmp/x.json" } as NodeJS.ProcessEnv)).toBe(
      path.resolve("/tmp/x.json"),
    );
    expect(favouritesPath({ XDG_CONFIG_HOME: "/cfg" } as NodeJS.ProcessEnv)).toBe(
      path.join("/cfg", "claude-opencode-mcp", "favourites.json"),
    );
  });
});

describe("routing", () => {
  it("routes an omitted model to the first favourite", () => {
    const out = routeModel({
      favourites: [FAV, SECOND],
      fallback: SECOND,
      listed: LISTED,
      state: state(),
    });
    expect(out).toEqual({ model: FAV, source: "favourite", note: null });
  });

  it("falls through to the next favourite on a quota error before any non-favourite", () => {
    const s = state();
    s.record(FAV, false, QUOTA);
    const out = routeModel({
      favourites: [FAV, SECOND],
      fallback: "openai/gpt-6-luna",
      listed: LISTED,
      state: s,
    });
    expect(out.model).toBe(SECOND);
    expect(out.source).toBe("favourite");
    expect(out.note).toContain(`${FAV} (cooling)`);
  });

  it("uses a non-favourite only when every favourite is unhealthy, and says so", () => {
    const s = state();
    s.record(FAV, false, QUOTA);
    s.record(SECOND, false, "HTTP 403 forbidden: model disabled");
    const out = routeModel({
      favourites: [FAV, SECOND],
      fallback: SECOND,
      listed: LISTED,
      state: s,
    });
    expect(out.source).toBe("fallback");
    expect(out.model).toBe("open-design/deepseek-v4.1-flash");
    expect(out.note).toMatch(/every favourite is unhealthy/);
    expect(out.note).toContain("using non-favourite open-design/deepseek-v4.1-flash");
  });

  it("skips favourites that are blocked or not listed", () => {
    const s = state();
    s.setPrefs({ blocked_models: [FAV] });
    const out = routeModel({
      favourites: ["openai/missing-model", FAV, SECOND],
      fallback: SECOND,
      listed: LISTED,
      state: s,
    });
    expect(out.model).toBe(SECOND);
    expect(out.note).toContain("openai/missing-model (not listed)");
  });

  it("keeps the legacy preference order when no favourites are configured", () => {
    const out = routeModel({ favourites: [], fallback: SECOND, listed: LISTED, state: state() });
    expect(out.model).toBe(SECOND);
    expect(out.source).toBe("fallback");
  });

  it("treats an explicit selector as given and routes an unlisted one with a note", () => {
    const s = state();
    s.record("commandcode/deepseek/deepseek-v4.1-flash", false, QUOTA);
    expect(
      chooseModel({
        selector: "deepseek@commandcode",
        favourites: [FAV],
        fallback: SECOND,
        listed: LISTED,
        state: s,
      }),
    ).toMatchObject({
      model: FAV,
      source: "explicit",
      note: null,
    });
    const routed = chooseModel({
      selector: "no-such-model",
      favourites: [FAV],
      fallback: SECOND,
      listed: LISTED,
      state: state(),
    });
    expect(routed.model).toBe(FAV);
    expect(routed.note).toMatch(/requested model no-such-model is not listed; fell back to /);
  });

  it("rejects a provider with no model part", () => {
    expect(() =>
      chooseModel({
        provider: "commandcode",
        favourites: [FAV],
        fallback: SECOND,
        listed: LISTED,
        state: state(),
      }),
    ).toThrow(/needs a model name/);
  });

  it("routes by favourite when the model list is unavailable", () => {
    const out = routeModel({ favourites: [FAV], fallback: SECOND, listed: null, state: state() });
    expect(out).toEqual({ model: FAV, source: "favourite", note: null });
  });

  it("builds two separated catalog lists with providers on every name", () => {
    const catalog = buildCatalog({
      favouritesFile: "/x/favourites.json",
      favourites: [FAV],
      fallback: SECOND,
      listed: LISTED,
      state: state(),
    });
    expect(catalog.favourites).toEqual([
      expect.objectContaining({
        rank: 1,
        id: FAV,
        provider: "commandcode",
        model: "deepseek/deepseek-v4.1-flash",
        healthy: true,
      }),
    ]);
    const providers = catalog.other.map((group) => group.provider);
    expect(providers).toEqual(["open-design", "openai", "opencode", "opencode-go"]);
    expect(catalog.other.flatMap((group) => group.models).map((m) => m.id)).not.toContain(FAV);
    expect(
      catalog.other.every((group) => group.models.every((m) => m.provider === group.provider)),
    ).toBe(true);
  });
});

describe("failure classification for routing", () => {
  it("classifies 402 as quota and 403 as model_disabled_403", () => {
    expect(classifyFailure(QUOTA).kind).toBe("quota");
    expect(classifyFailure("status 403 forbidden").kind).toBe("model_disabled_403");
  });
});
