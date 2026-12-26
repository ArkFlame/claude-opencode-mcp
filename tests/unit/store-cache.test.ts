import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type RunRecord, RunStore } from "../../src/runs/store.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cop-store-cache-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function record(id: string, status: RunRecord["status"], created: number): RunRecord {
  return {
    id,
    name: id,
    status,
    cwd: "/project",
    branch: null,
    agent: null,
    model: "provider/model",
    model_note: null,
    allow_shared_cwd: false,
    attempts: 1,
    owner_pid: 1,
    pid: null,
    pgid: null,
    created,
    started: null,
    finished: null,
    last_activity: created,
    exit_code: null,
    signal: null,
    final_text: null,
    final_truncated: false,
    last_line: null,
    error: null,
    prompt_file: "/tmp/p",
    log_file: "/tmp/l",
  };
}

// The cache only trusts a file older than the racy window, so tests that expect a cache hit wait it out.
const RACY_WAIT_MS = 2_100;

const statusOf = (store: RunStore, id: string) =>
  store.list().find((entry) => entry.id === id)?.status;

describe("RunStore cache", () => {
  it("returns the same records as a fresh parse, newest first, as copies", () => {
    const dir = tempDir();
    const store = new RunStore(dir);
    store.save(record("run-1", "running", 1));
    store.save(record("run-2", "done", 2));

    const first = store.list();
    expect(first.map((entry) => entry.id)).toEqual(["run-2", "run-1"]);
    expect(first[0]).toEqual(store.get("run-2"));

    first[0]!.status = "failed";
    expect(statusOf(store, "run-2")).toBe("done");
  });

  it("sees a same-size in-place rewrite made within the same timestamp tick", () => {
    const dir = tempDir();
    const store = new RunStore(dir);
    store.save(record("run-1", "running", 1));
    expect(statusOf(store, "run-1")).toBe("running");

    // Same byte length as "running", written straight after the first read.
    const file = path.join(dir, "run-1.json");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"running"', '"aborted"'));
    expect(statusOf(store, "run-1")).toBe("aborted");
    expect(store.readCached("run-1")?.status).toBe("aborted");
  });

  it("sees a rewrite by another store instance once the record has settled into the cache", async () => {
    const dir = tempDir();
    const reader = new RunStore(dir);
    new RunStore(dir).save(record("run-1", "running", 1));
    await new Promise((resolve) => setTimeout(resolve, RACY_WAIT_MS));
    expect(statusOf(reader, "run-1")).toBe("running");

    // A separate process writes through rename: new inode, same size.
    new RunStore(dir).save(record("run-1", "aborted", 1));
    expect(statusOf(reader, "run-1")).toBe("aborted");

    // An in-place rewrite that restores the old mtime still moves ctime, so it is seen too.
    const file = path.join(dir, "run-1.json");
    const before = fs.statSync(file);
    await new Promise((resolve) => setTimeout(resolve, RACY_WAIT_MS));
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"aborted"', '"timeout"'));
    fs.utimesSync(file, before.atime, before.mtime);
    expect(statusOf(reader, "run-1")).toBe("timeout");
  });

  it("evicts deleted records and reports missing or invalid ids as absent", async () => {
    const dir = tempDir();
    const store = new RunStore(dir);
    store.save(record("run-1", "done", 1));
    store.save(record("run-2", "done", 2));
    await new Promise((resolve) => setTimeout(resolve, RACY_WAIT_MS));
    expect(store.list()).toHaveLength(2);

    fs.unlinkSync(path.join(dir, "run-1.json"));
    expect(store.list().map((entry) => entry.id)).toEqual(["run-2"]);
    expect(store.readCached("run-1")).toBeNull();
    expect(store.readCached("Bad_ID")).toBeNull();
  });

  it("ignores a file that stops being a valid record", () => {
    const dir = tempDir();
    const store = new RunStore(dir);
    store.save(record("run-1", "done", 1));
    fs.writeFileSync(path.join(dir, "run-1.json"), "{not json");
    expect(store.list()).toEqual([]);
  });
});
