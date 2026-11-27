import { BridgeError } from "../errors.js";

/** A model id from `opencode models`, split at the first slash: `provider/model`. */
export interface ModelEntry {
  id: string;
  provider: string;
  model: string;
}

export interface SelectorHit extends ModelEntry {
  /** False when the model list was unavailable and the full id was used as given. */
  verified: boolean;
}

/** Shown in tool descriptions. Keep in sync with resolveModelSelector. */
export const SELECTOR_SYNTAX = [
  "Model selectors (delegate_task, create_session, run_pool lanes, favourites tools):",
  "a full id `commandcode/deepseek/deepseek-v4.1-flash`;",
  "`model@provider` such as `deepseek@commandcode`;",
  "`provider/partial` such as `commandcode/deepseek`;",
  "or a partial model name with the `provider` argument (model `deepseek`, provider `commandcode`).",
  "Matching is case-insensitive. A selector that matches several models is an error that lists every candidate; nothing is guessed.",
].join(" ");

export function splitModelId(id: string): ModelEntry | null {
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) return null;
  return { id, provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

export function modelEntries(ids: readonly string[]): ModelEntry[] {
  return ids.flatMap((id) => {
    const entry = splitModelId(id);
    return entry ? [entry] : [];
  });
}

function hit(entry: ModelEntry, verified = true): SelectorHit {
  return { ...entry, verified };
}

function ambiguous(selector: string, candidates: string[]): never {
  throw new BridgeError(
    "INVALID_ARGUMENT",
    `Model selector "${selector}" matches ${candidates.length} models; use one exact id: ${candidates.join(", ")}`,
    { details: { selector, candidates } },
  );
}

/**
 * Resolve a selector to exactly one listed model.
 * Returns null when nothing matches (callers decide whether to route instead).
 * Throws with the candidate list when the selector is ambiguous or the provider is unknown.
 */
export function resolveModelSelector(
  selector: string,
  options: { provider?: string | null | undefined; listed: readonly string[] | null },
): SelectorHit | null {
  const raw = selector.trim();
  if (!raw) throw new BridgeError("INVALID_ARGUMENT", "Model selector is empty.");
  const listed = options.listed;
  let provider = options.provider?.trim() || null;
  let term = raw;

  const at = term.lastIndexOf("@");
  if (at > 0 && at < term.length - 1) {
    const suffix = term.slice(at + 1).trim();
    term = term.slice(0, at).trim();
    if (provider && provider !== suffix) {
      throw new BridgeError(
        "INVALID_ARGUMENT",
        `Model selector "${raw}" names provider ${suffix}, but the provider argument is ${provider}.`,
        { details: { selector: raw, provider, suffix } },
      );
    }
    provider = suffix;
  }
  if (provider && term.startsWith(`${provider}/`)) term = term.slice(provider.length + 1);

  if (listed === null) {
    if (!provider && raw.includes("/") && splitModelId(raw))
      return hit(splitModelId(raw) as ModelEntry, false);
    throw new BridgeError(
      "INVALID_ARGUMENT",
      "The model list is unavailable, so only a full provider/model id can be used.",
      { details: { selector: raw } },
    );
  }

  if (!provider && raw.includes("/")) {
    const exactId = listed.find((id) => id === raw);
    if (exactId) return hit(splitModelId(exactId) as ModelEntry);
    const seg = raw.slice(0, raw.indexOf("/"));
    if (listed.some((id) => id.startsWith(`${seg}/`))) {
      provider = seg;
      term = raw.slice(seg.length + 1);
    }
  }

  const entries = modelEntries(listed);
  if (provider && !entries.some((entry) => entry.provider === provider)) {
    const providers = [...new Set(entries.map((entry) => entry.provider))].sort();
    throw new BridgeError("INVALID_ARGUMENT", `Unknown provider "${provider}".`, {
      details: { selector: raw, providers },
    });
  }
  if (!term) throw new BridgeError("INVALID_ARGUMENT", `Give a model name for "${raw}".`);

  const pool = provider ? entries.filter((entry) => entry.provider === provider) : entries;
  const needle = term.toLowerCase();
  const partial = pool.filter(
    (entry) => entry.model.toLowerCase().includes(needle) || entry.id.toLowerCase() === needle,
  );
  if (partial.length === 0) return null;
  if (partial.length === 1 && partial[0]) return hit(partial[0]);
  const exact = partial.filter(
    (entry) => entry.model.toLowerCase() === needle || entry.id.toLowerCase() === needle,
  );
  const providersHit = new Set(partial.map((entry) => entry.provider));
  if (exact.length === 1 && exact[0] && providersHit.size === 1) return hit(exact[0]);
  return ambiguous(
    raw,
    partial.map((entry) => entry.id),
  );
}
