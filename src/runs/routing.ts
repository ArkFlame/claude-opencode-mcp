import { BridgeError } from "../errors.js";
import { favouritesPath, readFavourites } from "./favourites.js";
import type { ModelState } from "./health.js";
import { listModels } from "./models.js";
import { modelEntries, resolveModelSelector, splitModelId } from "./selector.js";

export type RouteSource = "explicit" | "favourite" | "fallback";

export interface RouteOutcome {
  model: string;
  source: RouteSource;
  /** Explains every skip, fall-through or unverified choice. Null when nothing special happened. */
  note: string | null;
}

export interface RouteInput {
  /** Favourites in priority order (full ids). Empty means: no favourites configured. */
  favourites: readonly string[];
  /** Non-favourite default: prefs.default_model, else the configured run model. */
  fallback: string;
  /** Models from `opencode models`, or null when the list is unavailable. */
  listed: readonly string[] | null;
  state: ModelState;
  now?: number;
}

/**
 * Pick the model for a call that did not name one.
 * 1. First favourite that is listed, not blocked and not cooling (quota/403/429/401 failures cool for 30 min).
 * 2. Only when every favourite is unhealthy: a non-favourite, and the note says so.
 * With no favourites at all, the legacy preference order (preferred_models, default_model, listed) applies.
 */
export function routeModel(input: RouteInput): RouteOutcome {
  const now = input.now ?? Date.now();
  const prefs = input.state.prefs();
  const blocked = new Set(prefs.blocked_models);
  const listed = input.listed ? new Set(input.listed) : null;
  const favourites = input.favourites.length > 0 ? [...input.favourites] : prefs.preferred_models;

  if (favourites.length === 0) {
    const picked = input.state.select(input.fallback, input.listed ? [...input.listed] : null, now);
    return { model: picked.model, source: "fallback", note: picked.note };
  }

  const skipped: string[] = [];
  for (const id of favourites) {
    if (blocked.has(id)) continue;
    if (listed && !listed.has(id)) {
      skipped.push(`${id} (not listed)`);
      continue;
    }
    if (input.state.cooling(id, now)) {
      skipped.push(`${id} (cooling)`);
      continue;
    }
    return {
      model: id,
      source: "favourite",
      note:
        skipped.length > 0
          ? `skipped unhealthy favourite${skipped.length > 1 ? "s" : ""} ${skipped.join(", ")}; using favourite ${id}`
          : null,
    };
  }

  const favouriteSet = new Set(favourites);
  const others = [...new Set([input.fallback, ...(input.listed ?? [])])].filter(
    (id) => !favouriteSet.has(id) && !blocked.has(id) && (!listed || listed.has(id)),
  );
  const why = `every favourite is unhealthy (${skipped.join(", ") || "none usable"})`;
  const pick = others.find((id) => !input.state.cooling(id, now));
  if (pick) {
    return {
      model: pick,
      source: "fallback",
      note: `${why}; using non-favourite ${pick}`,
    };
  }
  const anyFavourite = favourites.find((id) => !blocked.has(id) && (!listed || listed.has(id)));
  const last = anyFavourite ?? others[0];
  if (last) {
    return {
      model: last,
      source: anyFavourite ? "favourite" : "fallback",
      note: `${why}; every model is cooling; using ${last} anyway`,
    };
  }
  throw new BridgeError("MODEL_NOT_AVAILABLE", "No unblocked models are available for routing.", {
    details: { favourites, skipped },
  });
}

/**
 * Resolve a caller's model input. An omitted (or "auto") selector routes through favourites.
 * A selector that matches exactly one listed model is used as given. A provider without a model is rejected.
 * A selector that matches nothing is routed with a note (legacy: unknown models fell back to the default).
 */
