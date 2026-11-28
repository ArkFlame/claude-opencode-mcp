import { describe, expect, it } from "vitest";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/server.js";
import { DELEGATE_TASK_DESCRIPTION } from "../../src/mcp/tools/delegate-task.js";

describe("server guidance", () => {
  it("stays short and names the no-polling notification path", () => {
    const words = SERVER_INSTRUCTIONS.split(/\s+/).filter(Boolean).length;
    expect(words).toBeLessThanOrEqual(350);
    expect(SERVER_INSTRUCTIONS).toContain("Monitor");
    expect(SERVER_INSTRUCTIONS).toContain("Never poll, sleep or loop");
    expect(SERVER_INSTRUCTIONS).toContain("get_diff");
    expect(SERVER_INSTRUCTIONS).toContain("run_pool");
    expect(SERVER_INSTRUCTIONS).toContain("create_session");
  });

  it("tells the caller what to do on launch", () => {
    expect(DELEGATE_TASK_DESCRIPTION).toContain("monitor.command");
    expect(DELEGATE_TASK_DESCRIPTION).toContain("acceptance criteria");
  });
});
