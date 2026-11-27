import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildRunArgs } from "../../src/runs/manager.js";
import {
  materializeSharedAgents,
  renderAgentMarkdown,
  sharedBackendEnabled,
} from "../../src/runs/shared-agents.js";

const content = JSON.stringify({
  agent: {
    "deepseek-coder": {
      description: "coder",
      mode: "all",
      prompt: "You code.",
      permission: { edit: "allow", bash: "ask" },
      temperature: 0.1,
    },
    deepseek_coder__read: { description: "ro", mode: "all", prompt: "Read only." },
  },
});

describe("shared backend", () => {
  it("attaches to the shared service only when standalone is false", () => {
    const base = { model: "m", agent: null, title: "t", promptFile: "p" };
    expect(buildRunArgs(base)).toContain("--standalone");
    expect(buildRunArgs({ ...base, standalone: false })).not.toContain("--standalone");
  });

  it("honors the standalone opt-out", () => {
    expect(sharedBackendEnabled({})).toBe(true);
    expect(sharedBackendEnabled({ CLAUDE_OPENCODE_STANDALONE: "1" })).toBe(false);
  });

  it("renders frontmatter and prompt body", () => {
    const text = renderAgentMarkdown({ description: "d", prompt: "body", permission: { a: 1 } });
    expect(text).toBe('---\ndescription: "d"\nmode: all\npermission: {"a":1}\n---\nbody\n');
  });

  it("writes agents once and leaves unchanged files untouched", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-agents-"));
    expect(materializeSharedAgents(content, dir)).toBe(true);
    const file = path.join(dir, "deepseek-coder.md");
    const first = fs.statSync(file).mtimeMs;
    expect(fs.existsSync(path.join(dir, "deepseek_coder__read.md"))).toBe(true);
    expect(materializeSharedAgents(content, dir)).toBe(true);
    expect(fs.statSync(file).mtimeMs).toBe(first);
  });

  it("rejects unsafe names and bad JSON so the caller falls back", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-agents-"));
    expect(materializeSharedAgents(JSON.stringify({ agent: { "../x": {} } }), dir)).toBe(false);
    expect(materializeSharedAgents("not json", dir)).toBe(false);
  });
});