export function chooseModel(
  input: RouteInput & {
    selector?: string | null | undefined;
    provider?: string | null | undefined;
  },
): RouteOutcome {
  const selector = input.selector?.trim() || null;
  const provider = input.provider?.trim() || null;
  if (!selector || selector === "auto") {
    if (provider) {
      throw new BridgeError(
        "INVALID_ARGUMENT",
        `provider ${provider} needs a model name, for example model "deepseek" with provider "${provider}".`,
        { details: { provider } },
      );
    }
    return routeModel(input);
  }
  const hit = resolveModelSelector(selector, {
    provider,
    listed: input.listed ? [...input.listed] : null,
  });
  if (hit) {
    return {
      model: hit.id,
      source: "explicit",
      note: hit.verified ? null : "model list unavailable; used as given",
    };
  }
  if (provider) {
    const providerModels = modelEntries(input.listed ?? []).filter((e) => e.provider === provider);
    throw new BridgeError(
      "INVALID_ARGUMENT",
      `No ${provider} model matches "${selector}". Models for ${provider}: ${providerModels.map((e) => e.model).join(", ")}`,
      { details: { selector, provider, candidates: providerModels.map((e) => e.id) } },
    );
  }
  const routed = routeModel(input);
  const note = `requested model ${selector} is not listed; fell back to ${routed.model}`;
  return { ...routed, note: routed.note ? `${note} (${routed.note})` : note };
}

export interface CatalogEntry {
  rank: number;
  id: string;
  provider: string;
  model: string;
  listed: boolean | null;
  healthy: boolean;
  blocked: boolean;
  cooldown_until: string | null;
}

export interface ModelCatalog {
  favourites_file: string;
  /** False when `opencode models` could not be read. */
  available: boolean;
  /** Where a call that omits `model` goes right now. */
  next_default: { model: string; source: RouteSource; note: string | null } | null;
  favourites: CatalogEntry[];
  other: Array<{
    provider: string;
    models: Array<{ id: string; provider: string; model: string; healthy: boolean }>;
  }>;
}

/** Two separated lists: favourites in priority order, then every other listed model grouped by provider. */
export function buildCatalog(input: {
  favouritesFile: string;
  favourites: readonly string[];
  fallback: string;
  listed: readonly string[] | null;
  state: ModelState;
  now?: number;
}): ModelCatalog {
  const now = input.now ?? Date.now();
  const prefs = input.state.prefs();
  const ledger = input.state.ledger();
  const blocked = new Set(prefs.blocked_models);
  const listed = input.listed ? new Set(input.listed) : null;
  const healthy = (id: string) => !blocked.has(id) && !input.state.cooling(id, now);
  const favouriteSet = new Set(input.favourites);

  const favourites: CatalogEntry[] = input.favourites.map((id, index) => {
    const entry = splitModelId(id);
    return {
      rank: index + 1,
      id,
      provider: entry?.provider ?? "",
      model: entry?.model ?? id,
      listed: listed ? listed.has(id) : null,
      healthy: healthy(id) && (listed ? listed.has(id) : true),
      blocked: blocked.has(id),
      cooldown_until: ledger[id]?.cooldown_until ?? null,
    };
  });

  const byProvider = new Map<string, string[]>();
  for (const id of input.listed ?? []) {
    if (favouriteSet.has(id)) continue;
    const entry = splitModelId(id);
    if (!entry) continue;
    byProvider.set(entry.provider, [...(byProvider.get(entry.provider) ?? []), id]);
  }
  const other = [...byProvider.keys()].sort().map((provider) => ({
    provider,
    models: (byProvider.get(provider) ?? []).sort().map((id) => {
      const entry = splitModelId(id) as NonNullable<ReturnType<typeof splitModelId>>;
      return { id, provider: entry.provider, model: entry.model, healthy: healthy(id) };
    }),
  }));

  let nextDefault: ModelCatalog["next_default"] = null;
  try {
    const routed = routeModel({
      favourites: input.favourites,
      fallback: input.fallback,
      listed: input.listed,
      state: input.state,
      now,
    });
    nextDefault = { model: routed.model, source: routed.source, note: routed.note };
  } catch {
    nextDefault = null;
  }

  return {
    favourites_file: input.favouritesFile,
    available: input.listed !== null,
    next_default: nextDefault,
    favourites,
    other,
  };
}

/** Catalog for the live environment: reads the favourites file, `opencode models` and model health. */
export async function liveCatalog(input: {
  env: NodeJS.ProcessEnv;
  binary: string;
  state: ModelState;
  fallback: string;
  refresh?: boolean;
}): Promise<ModelCatalog> {
  const file = favouritesPath(input.env);
  const listed = await listModels(input.binary, { refresh: input.refresh === true });
  return buildCatalog({
    favouritesFile: file,
    favourites: readFavourites(file),
    fallback: input.state.prefs().default_model ?? input.fallback,
    listed,
    state: input.state,
  });
}
