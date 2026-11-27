import fs from "node:fs";
import path from "node:path";
import { globalConfigDir } from "../config/config.js";
import { BridgeError } from "../errors.js";
import { assertModelId } from "./names.js";

export const FAVOURITES_FILE = "favourites.json";

/** CLAUDE_OPENCODE_FAVOURITES overrides the file; otherwise ~/.config/claude-opencode-mcp/favourites.json. */
export function favouritesPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CLAUDE_OPENCODE_FAVOURITES?.trim();
  if (override) return path.resolve(override);
  return path.join(globalConfigDir(env), FAVOURITES_FILE);
}

/** Validate full provider/model ids and drop duplicates, keeping the first occurrence. */
export function normaliseFavourites(ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of ids) {
    const id = assertModelId(raw.trim());
    if (!id.includes("/") || id.endsWith("/") || id.startsWith("/")) {
      throw new BridgeError("INVALID_ARGUMENT", `Favourite must be a provider/model id: ${raw}`, {
        details: { favourite: raw },
      });
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Ordered favourites. A missing file means none. Accepts `{ "favourites": [...] }` or a bare array. */
export function readFavourites(file: string = favouritesPath()): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new BridgeError("CONFIG_INVALID", `Could not read favourites file ${file}`, {
      details: { file },
      cause: error,
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new BridgeError("CONFIG_INVALID", `Favourites file is not valid JSON: ${file}`, {
      details: { file },
      cause: error,
    });
  }
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? (raw as { favourites?: unknown }).favourites
      : undefined;
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) {
    throw new BridgeError(
      "CONFIG_INVALID",
      `Favourites file must hold a list of model ids: ${file}`,
      {
        details: { file },
      },
    );
  }
  try {
    return normaliseFavourites(list as string[]);
  } catch (error) {
    throw new BridgeError("CONFIG_INVALID", `Invalid favourite in ${file}`, {
      details: { file },
      cause: error,
    });
  }
}

/** Atomic write (temp file + rename), so a concurrent reader never sees a partial list. */
export function writeFavourites(file: string, ids: readonly string[]): string[] {
  const list = normaliseFavourites(ids);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, favourites: list }, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
  return list;
}
