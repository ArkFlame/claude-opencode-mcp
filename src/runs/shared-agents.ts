import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Shared-backend support. `opencode run` without `--standalone` talks to the user's one
 * background service, which only knows agents from its own config. The bridge's permission
 * profiles are normally injected per run through OPENCODE_CONFIG_CONTENT, which a private
 * server honors but the shared service does not. Writing the same agents as markdown files in
 * the global agents directory makes the shared service serve them (it hot-loads that
 * directory), so a run reuses one backend instead of paying a private server's startup and
 * ~400 MB per task. Files are written only when their content changed.
 */

interface AgentEntry {
  description?: string;
  mode?: string;
  prompt?: string;
  permission?: unknown;
  temperature?: number;
}

/** Whether runs should attach to the shared service. CLAUDE_OPENCODE_STANDALONE=1 opts out. */
export function sharedBackendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CLAUDE_OPENCODE_STANDALONE !== "1";
}

export function globalAgentsDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
  return path.join(env.OPENCODE_CONFIG_DIR?.trim() || path.join(base, "opencode"), "agents");
}

/** Render one agent as OpenCode markdown. Frontmatter values are JSON, which is valid YAML. */
export function renderAgentMarkdown(entry: AgentEntry): string {
  const front: string[] = [];
  if (entry.description !== undefined)
    front.push(`description: ${JSON.stringify(entry.description)}`);
  front.push(`mode: ${entry.mode ?? "all"}`);
  if (entry.temperature !== undefined) front.push(`temperature: ${entry.temperature}`);
  if (entry.permission !== undefined) front.push(`permission: ${JSON.stringify(entry.permission)}`);
  return `---\n${front.join("\n")}\n---\n${entry.prompt ?? ""}\n`;
}

/**
 * Write every agent in a bridge `configContent` ({agent: {...}}) into the global agents
 * directory. Returns true when all agents are in place (the run can use the shared service).
 * Any failure returns false so the caller falls back to a private server.
 */
export function materializeSharedAgents(
  configContent: string,
  dir: string = globalAgentsDir(),
): boolean {
  try {
    const parsed = JSON.parse(configContent) as { agent?: Record<string, AgentEntry> };
    const agents = parsed.agent ?? {};
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, entry] of Object.entries(agents)) {
      if (!/^[A-Za-z0-9][\w.-]*$/.test(name)) return false;
      const target = path.join(dir, `${name}.md`);
      const next = renderAgentMarkdown(entry);
      let current: string | null = null;
      try {
        current = fs.readFileSync(target, "utf8");
      } catch {
        // missing file: written below
      }
      if (current !== next) fs.writeFileSync(target, next, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}
