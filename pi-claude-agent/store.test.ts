import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeSessionFiles, fileRecords, type StoredRecord } from "./src/store.ts";

const temporary: string[] = [];
const directory = (prefix: string) => { const path = mkdtempSync(join(tmpdir(), prefix)); temporary.push(path); return path; };
afterEach(() => { vi.unstubAllEnvs(); for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
const record = (id: string): StoredRecord => ({ claudeSessionID: id, history: [{ hash: "h", claudeMessageID: "m" }], configDir: "", cwd: "/project" });

describe("Claude Agent session records", () => {
  it("round-trips records and ignores unreadable or malformed files", async () => {
    const root = directory("pi-claude-records-");
    const store = fileRecords(root);
    expect(await store.get("pi/session:1")).toBeUndefined();
    await store.set("pi/session:1", record("a"));
    expect(await store.get("pi/session:1")).toEqual(record("a"));
    expect(readdirSync(root).filter((name) => !name.endsWith(".json"))).toEqual([]);
    for (const name of readdirSync(root)) writeFileSync(join(root, name), "{\"claudeSessionID\":1}");
    expect(await store.get("pi/session:1")).toBeUndefined();
  });

  it("prunes only records unused for the maximum age, after deleting their sessions", async () => {
    const root = directory("pi-claude-records-");
    const store = fileRecords(root);
    await store.set("old", record("old-session"));
    const [oldFile] = readdirSync(root);
    await store.set("new", record("new-session"));
    const past = new Date(Date.now() - 31 * 24 * 60 * 60_000);
    utimesSync(join(root, oldFile!), past, past);
    const removed: string[] = [];
    await store.prune(30 * 24 * 60 * 60_000, async (stored) => { removed.push(stored.claudeSessionID); });
    expect(removed).toEqual(["old-session"]);
    expect(await store.get("old")).toBeUndefined();
    expect(await store.get("new")).toBeDefined();
    // A session that cannot be deleted keeps its record for a later pass.
    utimesSync(join(root, readdirSync(root)[0]!), past, past);
    await store.prune(30 * 24 * 60 * 60_000, async () => { throw new Error("busy"); });
    expect(await store.get("new")).toBeDefined();
  });
});

describe("Claude Code session files through the real SDK helpers (no network or login)", () => {
  it("finds, forks with verification, and deletes a saved session", async () => {
    const config = directory("pi-claude-config-");
    const cwd = directory("pi-claude-project-");
    vi.stubEnv("CLAUDE_CONFIG_DIR", config);
    const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    const id = randomUUID();
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const base = { isSidechain: false, userType: "external", cwd, sessionId: id, version: "2.1.346", timestamp: new Date().toISOString() };
    const lines = [
      { ...base, parentUuid: null, type: "user", uuid: ids[0], message: { role: "user", content: "one" } },
      { ...base, parentUuid: ids[0], type: "assistant", uuid: ids[1], message: { role: "assistant", id: "m1", content: [{ type: "text", text: "a1" }] } },
      { ...base, parentUuid: ids[1], type: "user", uuid: ids[2], message: { role: "user", content: "two" } },
      { ...base, parentUuid: ids[2], type: "assistant", uuid: ids[3], message: { role: "assistant", id: "m2", content: [{ type: "text", text: "a2" }] } },
    ];
    writeFileSync(join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    const files = claudeSessionFiles();
    expect(await files.exists(id, cwd)).toBe(true);
    expect(await files.exists(randomUUID(), cwd)).toBe(false);
    expect(await files.fork(id, randomUUID(), cwd)).toBeUndefined();
    const fork = (await files.fork(id, ids[1]!, cwd))!;
    expect(fork.sessionID).not.toBe(id);
    expect([...fork.messages.keys()]).toEqual(ids.slice(0, 2));
    expect(await files.exists(fork.sessionID, cwd)).toBe(true);
    await files.remove(fork.sessionID, cwd);
    expect(await files.exists(fork.sessionID, cwd)).toBe(false);
    expect(await files.exists(id, cwd)).toBe(true);
  }, 15_000);
});
