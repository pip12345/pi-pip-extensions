import { describe, expect, it } from "vitest";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { conversation, groups, type ConversationMessage } from "./src/history.ts";
import { boundary, checkpoints, decide, type SyncRecord } from "./src/sync.ts";

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string, calls: string[] = [], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage => ({
  role: "assistant", provider: "claude-agent", api: "claude-agent-sdk", model: "sonnet", stopReason, timestamp: 2,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }, ...calls.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: {} }))],
});
const tool = (id: string): ToolResultMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id }], isError: false, timestamp: 3 });
// Records every group with a Claude message ID, as if Claude had seen the whole transcript.
const recorded = (messages: ConversationMessage[], extra: Partial<SyncRecord> = {}): SyncRecord => ({
  claudeSessionID: "s", configDir: "", history: groups(messages).map((group, i) => ({ hash: group.hash, claudeMessageID: `m${i}` })), ...extra,
});

describe("Claude Agent transcript sync", () => {
  it("groups consecutive user messages and tool results, ignoring thinking and failed replies", () => {
    const messages = conversation([user("a"), user("b"), assistant("x", ["1", "2"]), tool("1"), tool("2"), assistant("cancelled", [], "aborted"), user("c")]);
    expect(groups(messages).map((group) => [group.role, group.start, group.end])).toEqual([["user", 0, 2], ["assistant", 2, 3], ["toolResult", 3, 5], ["user", 5, 6]]);
    const plain = { ...assistant("x", ["1", "2"]), content: assistant("x", ["1", "2"]).content.slice(1) };
    expect(groups([plain])[0]!.hash).toBe(groups([assistant("x", ["1", "2"])])[0]!.hash);
  });

  it("continues with new user messages and catches up on replies Claude has not seen", () => {
    const base = conversation([user("one"), assistant("a1")]);
    const record = recorded(base);
    expect(decide([...base, ...conversation([user("two")])], record)).toEqual({ kind: "continue", start: 2 });
    expect(decide([...base, ...conversation([user("two"), assistant("other"), user("three")])], record)).toEqual({ kind: "catch-up", start: 2 });
    expect(decide(conversation([user("summary")]), record)).toEqual({ kind: "fresh", start: 0 });
    expect(decide(base, undefined)).toEqual({ kind: "fresh", start: 0 });
    expect(decide(conversation([user("one"), assistant("edited"), user("two")]), record).kind).toBe("changed");
  });

  it("keeps an interrupted turn's input as its own group and treats the same input again as a retry", () => {
    const sent = conversation([user("one"), assistant("a1"), user("two")]);
    const record = recorded(sent, { interrupted: true });
    // Pi drops the cancelled reply, so the next message follows "two" directly.
    expect(decide([...sent, ...conversation([user("three")])], record)).toEqual({ kind: "continue", start: 3 });
    expect(decide(sent, record).kind).toBe("changed");
    // A partial reply that Pi kept is Claude's already.
    expect(decide([...sent, ...conversation([assistant("partial"), user("three")])], record)).toEqual({ kind: "continue", start: 4 });
  });

  it("chooses fork boundaries outside tool calls and before the final user input", () => {
    const messages = conversation([user("one"), assistant("call", ["1"]), tool("1"), assistant("done"), user("two"), assistant("a2"), user("three")]);
    const record = recorded(messages.slice(0, 6));
    expect(boundary(messages, record)).toMatchObject({ messageID: "m5", start: 6 });
    const edited = conversation([user("one"), assistant("call", ["1"]), tool("1"), assistant("done"), user("retry")]);
    expect(boundary(edited, record)).toMatchObject({ messageID: "m3", start: 4 });
    const pending = recorded(messages.slice(0, 2));
    expect(boundary(conversation([user("one"), assistant("call", ["1"]), user("x")]), pending)).toMatchObject({ messageID: "m0" });
    expect(boundary(conversation([user("one")]), recorded(conversation([user("one")])))).toBeUndefined();
  });

  it("records Claude's IDs for the new input, tool results, and reply", () => {
    const messages = conversation([user("one"), assistant("call", ["1"]), tool("1"), user("two")]);
    const previous = recorded(messages.slice(0, 2));
    const history = checkpoints({ messages, previous, userID: "u", reply: assistant("a2"), replyID: "r", toolMessages: new Map([["1", "t"]]) });
    expect(history.map((checkpoint) => checkpoint.claudeMessageID)).toEqual(["m0", "m1", "t", "u", "r"]);
    expect(checkpoints({ messages, previous, toolMessages: new Map() }).map((checkpoint) => checkpoint.claudeMessageID)).toEqual(["m0", "m1", undefined, undefined]);
  });
});
