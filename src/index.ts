#!/usr/bin/env node
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Command } from "commander";
import { runInit } from "./cli/init.js";
import { DEFAULT_CONFIG, loadConfig } from "./config/config.js";
import { runEventsCommand } from "./events/follow.js";
import { createMcpServer, SERVER_VERSION } from "./mcp/server.js";
import { OpenCodeManager } from "./opencode/manager.js";
import { SessionRegistry } from "./opencode/sessions.js";
import { RunManager } from "./runs/manager.js";
import { resolveRunSettings } from "./runs/settings.js";
import { RunStore } from "./runs/store.js";
import { createLogger, defaultLogFile, stateDirectory } from "./util/logger.js";

async function runServer(): Promise<void> {
  const logger = createLogger({ file: defaultLogFile() });
  const env = process.env;
  const stateDir = stateDirectory();

  // A broken configuration file must not stop the server answering: defaults apply, and the
  // error is logged (and shown by whoami) instead of the MCP host seeing "Connection closed".
  let globalConfig: Awaited<ReturnType<typeof loadConfig>>["config"];
  try {
    globalConfig = (await loadConfig({ env })).config;
  } catch (error) {
    logger.error("failed to load configuration; using defaults", {
      error: error instanceof Error ? error.message : String(error),
    });
    globalConfig = DEFAULT_CONFIG;
  }

  const registry = new SessionRegistry(path.join(stateDir, "sessions.json"), logger);
  const manager = new OpenCodeManager({ logger, env });
  const runSettings = resolveRunSettings(globalConfig, env);
  const runs = new RunManager({
    store: new RunStore(runSettings.runsDir),
    settings: runSettings,
    logger,
  });
  // Reap runs left behind by a previous server (crash, kill -9) before accepting work.
  try {
    runs.start();
  } catch (error) {
    logger.error("run reaper not started", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const server = createMcpServer({
    logger,
    manager,
    registry,
    globalConfig,
    env,
    stateDir,
    runs,
    runSettings,
  });

  let shuttingDown = false;
  const shutdown = async (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { reason });
    try {
      await server.close();
    } catch {
      // ignore
    }
    try {
      await runs.shutdown();
      await manager.stopAll();
    } catch {
      // ignore
    }
    logger.info("shutdown complete");
    setImmediate(() => process.exit(0));
  };

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("claude-opencode-mcp started", {
    pid: process.pid,
    cwd: process.cwd(),
    state_dir: stateDir,
  });

  server.server.onclose = () => {
    void shutdown("transport closed");
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // The MCP host closing stdin means the session is over; do not leave runs behind.
  process.stdin.once("end", () => void shutdown("stdin closed"));
  // Never orphan an OpenCode child, even if we exit through an unexpected path.
  process.on("exit", () => {
    runs.killAllSync();
    manager.killAllSync();
  });

  // OpenCode servers start on first use (prepareRun), never at launch: a session that delegates
  // nothing spawns no server. opencode.autoStart keeps its meaning of "start on first use".
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("claude-opencode-mcp")
    .description(
      "MCP bridge that lets Claude Code delegate tasks to OpenCode agents (DeepSeek by default) in the same workspace.",
    )
    .version(SERVER_VERSION, "-v, --version", "print the bridge version")
    .action(async () => {
      await runServer();
    });

  program
    .command("init")
    .description("initialize optional project-local configuration and validate the environment")
    .option("--dir <path>", "project directory (defaults to the current directory)")
    .option("--force", "overwrite existing generated files")
    .option("--write-mcp", "create or update .mcp.json in the project")
    .action(async (options: { dir?: string; force?: boolean; writeMcp?: boolean }) => {
      const code = await runInit({
        ...(options.dir ? { dir: options.dir } : {}),
        ...(options.force ? { force: true } : {}),
        ...(options.writeMcp ? { writeMcp: true } : {}),
      });
      process.exitCode = code;
    });

  program
    .command("events")
    .description(
      "follow one pool (--pool) or run (--run): one line per event (no heartbeat unless OPENCODE_MCP_EVENTS_HEARTBEAT_MS is set), exits when it finishes",
    )
    .option("--pool <id>", "pool id to follow")
    .option("--run <id>", "run id to follow")
    .option("--runs-dir <dir>", "runs directory (default: the configured runs directory)")
    .action(async (options: { pool?: string; run?: string; runsDir?: string }) => {
      const env = process.env;
      const runsDir =
        options.runsDir ?? resolveRunSettings((await loadConfig({ env })).config, env).runsDir;
      const controller = new AbortController();
      process.once("SIGINT", () => controller.abort());
      process.once("SIGTERM", () => controller.abort());
      process.exitCode = await runEventsCommand({
        ...(options.pool ? { pool: options.pool } : {}),
        ...(options.run ? { run: options.run } : {}),
        runsDir,
        signal: controller.signal,
      });
    });

  program
    .command("serve")
    .description("run the MCP stdio server (default command)")
    .action(async () => {
      await runServer();
    });

  await program.parseAsync(process.argv);
}

main().catch((error) => {
  process.stderr.write(
    `claude-opencode-mcp fatal error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
