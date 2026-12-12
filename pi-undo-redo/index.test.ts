import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import undoRedo, { __test } from "./index.ts";
import { createMockCtx, createMockPi, emitEvent, runCommand } from "../pip-common/testing.ts";
import { parseSessionFile, serializeSessionFile, type SessionEntry } from "../pip-common/index.ts";

function user(id: string, parentId: string | null, text: string): SessionEntry {
  return { type: "message", id, parentId, message: { role: "user", content: [{ type: "text", text }] } };
}
function assistant(id: string, parentId: string): SessionEntry {
  return { type: "message", id, parentId, message: { role: "assistant", content: [{ type: "text", text: id }] } };
}
function tempSession(entries: SessionEntry[]) {
  const dir = mkdtempSync(join(tmpdir(), "pi-undo-redo-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, serializeSessionFile({ header: { type: "session", leafId: entries.at(-1)?.id }, entries }));
  return path;
}
function ctxFor(path: string, entries: SessionEntry[]) {
  return createMockCtx({
    entries,
    leafId: entries.at(-1)?.id,
    sessionManager: {
      getEntries: () => entries,
      getBranch: () => entries,
      getLeafId: () => entries.at(-1)?.id,
      getSessionFile: () => path,
    },
  });
}

describe("pi-undo-redo", () => {
  it("registers commands and input expiry hook", () => {
    const pi = createMockPi();
    undoRedo(pi as any);
    expect(pi.commands.has("undo")).toBe(true);
    expect(pi.commands.has("redo")).toBe(true);
    expect(pi.handlers.has("input")).toBe(true);
    expect(pi.handlers.has("session_start")).toBe(true);
  });

  it("uses fresh replacement contexts for undo and redo, never reload", async () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const replacement = createMockCtx();
    const ctx = ctxFor(path, entries);
    const reload = vi.fn();
    ctx.reload = reload;
    ctx.switchSession = vi.fn(async (target, options) => {
      expect(target).toBe(path);
      ctx.ui.setEditorText = () => { throw new Error("stale editor"); };
      ctx.ui.notify = () => { throw new Error("stale notify"); };
      await options.withSession(replacement);
      return { cancelled: false };
    });
    await runCommand(pi, "undo", "", ctx);
    expect(ctx.switchSession).toHaveBeenCalledOnce();
    expect(replacement.ui.editorText).toBe("one");
    expect(replacement.ui.notifications.at(-1).message).toContain("Undid");

    const redoCtx = ctxFor(path, []);
    redoCtx.reload = reload;
    redoCtx.switchSession = vi.fn(async (_target, options) => {
      redoCtx.ui.notify = () => { throw new Error("stale notify"); };
      await options.withSession(replacement);
      return { cancelled: false };
    });
    await runCommand(pi, "redo", "", redoCtx);
    expect(redoCtx.switchSession).toHaveBeenCalledOnce();
    expect(replacement.ui.notifications.at(-1).message).toContain("Redid");
    expect(reload).not.toHaveBeenCalled();
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
  });

  it("does not fall back to reload when switchSession is missing", async () => {
    const entries = [user("u1", null, "one")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);
    ctx.switchSession = undefined;
    ctx.reload = vi.fn();
    await runCommand(pi, "undo", "", ctx);
    expect(ctx.reload).not.toHaveBeenCalled();
    expect(ctx.ui.editorText).toBe("");
    expect(ctx.ui.notifications.at(-1).message).toContain("switchSession");
    __test.setRedoStack([]);
  });

  it("does not infer a null leaf from entries on another branch", () => {
    const entries = [user("u1", null, "one")];
    expect(() => __test.planUndo(entries, entries, null)).toThrow(/leaf mismatch/);
    expect(() => __test.planUndo([], entries, null)).toThrow("Nothing to undo.");
  });

  it.each(["undo", "redo"])("requires the native idle safety check for %s", async (command) => {
    const entries = [user("u1", null, "one")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);
    ctx.switchSession = vi.fn();
    ctx.isIdle = () => false;
    await runCommand(pi, command, "", ctx);
    expect(ctx.ui.notifications.at(-1).message).toContain("while pi is running");
    ctx.isIdle = undefined;
    await runCommand(pi, command, "", ctx);
    expect(ctx.ui.notifications.at(-1).message).toContain("isIdle");
    expect(ctx.switchSession).not.toHaveBeenCalled();
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1"]);
  });

  it("leaves ephemeral sessions alone", async () => {
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = createMockCtx();
    ctx.switchSession = vi.fn();
    await runCommand(pi, "undo", "", ctx);
    expect(ctx.ui.notifications.at(-1).message).toBe("Cannot undo: no session file.");
    expect(ctx.switchSession).not.toHaveBeenCalled();
  });

  it("plans a tail-only undo", () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1"), user("u2", "a1", "two"), assistant("a2", "u2")];
    const plan = __test.planUndo(entries, entries, "a2");
    expect(plan.tail.map((entry) => entry.id)).toEqual(["u2", "a2"]);
    expect(plan.promptText).toBe("two");
  });

  it("restores skill invocations instead of expanded skill context", () => {
    const expanded = '<skill name="foo" location="/tmp/foo.md">\nReferences are relative to /tmp.\n\nHuge skill body\n</skill>\n\nhello';
    const entries = [user("u1", null, expanded), assistant("a1", "u1")];
    const plan = __test.planUndo(entries, entries, "a1");
    expect(plan.promptText).toBe("/skill:foo hello");
  });

  it("restores transformed raw input from session-owned metadata", () => {
    const expanded = '<skill name="foo" location="/tmp/foo.md">\nExpanded body\n</skill>';
    const entries = [
      user("u1", null, expanded),
      assistant("a1", "u1"),
      { type: "custom", id: "raw1", parentId: "a1", customType: __test.RAW_PROMPT_CUSTOM_TYPE, data: { version: 1, messageId: "u1", rawText: "  /skill:foo  " } } as SessionEntry,
    ];
    expect(__test.planUndo(entries, entries, "raw1").promptText).toBe("  /skill:foo  ");
  });

  it("persists only changed, bounded raw input as session metadata", async () => {
    const expanded = '<skill name="foo" location="/tmp/foo.md">\nExpanded body\n</skill>';
    const entries = [user("u1", null, expanded), assistant("a1", "u1")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = createMockCtx({
      sessionManager: {
        getSessionFile: () => path,
        getLeafId: () => null,
      },
    });

    await emitEvent(pi, "input", { text: "/skill:foo" }, ctx);
    await emitEvent(pi, "message_end", { message: { role: "user", content: [{ type: "text", text: expanded }] } }, ctx);
    await emitEvent(pi, "turn_end", {}, ctx);
    expect(pi.entries).toEqual([{ customType: __test.RAW_PROMPT_CUSTOM_TYPE, data: { version: 1, messageId: "u1", rawText: "/skill:foo" } }]);

    expect(__test.rawPromptForStorage({ rawText: "same", expandedText: "same" } as any)).toBeUndefined();
    expect(__test.rawPromptForStorage({ rawText: "x".repeat(__test.MAX_RAW_PROMPT_CHARS + 1), expandedText: "different" } as any)).toBeUndefined();
  });

  it("removes the obsolete global raw-prompt cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-undo-redo-legacy-"));
    const path = join(dir, "raw-prompts.json");
    writeFileSync(path, JSON.stringify({ old: "prompt" }));
    __test.cleanupLegacyRawPromptMap(path);
    expect(existsSync(path)).toBe(false);
  });

  it("refuses undo when the target tail has an external child", () => {
    const branch = [user("u1", null, "one"), assistant("a1", "u1"), user("u2", "a1", "two"), assistant("a2", "u2")];
    const all = [...branch, user("u3", "a2", "three")];
    expect(() => __test.planUndo(branch, all, "a2")).toThrow(/not at the end/);
  });

  it("undo removes the tail, restores editor text, and redo restores exact entries", async () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1"), user("u2", "a1", "two"), assistant("a2", "u2")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);

    await runCommand(pi, "undo", "", ctx);
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
    expect((ctx.ui as any).editorText).toBe("two");
    expect((ctx.ui as any).notifications.at(-1).message).toContain("Undid");

    const redoCtx = ctxFor(path, parseSessionFile(path).entries);
    await runCommand(pi, "redo", "", redoCtx);
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  it("undo and redo carry session-owned raw metadata with the removed tail", async () => {
    const expanded = '<skill name="foo" location="/tmp/foo.md">\nExpanded body\n</skill>';
    const entries = [
      user("u1", null, expanded),
      assistant("a1", "u1"),
      { type: "custom", id: "raw1", parentId: "a1", customType: __test.RAW_PROMPT_CUSTOM_TYPE, data: { version: 1, messageId: "u1", rawText: "/skill:foo" } } as SessionEntry,
    ];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);

    await runCommand(pi, "undo", "", ctx);
    expect(parseSessionFile(path).entries).toEqual([]);
    expect((ctx.ui as any).editorText).toBe("/skill:foo");

    await runCommand(pi, "redo", "", ctxFor(path, []));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "raw1"]);
  });

  it("supports multiple undo and redo steps", async () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1"), user("u2", "a1", "two"), assistant("a2", "u2"), user("u3", "a2", "three"), assistant("a3", "u3")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);

    await runCommand(pi, "undo", "", ctxFor(path, entries));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(__test.redoStack()).toHaveLength(1);

    await runCommand(pi, "undo", "", ctxFor(path, parseSessionFile(path).entries));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
    expect(__test.redoStack()).toHaveLength(2);

    await runCommand(pi, "redo", "", ctxFor(path, parseSessionFile(path).entries));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "u2", "a2"]);
    expect(__test.redoStack()).toHaveLength(1);

    await runCommand(pi, "redo", "", ctxFor(path, parseSessionFile(path).entries));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);
    expect(__test.redoStack()).toHaveLength(0);
  });

  it("keeps the intended active leaf last for non-file-tail branch undo/redo", async () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1"), user("u2", "a1", "two"), assistant("a2", "u2"), user("sibling", "a1", "sibling")];
    const path = tempSession(entries);
    writeFileSync(path, serializeSessionFile({ header: { type: "session", leafId: "a2" }, entries }));
    const pi = createMockPi();
    undoRedo(pi as any);
    const currentBranch = entries.slice(0, 4);
    await runCommand(pi, "undo", "", ctxFor(path, currentBranch));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "sibling", "a1"]);

    await runCommand(pi, "redo", "", ctxFor(path, parseSessionFile(path).entries));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1", "u2", "sibling", "a2"]);
  });

  it("refuses undo when the session file header leaf disagrees with ctx", async () => {
    const entries = [user("u1", null, "one"), assistant("a1", "u1")];
    const path = tempSession(entries);
    writeFileSync(path, serializeSessionFile({ header: { type: "session", leafId: "other" }, entries }));
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);
    await runCommand(pi, "undo", "", ctx);
    expect((ctx.ui as any).notifications.at(-1).message).toContain("out of sync");
  });

  it("restores the session file and keeps no redo entry when the undo switch is cancelled", async () => {
    __test.setRedoStack([]);
    const entries = [user("u1", null, "one"), assistant("a1", "u1")];
    const path = tempSession(entries);
    const original = readFileSync(path, "utf8");
    const pi = createMockPi();
    undoRedo(pi as any);
    const ctx = ctxFor(path, entries);
    ctx.switchSession = vi.fn(async () => ({ cancelled: true }));
    await runCommand(pi, "undo", "", ctx);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(__test.redoSlot()).toBeUndefined();
    expect(ctx.ui.editorText).toBe("");
    expect(ctx.ui.notifications.at(-1).message).toMatch(/cancelled/i);
  });

  it("restores the session file and keeps the redo entry when the redo switch is cancelled", async () => {
    __test.setRedoStack([]);
    const entries = [user("u1", null, "one"), assistant("a1", "u1")];
    const path = tempSession(entries);
    const pi = createMockPi();
    undoRedo(pi as any);
    await runCommand(pi, "undo", "", ctxFor(path, entries));
    const afterUndo = readFileSync(path, "utf8");
    const redoCtx = ctxFor(path, []);
    redoCtx.switchSession = vi.fn(async () => ({ cancelled: true }));
    await runCommand(pi, "redo", "", redoCtx);
    expect(readFileSync(path, "utf8")).toBe(afterUndo);
    expect(__test.redoSlot()).toBeTruthy();
    await runCommand(pi, "redo", "", ctxFor(path, []));
    expect(parseSessionFile(path).entries.map((entry) => entry.id)).toEqual(["u1", "a1"]);
  });

  it("expires redo on normal input but not /redo", async () => {
    __test.setRedoSlot({ sessionFile: "x", promptText: "p", removedEntries: [], previousLeafId: null, restoredLeafId: "r", beforeUndoRecords: [{ type: "session" }], afterUndoHash: "h", createdAt: Date.now() });
    const pi = createMockPi();
    undoRedo(pi as any);
    await emitEvent(pi, "input", { text: "/redo" });
    expect(__test.redoSlot()).toBeTruthy();
    await emitEvent(pi, "input", { text: "new prompt" });
    expect(__test.redoSlot()).toBeUndefined();
  });
});
