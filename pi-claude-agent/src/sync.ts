// Keeps Claude Code's saved session in step with Pi's transcript, so that Claude resumes its own
// context (thinking, tool calls, prompt cache) instead of reading a rebuilt copy of the history.
// Adapted from OpenCode's sync/decide.ts and sync/checkpoints.ts. See THIRD_PARTY_NOTICES.
import { groups, type ConversationMessage } from "./history.ts";

export interface Checkpoint {
  readonly hash: string;
  /** UUID of the matching message in Claude's saved session, when known. Forks can end only here. */
  readonly claudeMessageID?: string;
}

export interface SyncRecord {
  readonly claudeSessionID: string;
  /** One checkpoint per group of Pi's transcript that Claude's session holds, in order. */
  readonly history: readonly Checkpoint[];
  // After a cancelled or failed turn, Claude owns its partial reply. The history ends at the input it received.
  readonly interrupted?: boolean;
  /** CLAUDE_CONFIG_DIR the session was saved under. Empty for Claude Code's default folder. */
  readonly configDir: string;
}

export type Decision =
  // No usable record: start a new Claude session from the whole transcript.
  | { kind: "fresh"; start: 0 }
  // Claude's session holds the recorded prefix. `start` is the first message it has not seen.
  | { kind: "continue" | "catch-up"; start: number }
  // Pi's transcript diverges inside the recorded history (undo, retry, tree navigation).
  | { kind: "changed"; start: 0 };

export function decide(messages: readonly ConversationMessage[], record?: SyncRecord): Decision {
  const saved = record?.history ?? [];
  const current = groups(messages, record?.interrupted ? saved : undefined);
  if (!saved.length) return { kind: "fresh", start: 0 };
  let matched = 0;
  while (matched < saved.length && matched < current.length && saved[matched]!.hash === current[matched]!.hash) matched++;
  if (matched === 0) return { kind: "fresh", start: 0 };
  if (matched < saved.length) return { kind: "changed", start: 0 };
  // Claude's drained transcript owns the interrupted reply, not Pi's partial copy.
  while (record?.interrupted && current[matched]?.role === "assistant") {
    const reply = messages[current[matched]!.start]!;
    if (reply.role !== "assistant" || reply.content.some((part) => part.type === "toolCall")) break;
    matched++;
  }
  const start = current[matched]?.start ?? messages.length;
  // The same input again after a failure is a retry. Claude must not see that input twice.
  if (record?.interrupted && start === messages.length) return { kind: "changed", start: 0 };
  const kind = current.slice(matched).some((group) => group.role !== "user") ? "catch-up" : "continue";
  return { kind, start };
}

export interface Boundary {
  readonly messageID: string;
  /** First transcript message after the boundary. */
  readonly start: number;
  readonly history: readonly Checkpoint[];
}

// The last point where a copy of Claude's session can end: a known message, outside a tool call.
export function boundary(messages: readonly ConversationMessage[], record?: SyncRecord): Boundary | undefined {
  const current = groups(messages);
  const history = record?.history ?? [];
  const pending = new Set<string>();
  let found: Boundary | undefined;
  for (let i = 0; i < current.length; i++) {
    const group = current[i]!;
    // Undo can resubmit identical input. The final user group belongs to the new turn.
    if (i === current.length - 1 && group.role === "user") break;
    const checkpoint = history[i];
    if (!checkpoint || checkpoint.hash !== group.hash) break;
    for (const message of messages.slice(group.start, group.end)) {
      if (message.role === "assistant") for (const part of message.content) if (part.type === "toolCall") pending.add(part.id);
      if (message.role === "toolResult") pending.delete(message.toolCallId);
    }
    if (checkpoint.claudeMessageID && !pending.size) found = { messageID: checkpoint.claudeMessageID, start: group.end, history: history.slice(0, i + 1) };
  }
  return found;
}

// The record after a turn: every group Claude has now seen, with Claude's message IDs where known.
export function checkpoints(input: {
  messages: readonly ConversationMessage[];
  previous?: SyncRecord;
  /** UUID of the user message sent in this turn, if any. It covers the last group of `messages`. */
  userID?: string;
  /** Pi's message for Claude's reply, or undefined when the turn did not complete. */
  reply?: ConversationMessage;
  replyID?: string;
  /** Claude's message UUID for each tool result it received, by tool-call ID. */
  toolMessages: ReadonlyMap<string, string>;
}): Checkpoint[] {
  const history: Checkpoint[] = [];
  const current = groups(input.messages);
  current.forEach((group, i) => {
    const previous = input.previous?.history[i];
    let claudeMessageID = previous?.hash === group.hash ? previous.claudeMessageID : undefined;
    if (group.role === "toolResult") {
      for (const message of input.messages.slice(group.start, group.end)) {
        const id = message.role === "toolResult" ? input.toolMessages.get(message.toolCallId) : undefined;
        if (id !== undefined) claudeMessageID = id;
      }
    }
    if (i === current.length - 1 && input.userID) claudeMessageID = input.userID;
    history.push({ hash: group.hash, claudeMessageID });
  });
  const reply = input.reply ? groups([input.reply])[0] : undefined;
  if (reply) history.push({ hash: reply.hash, claudeMessageID: input.replyID });
  return history;
}
