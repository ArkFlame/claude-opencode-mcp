import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../../errors.js";
import { favouritesPath, readFavourites, writeFavourites } from "../../runs/favourites.js";
import { listModels } from "../../runs/models.js";
import { liveCatalog } from "../../runs/routing.js";
import { resolveModelSelector, SELECTOR_SYNTAX } from "../../runs/selector.js";
import type { AppContext } from "../execute.js";
import { errorResult, jsonResult } from "../tool-utils.js";

const MAX_FAVOURITES = 50;
const selector = z.string().min(1).max(200);

function notListed(input: string): BridgeError {
  return new BridgeError("INVALID_ARGUMENT", `Not a listed model: ${input}. See list_models.`, {
    details: { model: input },
  });
}

export function registerFavouriteTools(server: McpServer, ctx: AppContext): void {
  const state = ctx.runs.models;
  const binary = ctx.runSettings.binary;
  const fallback = ctx.runSettings.model;
  const guard = (fn: () => Promise<unknown>) =>
    fn().then(jsonResult, (error: unknown) => errorResult(error));
  const view = (refresh = false) =>
    liveCatalog({ env: ctx.env, binary, state, fallback, refresh }).then((catalog) => ({
      favourites_file: catalog.favourites_file,
      available: catalog.available,
      favourites: catalog.favourites,
      next_default: catalog.next_default,
      syntax: SELECTOR_SYNTAX,
    }));

  server.registerTool(
    "get_favourites",
    {
      title: "Get favourite models",
      description: `Favourite provider/model ids in priority order (file: CLAUDE_OPENCODE_FAVOURITES, default ~/.config/claude-opencode-mcp/favourites.json). A call that omits \`model\` goes to the first healthy favourite. ${SELECTOR_SYNTAX}`,
      inputSchema: { refresh: z.boolean().optional().describe("Bypass the model-list cache.") },
      annotations: { readOnlyHint: true },
    },
    async (args) => guard(() => view(args.refresh === true)),
  );

  server.registerTool(
    "set_favourites",
    {
      title: "Replace favourite models",
      description: `Replace the whole favourites list (priority order, first = preferred). Each entry is resolved to one listed model; ambiguous or unlisted entries are rejected and nothing is written. ${SELECTOR_SYNTAX}`,
      inputSchema: {
        favourites: z
          .array(selector)
          .max(MAX_FAVOURITES)
          .describe("Selectors in priority order. An empty list clears favourites."),
      },
    },
    async (args) =>
      guard(async () => {
        const listed = await listModels(binary);
        const ids = args.favourites.map((input) => {
          const hit = resolveModelSelector(input, { listed });
          if (!hit) throw notListed(input);
          return hit.id;
        });
        writeFavourites(favouritesPath(ctx.env), ids);
        return view();
      }),
  );

  server.registerTool(
    "add_favourite",
    {
      title: "Add a favourite model",
      description: `Add one model to the favourites (moves it when already present). position is 1-based (1 = first choice); default is last. ${SELECTOR_SYNTAX}`,
      inputSchema: {
        model: selector,
        provider: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Provider for a partial model name, e.g. commandcode."),
        position: z.number().int().min(1).max(MAX_FAVOURITES).optional(),
      },
    },
    async (args) =>
      guard(async () => {
        const file = favouritesPath(ctx.env);
        const listed = await listModels(binary);
        const hit = resolveModelSelector(args.model, { provider: args.provider, listed });
        if (!hit)
          throw notListed(args.provider ? `${args.model} (provider ${args.provider})` : args.model);
        const current = readFavourites(file).filter((id) => id !== hit.id);
        const index = Math.min(args.position ? args.position - 1 : current.length, current.length);
        current.splice(index, 0, hit.id);
        writeFavourites(file, current);
        return view();
      }),
  );

  server.registerTool(
    "remove_favourite",
    {
      title: "Remove a favourite model",
      description: `Remove one model from the favourites. Works for favourites that are no longer listed too. ${SELECTOR_SYNTAX}`,
      inputSchema: {
        model: selector,
        provider: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Provider for a partial model name."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      guard(async () => {
        const file = favouritesPath(ctx.env);
        const current = readFavourites(file);
        const listed = await listModels(binary);
        const universe = [...new Set([...(listed ?? []), ...current])];
        const hit = resolveModelSelector(args.model, { provider: args.provider, listed: universe });
        if (!hit || !current.includes(hit.id)) {
          throw new BridgeError("INVALID_ARGUMENT", `Not in favourites: ${args.model}`, {
            details: { model: args.model, favourites: current },
          });
        }
        writeFavourites(
          file,
          current.filter((id) => id !== hit.id),
        );
        return view();
      }),
  );
}
