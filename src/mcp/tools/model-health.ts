import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { slotsView } from "../../runs/manager.js";
import type { AppContext } from "../execute.js";
import { errorResult, jsonResult } from "../tool-utils.js";

export function registerModelHealthTools(server: McpServer, ctx: AppContext): void {
  const model = z.string().min(1).max(200);
  const cap = z.number().int().min(1).max(64);
  const state = ctx.runs.models;
  const guard = (fn: () => unknown) => {
    try {
      return jsonResult(fn());
    } catch (error) {
      return errorResult(error);
    }
  };
  server.registerTool(
    "model_health",
    {
      description: "List persisted per-model health and preferences. Compact by default.",
      inputSchema: { model: model.optional(), compact: z.boolean().optional() },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      guard(() => ({
        models: Object.entries(state.ledger())
          .filter(([id]) => !args.model || id === args.model)
          .map(([id, health]) =>
            args.compact === false
              ? { model: id, ...health }
              : {
                  model: id,
                  consecutive_failures: health.consecutive_failures,
                  total_failures: health.total_failures,
                  last_failure_kind: health.last_failure_kind,
                  last_failure_excerpt: health.last_failure_excerpt,
                  cooldown_until: health.cooldown_until,
                  usage_block: health.usage_block ?? null,
                },
          ),
        prefs: state.prefs(),
      })),
  );
  server.registerTool(
    "set_model_prefs",
    {
      description:
        "Persist a partial preference update. max_parallel maps model ids to caps (replaces the map). Blocked models are never selected.",
      inputSchema: {
        preferred_models: z.array(model).max(200).optional(),
        blocked_models: z.array(model).max(200).optional(),
        max_parallel: z.record(model, cap).optional(),
        default_model: model.nullable().optional(),
      },
    },
    async (args) =>
      guard(() =>
        ctx.runs.setModelPrefs({
          ...(args.preferred_models !== undefined
            ? { preferred_models: args.preferred_models }
            : {}),
          ...(args.blocked_models !== undefined ? { blocked_models: args.blocked_models } : {}),
          ...(args.max_parallel !== undefined ? { max_parallel: args.max_parallel } : {}),
          ...(args.default_model !== undefined ? { default_model: args.default_model } : {}),
        }),
      ),
  );
  server.registerTool(
    "clear_model_health",
    {
      description:
        "Clear health and cooldown for one model, or all models when omitted. Preferences are preserved.",
      inputSchema: { model: model.optional() },
      annotations: { destructiveHint: true },
    },
    async (args) =>
      guard(() => {
        state.clear(args.model);
        return { cleared: args.model ?? "all" };
      }),
  );
  server.registerTool(
    "set_max_parallel",
    {
      description:
        "Persist and change the global delegate/pool slot ceiling at runtime. Existing workers are not killed.",
      inputSchema: { max_parallel: cap },
    },
    async (args) =>
      guard(() => {
        ctx.runs.setMaxParallel(args.max_parallel);
        return {
          slots: slotsView(ctx.runs.reconcile(), ctx.runs.queuedCount(), {
            maxParallel: ctx.runs.maxParallel,
            maxParallelSource: "prefs",
          }),
        };
      }),
  );
}
