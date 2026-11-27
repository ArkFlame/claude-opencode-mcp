import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prepareRun } from "../../opencode/setup.js";
import { favouritesPath, readFavourites } from "../../runs/favourites.js";
import { listModels } from "../../runs/models.js";
import { chooseModel } from "../../runs/routing.js";
import { SELECTOR_SYNTAX } from "../../runs/selector.js";
import { requestId } from "../../util/text.js";
import type { AppContext } from "../execute.js";
import { createDelegatedSession, defaultSessionTitle } from "../session-utils.js";
import { errorResult, jsonResult } from "../tool-utils.js";

export function registerCreateSession(server: McpServer, ctx: AppContext): void {
  server.registerTool(
    "create_session",
    {
      title: "Create a persistent OpenCode agent session",
      description:
        "Create a persistent delegation session in a workspace without running a task yet. Follow up with send_message to keep the agent's context between calls.",
      inputSchema: {
        cwd: z.string().min(1).max(4_096).describe("Workspace directory for the session."),
        agent: z
          .string()
          .max(200)
          .optional()
          .describe("Agent to use (default: deepseek-researcher). See list_agents."),
        model: z
          .string()
          .max(200)
          .optional()
          .describe(
            `Model selector. Omit it to use the first healthy favourite (see list_models). ${SELECTOR_SYNTAX}`,
          ),
        provider: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe("Provider for a partial model name, e.g. commandcode with model deepseek."),
        title: z.string().max(500).optional().describe("Human-readable session title."),
        allow_edits: z
          .boolean()
          .optional()
          .describe("Grant (true) or revoke (false) file edits for this session."),
        allow_bash: z
          .boolean()
          .optional()
          .describe("Grant (true) or revoke (false) shell commands for this session."),
      },
      annotations: { openWorldHint: true },
    },
    async (args: {
      cwd: string;
      agent?: string;
      model?: string;
      provider?: string;
      title?: string;
      allow_edits?: boolean;
      allow_bash?: boolean;
    }) => {
      const rid = requestId();
      try {
        const prefs = ctx.runs.models.prefs();
        const choice = chooseModel({
          selector: args.model ?? null,
          provider: args.provider,
          listed: await listModels(ctx.runSettings.binary),
          favourites: readFavourites(favouritesPath(ctx.env)),
          fallback: prefs.default_model ?? ctx.runSettings.model,
          state: ctx.runs.models,
        });
        const prepared = await prepareRun(ctx, {
          cwd: args.cwd,
          agent: args.agent,
          model: choice.model,
          ...(args.allow_edits !== undefined ? { allowEdits: args.allow_edits } : {}),
          ...(args.allow_bash !== undefined ? { allowBash: args.allow_bash } : {}),
        });
        const session = await createDelegatedSession(
          ctx,
          prepared,
          args.title ?? defaultSessionTitle(prepared.baseAgentName, "session"),
        );
        return jsonResult({
          session_id: session.id,
          cwd: session.cwd,
          agent: session.agent,
          model: session.model,
          model_note: choice.note,
          title: session.title,
          status: session.status,
          can_edit: session.canEdit ?? prepared.capabilities.canEdit,
          can_run_bash: session.canRunBash ?? prepared.capabilities.canRunBash,
          created_at: session.createdAt,
        });
      } catch (error) {
        ctx.logger.error("create_session failed", {
          request_id: rid,
          error: error instanceof Error ? error.message : String(error),
        });
        return errorResult(error, rid);
      }
    },
  );
}
