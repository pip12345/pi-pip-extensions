import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readSessionSnapshot, rewriteSession, SessionChangedError } from "../src/session-rewrite.ts";

const ORIGINAL = `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", id: "a", parentId: null })}\n`;
const NEXT_RECORDS = [{ type: "session" }];
const NEXT = `${JSON.stringify({ type: "session" })}\n`;

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(leafId: string | null = "a") {
  dir = mkdtempSync(join(tmpdir(), "pip-session-rewrite-"));
  const path = join(dir, "session.jsonl");
  const backupDir = join(dir, "backups");
  writeFileSync(path, ORIGINAL);
  return { path, backupDir, snapshot: readSessionSnapshot(path, leafId) };
}

function ctx(leafId: string | null, switchSession: (path: string, options: any) => Promise<unknown>) {
  return { sessionManager: { getLeafId: () => leafId }, switchSession };
}

const bindReplacement = async (_path: string, options: any) => { await options.withSession({}); return { cancelled: false }; };

describe("rewriteSession", () => {
  it("writes, backs up the bytes it read, and switches", async () => {
    const { path, backupDir, snapshot } = setup();
    const { backup } = await rewriteSession(ctx("a", bindReplacement), snapshot, NEXT_RECORDS, { reason: "test", backupDir });
    expect(readFileSync(path, "utf8")).toBe(NEXT);
    expect(readFileSync(backup, "utf8")).toBe(ORIGINAL);
  });

  it("writes nothing when the live session moved to another leaf", async () => {
    const { path, backupDir, snapshot } = setup();
    await expect(rewriteSession(ctx("b", bindReplacement), snapshot, NEXT_RECORDS, { reason: "test", backupDir })).rejects.toBeInstanceOf(SessionChangedError);
    expect(readFileSync(path, "utf8")).toBe(ORIGINAL);
    expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([]);
  });

  it("writes nothing and leaves no backup when the file changed", async () => {
    const { path, backupDir, snapshot } = setup();
    appendFileSync(path, `${JSON.stringify({ type: "message", id: "b", parentId: "a" })}\n`);
    await expect(rewriteSession(ctx("a", bindReplacement), snapshot, NEXT_RECORDS, { reason: "test", backupDir })).rejects.toBeInstanceOf(SessionChangedError);
    expect(readFileSync(path, "utf8")).toContain('"id":"b"');
    expect(readdirSync(backupDir)).toEqual([]);
  });

  it("keeps the new file when the replacement session fails after it was bound", async () => {
    const { path, backupDir, snapshot } = setup();
    const failAfterBind = async (_path: string, options: any) => { await options.withSession({}); };
    const withSession = () => { throw new Error("notify failed"); };
    await expect(rewriteSession(ctx("a", failAfterBind), snapshot, NEXT_RECORDS, { reason: "test", backupDir, withSession })).rejects.toThrow("notify failed");
    expect(readFileSync(path, "utf8")).toBe(NEXT);
  });

  it("does not restore over a file that changed again after a cancelled switch", async () => {
    const { path, backupDir, snapshot } = setup();
    const later = `${NEXT}${JSON.stringify({ type: "message", id: "c", parentId: null })}\n`;
    const cancelAfterChange = async () => { writeFileSync(path, later); return { cancelled: true }; };
    await expect(rewriteSession(ctx("a", cancelAfterChange), snapshot, NEXT_RECORDS, { reason: "test", backupDir })).rejects.toThrow(/not restored/);
    expect(readFileSync(path, "utf8")).toBe(later);
  });
});
